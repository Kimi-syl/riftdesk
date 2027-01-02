//! Foreground-first reconnect loop. No background entitlements required.
//! A client owns exactly one connection attempt and one in-memory last frame.
use crate::{
    Denied, Input, Reply, Request,
    channel::{Identity, Invitation, Packet, Session},
    video::{Decoder, Frame},
};
use anyhow::{Context, Result, bail, ensure};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until, timeout},
};
use tokio_util::sync::CancellationToken;

pub const WAKE_TIMEOUT: Duration = Duration::from_millis(1800);
const KEEPALIVE: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Connecting,
    Compare(u32),
    Waiting {
        seconds: u64,
    },
    Paused,
    Resuming,
    Live {
        control: bool,
        latency_ms: Option<u32>,
    },
    Denied(Denied),
    Disconnected,
}

#[derive(Clone, Copy)]
struct Lifecycle {
    foreground: bool,
    restart: u64,
    /// Increment on blur, even if the worker never observed the paused value.
    epoch: u64,
}

#[derive(Clone)]
struct InputQueue {
    epoch: u64,
    tx: mpsc::Sender<Input>,
}

pub struct Client {
    stop: CancellationToken,
    app: watch::Sender<Lifecycle>,
    status: watch::Receiver<Status>,
    frame: watch::Receiver<Option<Arc<Frame>>>,
    input: watch::Receiver<Option<InputQueue>>,
}

struct Worker {
    identity: Arc<Identity>,
    host: Invitation,
    app: watch::Receiver<Lifecycle>,
    status: watch::Sender<Status>,
    frame: watch::Sender<Option<Arc<Frame>>>,
    input: watch::Sender<Option<InputQueue>>,
}

impl Client {
    /// Called in a Tokio runtime. The handle may subsequently be used from
    /// the UIKit main thread without blocking it on networking or decoding.
    pub fn start(identity: Arc<Identity>, host: Invitation) -> Self {
        let (app, rx) = watch::channel(Lifecycle {
            foreground: true,
            restart: 0,
            epoch: 0,
        });
        let (status, status_rx) = watch::channel(Status::Connecting);
        let (frame, frame_rx) = watch::channel(None);
        let (input, input_rx) = watch::channel(None);
        let mut worker = Worker {
            identity,
            host,
            app: rx,
            status,
            frame,
            input,
        };
        let stop = CancellationToken::new();
        let cancel = stop.clone();
        tokio::spawn(async move {
            let terminal = tokio::select! {
                biased;
                _=cancel.cancelled()=>Status::Disconnected,
                status=worker.run()=>status,
            };
            worker.input.send_replace(None);
            worker.frame.send_replace(None);
            worker.status.send_replace(terminal);
        });
        Self {
            stop,
            app,
            status: status_rx,
            frame: frame_rx,
            input: input_rx,
        }
    }

    pub fn status(&self) -> Status {
        *self.status.borrow()
    }
    pub fn frame(&self) -> Option<Arc<Frame>> {
        self.frame.borrow().clone()
    }

    pub fn foreground(&self, active: bool) {
        self.app.send_if_modified(|s| {
            if s.foreground == active {
                return false;
            }
            if !active {
                s.epoch = s.epoch.wrapping_add(1);
            }
            s.foreground = active;
            true
        });
    }
    pub fn retry(&self) {
        self.app
            .send_modify(|s| s.restart = s.restart.wrapping_add(1));
    }
    pub fn disconnect(&self) {
        self.stop.cancel();
    }

    /// Never replay stale clicks or keystrokes after reconnecting. If a full
    /// queue would lose a key release, release the entire seat by reconnecting.
    pub fn send(&self, event: Input) {
        let life = *self.app.borrow();
        if self.stop.is_cancelled() || !life.foreground {
            return;
        }
        let queue = self.input.borrow().clone();
        if let Some(queue) = queue
            && queue.epoch == life.epoch
            && matches!(
                queue.tx.try_send(event),
                Err(mpsc::error::TrySendError::Full(_))
            )
            && !matches!(event, Input::Move { .. })
        {
            self.retry();
        }
    }
}
impl Drop for Client {
    fn drop(&mut self) {
        self.disconnect();
    }
}

fn delay(failures: usize) -> Duration {
    Duration::from_secs([0, 1, 2, 4, 8, 10][failures.min(5)])
}

impl Worker {
    async fn run(&mut self) -> Status {
        let mut failures = 0usize;
        loop {
            let life = *self.app.borrow_and_update();
            if !life.foreground {
                self.status.send_replace(Status::Paused);
                if self.app.changed().await.is_err() {
                    return Status::Disconnected;
                }
                failures = 0;
                continue;
            }
            self.status.send_replace(Status::Connecting);
            let mut live_since = None;
            let mut app = self.app.clone();
            let result = self.attempt(&mut app, life.restart, &mut live_since).await;
            self.input.send_replace(None);
            if let Ok(reason) = result {
                return Status::Denied(reason);
            }
            let now = *self.app.borrow_and_update();
            if now.restart != life.restart || !now.foreground {
                failures = 0;
                continue;
            }
            if live_since.is_some_and(|t| t.elapsed() >= Duration::from_secs(5)) {
                failures = 0;
            }
            let wait = delay(failures);
            failures = failures.saturating_add(1);
            if !wait.is_zero() {
                self.status.send_replace(Status::Waiting {
                    seconds: wait.as_secs(),
                });
                tokio::select! {
                    _=tokio::time::sleep(wait)=>{},
                    _=self.app.changed()=>{failures=0;}
                }
            }
        }
    }

    async fn attempt(
        &self,
        app: &mut watch::Receiver<Lifecycle>,
        restart: u64,
        live_since: &mut Option<Instant>,
    ) -> Result<Denied> {
        let mut s = tokio::select! {
            biased;
            _=app.changed()=>bail!("App state changed"),
            session=Session::dial(&self.identity,self.host)=>session?,
        };
        s.tx.control(&Request::Hello).await?;
        let mut reply = tokio::select! {
            _ = app.changed() => bail!("App state changed"),
            reply = timeout(Duration::from_secs(6), s.rx.control::<Reply>()) => reply??,
        };
        if reply == Reply::Compare {
            self.status.send_replace(Status::Compare(s.code));
            // Keep the comparison code valid while the user checks the host.
            reply = tokio::select! {
                _ = app.wait_for(|state| state.restart != restart) => bail!("Pairing cancelled"),
                reply = timeout(Duration::from_secs(125), s.rx.control::<Reply>()) => reply??,
            };
        }
        let control = match reply {
            Reply::Ready { control } => control,
            Reply::Denied(reason) => return Ok(reason),
            _ => bail!("Unexpected handshake response"),
        };
        *live_since = Some(Instant::now());
        let mut decoder = Decoder::default();
        let mut inputs = None::<mpsc::Receiver<Input>>;
        let mut paused = false;
        let mut latency_ms = None;
        let mut serial = 0u64;
        let mut sent = Instant::now();
        let mut ping_due = sent + KEEPALIVE;
        let mut expires = sent + Duration::from_secs(12);
        let mut transition = true;
        let mut ready = false;
        let mut probing = true;
        let mut received_frame = false;
        let mut epoch = 0;
        loop {
            if transition || app.has_changed()? {
                transition = false;
                let life = *app.borrow_and_update();
                ensure!(life.restart == restart, "Restart requested");
                inputs = None;
                self.input.send_replace(None);
                ready = false;
                // An immediate blur/focus pair may be coalesced by the watch channel.
                // Explicitly release the old seat before accepting more input.
                if !life.foreground || (epoch != life.epoch && !paused && serial != 0) {
                    self.status.send_replace(Status::Paused);
                    s.tx.control(&Request::Pause).await?;
                }
                epoch = life.epoch;
                paused = !life.foreground;
                if !paused {
                    let waking = serial > 0;
                    if waking {
                        self.status.send_replace(Status::Resuming);
                    }
                    serial += 1;
                    probing = true;
                    sent = Instant::now();
                    expires = sent
                        + if waking {
                            WAKE_TIMEOUT
                        } else {
                            Duration::from_secs(12)
                        };
                    ping_due = sent + KEEPALIVE;
                    s.tx.control(&Request::Resume(serial)).await?;
                }
            }
            if !paused && !probing && received_frame && !ready {
                if control {
                    let (tx, receiver) = mpsc::channel(128);
                    inputs = Some(receiver);
                    self.input.send_replace(Some(InputQueue { epoch, tx }));
                }
                ready = true;
                self.status.send_replace(Status::Live {
                    control,
                    latency_ms,
                });
            }
            // Fair selection keeps scrolling and key-up events responsive
            // even when the socket always has another video tile available.
            tokio::select! {
                result=app.changed()=>{result?;transition=true;}
                _=sleep_until(expires),if !paused=>bail!("Unresponsive host"),
                _=sleep_until(ping_due),if !paused && !probing=>{
                    serial+=1;
                    sent=Instant::now();
                    ping_due=sent+KEEPALIVE;
                    s.tx.control(&Request::Ping(serial)).await?;
                }
                packet=s.rx.packet::<Reply>()=>{
                    let packet=packet?;
                    match packet {
                        Packet::Control(Reply::Pong(n))=>{
                            if serial==n && !paused {
                                probing=false;
                                latency_ms=Some(sent.elapsed().as_millis().min(u32::MAX as u128)as u32);
                                if ready {
                                    self.status.send_replace(Status::Live{control,latency_ms});
                                }
                            }
                        }
                        Packet::Control(Reply::Frame(h))=>decoder.start(h)?,
                        Packet::Control(Reply::Denied(reason))=>return Ok(reason),
                        Packet::Control(_)=>bail!("Unexpected control packet"),
                        Packet::Tile(tile)=>{
                            if let Some((id,frame))=decoder.push(tile)? {
                                received_frame=true;
                                self.frame.send_replace(Some(frame));
                                s.tx.control(&Request::Acknowledge(id)).await?;
                            }
                        }
                    }
                    // Old, buffered frames and heartbeats cannot satisfy or
                    // extend the foreground probe. Only its matching Pong can.
                    if !probing {
                        expires=Instant::now()+Duration::from_secs(12);
                    }
                }
                input=async {inputs.as_mut().unwrap().recv().await},if inputs.is_some()=>{
                    let event=input.context("Input queue closed")?;
                    if !app.has_changed()? {
                        s.tx.control(&Request::Input(event)).await?;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capped_retry() {
        assert_eq!(
            (0..8).map(|n| delay(n).as_secs()).collect::<Vec<_>>(),
            [0, 1, 2, 4, 8, 10, 10, 10]
        );
    }
}
