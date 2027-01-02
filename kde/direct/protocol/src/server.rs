//! A listener exists only for the lifetime of a local share. Connections
//! borrow the live capture, so a network disconnect never tears down KWin.
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
    time::Duration,
};

use crate::{
    Denied, Input, Reply, Request,
    channel::{Identity, Peer, Receiver, Sender, Session, local},
    video::{Encoder, Frame},
};
use anyhow::{Context, Result, bail, ensure};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
    time::{Instant, sleep_until, timeout},
};
use tokio_util::sync::CancellationToken;

const MAX_CONNECTIONS: usize = 8;
const PAIR_WINDOW: Duration = Duration::from_secs(120);

/// One ordered input queue per connection. Closing its sender releases every
/// key/button on the seat before the next queue is consumed.
pub type Seat = mpsc::Receiver<Input>;

pub struct Pairing {
    pub peer: Peer,
    pub code: u32,
    pub deadline: Instant,
    pub answer: oneshot::Sender<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Viewer {
    pub peer: Peer,
    pub paused: bool,
}

#[derive(Default, Clone)]
struct Policy {
    devices: HashSet<Peer>,
    pairing: Option<Instant>,
}

pub struct Controls {
    policy: watch::Sender<Policy>,
    pub requests: mpsc::Receiver<Pairing>,
    pub viewer: watch::Receiver<Option<Viewer>>,
}

impl Controls {
    pub fn trust(&self, devices: impl IntoIterator<Item = Peer>) {
        self.policy
            .send_modify(|policy| policy.devices = devices.into_iter().collect());
    }
    pub fn pair(&self, allow: bool) {
        self.policy
            .send_modify(|policy| policy.pairing = allow.then(|| Instant::now() + PAIR_WINDOW));
    }
    pub fn pairing_remaining(&self) -> Duration {
        self.policy
            .borrow()
            .pairing
            .map(|d| d.saturating_duration_since(Instant::now()))
            .unwrap_or_default()
    }
}

#[derive(Clone)]
pub struct Desktop {
    pub frames: watch::Receiver<Option<Arc<Frame>>>,
    pub seats: mpsc::Sender<Seat>,
    pub control: bool,
    pub balanced: bool,
}

struct Active {
    peer: Peer,
    number: u64,
    end: CancellationToken,
}

struct Local {
    policy: watch::Receiver<Policy>,
    requests: mpsc::Sender<Pairing>,
    status: watch::Sender<Option<Viewer>>,
    active: Mutex<Option<Active>>,
}

pub struct Server {
    local: Arc<Local>,
    identity: Arc<Identity>,
    desktop: Desktop,
}

impl Server {
    pub fn new(identity: Arc<Identity>, desktop: Desktop) -> (Self, Controls) {
        let (policy, rx) = watch::channel(Policy::default());
        let (requests, queue) = mpsc::channel(1);
        let (status, viewer) = watch::channel(None);
        let local = Arc::new(Local {
            policy: rx,
            requests,
            status,
            active: Mutex::default(),
        });
        (
            Self {
                local,
                identity,
                desktop,
            },
            Controls {
                policy,
                requests: queue,
                viewer,
            },
        )
    }

    pub async fn run(self, listener: TcpListener, stop: CancellationToken) -> Result<()> {
        let addr = listener.local_addr()?;
        ensure!(
            matches!(addr.ip(),std::net::IpAddr::V4(ip) if local(ip)),
            "Choose one private IPv4 interface"
        );
        let mut tasks = JoinSet::new();
        let mut number = 0u64;
        let mut policy = self.local.policy.clone();
        loop {
            tokio::select! {
                biased;
                _=stop.cancelled()=>break,
                closed=policy.changed()=>if closed.is_err(){break;},
                Some(done)=tasks.join_next()=>{done?;},
                incoming=listener.accept()=>{
                    let (socket,addr)=incoming?;
                    if tasks.len()>=MAX_CONNECTIONS || !matches!(addr.ip(),std::net::IpAddr::V4(ip) if local(ip)) {
                        continue;
                    }
                    number+=1;
                    let (local,identity,desktop)=(self.local.clone(),self.identity.clone(),self.desktop.clone());
                    tasks.spawn(async move {
                        // A failed or unauthenticated client cannot interrupt the listener.
                        let _=connection(socket,identity,local,number,desktop).await;
                    });
                }
            }
        }
        tasks.shutdown().await;
        Ok(())
    }
}

async fn authorize(session: &mut Session, local: &Local) -> Result<bool> {
    let peer = session.peer;
    let policy = local.policy.borrow().clone();
    if policy.devices.contains(&peer) {
        return Ok(true);
    }
    let Some(deadline) = policy.pairing.filter(|d| *d > Instant::now()) else {
        session
            .tx
            .control(&Reply::Denied(Denied::PairingClosed))
            .await?;
        return Ok(false);
    };
    let (answer, decision) = oneshot::channel();
    if local
        .requests
        .try_send(Pairing {
            peer,
            code: session.code,
            deadline,
            answer,
        })
        .is_err()
    {
        session.tx.control(&Reply::Denied(Denied::Busy)).await?;
        return Ok(false);
    }
    session.tx.control(&Reply::Compare).await?;
    let allowed = tokio::select! {
        _=sleep_until(deadline)=>false,
        reply=decision=>reply.unwrap_or(false),
        _=session.rx.control::<Request>()=>return Ok(false),
    };
    if allowed && local.policy.borrow().devices.contains(&peer) {
        return Ok(true);
    }
    session.tx.control(&Reply::Denied(Denied::Rejected)).await?;
    Ok(false)
}

struct Lease {
    local: Arc<Local>,
    number: u64,
    end: CancellationToken,
}

impl Lease {
    fn open(local: Arc<Local>, peer: Peer, number: u64) -> Option<Self> {
        let end = CancellationToken::new();
        {
            let mut slot = local.active.lock().unwrap();
            if let Some(old) = slot.as_ref() {
                if old.peer != peer || old.number >= number {
                    return None;
                }
                // A live replacement from the *same* trusted iPad may outrun
                // the OS closing its stale TCP socket.
                old.end.cancel();
            }
            *slot = Some(Active {
                peer,
                number,
                end: end.clone(),
            });
            local.status.send_replace(Some(Viewer {
                peer,
                paused: false,
            }));
        }
        Some(Self { local, number, end })
    }
    fn paused(&self, paused: bool) {
        if let Some(active) = self.local.active.lock().unwrap().as_ref()
            && active.number == self.number
        {
            self.local.status.send_replace(Some(Viewer {
                peer: active.peer,
                paused,
            }));
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut slot = self.local.active.lock().unwrap();
        if slot.as_ref().is_some_and(|s| s.number == self.number) {
            *slot = None;
            self.local.status.send_replace(None);
        }
    }
}

async fn connection(
    socket: TcpStream,
    identity: Arc<Identity>,
    local: Arc<Local>,
    number: u64,
    desktop: Desktop,
) -> Result<()> {
    let mut session = Session::accept(socket, &identity).await?;
    ensure!(
        timeout(Duration::from_secs(3), session.rx.control::<Request>()).await?? == Request::Hello,
        "Missing hello"
    );
    if !authorize(&mut session, &local).await? {
        return Ok(());
    }
    let peer = session.peer;
    let mut policy = local.policy.clone();
    ensure!(
        policy.borrow_and_update().devices.contains(&peer),
        "Access revoked"
    );
    let Some(lease) = Lease::open(local, peer, number) else {
        session.tx.control(&Reply::Denied(Denied::Busy)).await?;
        return Ok(());
    };
    let (input, seat) = mpsc::channel(128);
    if desktop.control {
        timeout(Duration::from_secs(1), desktop.seats.send(seat)).await??;
    }
    session
        .tx
        .control(&Reply::Ready {
            control: desktop.control,
        })
        .await?;
    let (feedback, requests) = mpsc::channel(32);
    let read = read_input(&lease, &mut session.rx, desktop.control, input, feedback);
    let send = stream(
        &mut session.tx,
        desktop.frames,
        desktop.balanced,
        requests,
        policy,
        peer,
    );
    tokio::select! {
        biased;
        _=lease.end.cancelled()=>Ok(()),
        result=read=>result,
        result=send=>result,
    }
}

async fn read_input(
    lease: &Lease,
    rx: &mut Receiver,
    control: bool,
    input: mpsc::Sender<Input>,
    feedback: mpsc::Sender<Request>,
) -> Result<()> {
    let mut paused = true;
    let mut policy = lease.local.policy.clone();
    let mut deadline = Instant::now() + Duration::from_secs(15);
    loop {
        // The writer sends a final rejection on revocation. Stop accepting
        // input immediately, even if its socket is backpressured.
        let msg = tokio::select! {
            biased;
            result=policy.changed()=>{
                if result.is_err() { return Ok(()); }
                if !policy.borrow().devices.contains(&lease.local.active.lock().unwrap().as_ref().context("No session")?.peer) {
                    drop(input);
                    return std::future::pending().await;
                }
                continue;
            },
            _=sleep_until(deadline)=>bail!("Viewer timed out"),
            packet=rx.control::<Request>()=>packet?,
        };
        match msg {
            Request::Hello => bail!("Repeated hello"),
            Request::Disconnect => return Ok(()),
            Request::Input(event) => {
                if control && !paused {
                    input.try_send(event).context("Input queue full")?;
                }
            }
            Request::Pause => {
                if control {
                    input.try_send(Input::Release)?;
                }
                paused = true;
                lease.paused(true);
                feedback.try_send(msg)?;
            }
            Request::Resume(_) => {
                paused = false;
                lease.paused(false);
                feedback.try_send(msg)?;
            }
            Request::Ping(_) | Request::Acknowledge(_) => feedback.try_send(msg)?,
        }
        deadline = Instant::now() + Duration::from_secs(if paused { 600 } else { 15 });
    }
}

async fn stream(
    tx: &mut Sender,
    mut frames: watch::Receiver<Option<Arc<Frame>>>,
    balanced: bool,
    mut feedback: mpsc::Receiver<Request>,
    mut policy: watch::Receiver<Policy>,
    peer: Peer,
) -> Result<()> {
    let mut encoder = Encoder::default();
    let mut paused = true;
    let mut dirty = true;
    let mut in_flight = 0u64;
    let mut sent = 0;
    let mut ack_deadline = Instant::now();
    let mut refine_at = Instant::now();
    loop {
        // The previous delta is never skipped. Only the newest capture is
        // retained while waiting for the iPad, bounding latency and memory.
        let free = !paused && in_flight < 2;
        let refine = free && encoder.needs_refinement();
        let encode_losslessly = tokio::select! {
            biased;
            result=policy.changed()=>{
                if result.is_err(){return Ok(());}
                if !policy.borrow().devices.contains(&peer) {
                    tx.control(&Reply::Denied(Denied::Revoked)).await?;
                    return Ok(());
                }
                continue;
            },
            _=sleep_until(ack_deadline),if in_flight>0 && !paused=>bail!("No frame acknowledgement"),
            event=feedback.recv()=>{
                match event.context("Client left")? {
                    Request::Acknowledge(id)=>{
                        ensure!(in_flight>0 && id==sent-in_flight+1,"Invalid frame acknowledgement");
                        in_flight-=1;
                        ack_deadline=Instant::now()+Duration::from_secs(15);
                    },
                    Request::Pause=>paused=true,
                    Request::Resume(n)=>{
                        paused=false;
                        dirty=true;
                        ack_deadline=Instant::now()+Duration::from_secs(15);
                        tx.control(&Reply::Pong(n)).await?;
                    }
                    Request::Ping(n)=>tx.control(&Reply::Pong(n)).await?,
                    _=>bail!("Invalid feedback"),
                }
                continue;
            }
            _=std::future::ready(()),if free && dirty=>!balanced,
            _=sleep_until(refine_at),if refine=>true,
            changed=frames.changed(),if !dirty=>{changed.context("Capture ended")?;dirty=true;continue;}
        };
        dirty = false;
        let Some(frame) = frames.borrow_and_update().clone() else {
            continue;
        };
        let (next, result) = tokio::task::spawn_blocking(move || {
            let update = encoder.encode(frame, !encode_losslessly);
            (encoder, update)
        })
        .await?;
        encoder = next;
        let Some(update) = result? else {
            continue;
        };
        if !policy.borrow().devices.contains(&peer) {
            continue;
        }
        tx.control(&Reply::Frame(update.header)).await?;
        for tile in &update.tiles {
            if !policy.borrow().devices.contains(&peer) {
                break;
            }
            tx.tile(tile).await?;
        }
        if in_flight == 0 {
            ack_deadline = Instant::now() + Duration::from_secs(15);
        }
        in_flight += 1;
        sent = update.header.sequence;
        refine_at = Instant::now() + Duration::from_millis(600);
    }
}
