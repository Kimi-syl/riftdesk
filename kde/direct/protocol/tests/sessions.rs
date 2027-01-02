#![cfg(feature = "host")]
// These tests use real TCP and the same identity, codec and connection code
// as both apps. They never request a desktop or send user input to this PC.
use riftdesk_protocol::{
    Button, Denied, Input, Reply, Request,
    channel::{Identity, Invitation, Session},
    client::{Client, Status, WAKE_TIMEOUT},
    server::{Controls, Desktop, Seat, Server},
    video::Frame,
};
use std::{sync::Arc, time::Duration};
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch},
    task::JoinHandle,
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

struct Rig {
    controls: Controls,
    frames: watch::Sender<Option<Arc<Frame>>>,
    seats: mpsc::Receiver<Seat>,
    link: Invitation,
    stop: CancellationToken,
    task: JoinHandle<anyhow::Result<()>>,
    device: Arc<Identity>,
}
async fn wait(mut ok: impl FnMut() -> bool) {
    timeout(Duration::from_secs(8), async {
        while !ok() {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("condition timed out")
}
async fn listener() -> (TcpListener, Invitation, Arc<Identity>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let identity = Arc::new(Identity::generate().unwrap());
    let addr = ([127, 0, 0, 1].into(), listener.local_addr().unwrap().port());
    let link = Invitation {
        addr: std::net::SocketAddrV4::new(addr.0, addr.1),
        host: identity.public,
    };
    (listener, link, identity)
}
fn image(fill: u8) -> Arc<Frame> {
    let pixels = [fill, 40, 200, 255].repeat(315 * 133);
    Arc::new(Frame::new(315, 133, pixels).unwrap())
}
impl Rig {
    async fn new(control: bool) -> Self {
        let (listener, link, identity) = listener().await;
        let (frames, rx) = watch::channel(Some(image(1)));
        let (tx, seats) = mpsc::channel(4);
        let desktop = Desktop {
            frames: rx,
            seats: tx,
            balanced: false,
            control,
        };
        let (server, controls) = Server::new(identity, desktop);
        let stop = CancellationToken::new();
        let task = tokio::spawn(server.run(listener, stop.clone()));
        Self {
            controls,
            frames,
            seats,
            link,
            stop,
            task,
            device: Arc::new(Identity::generate().unwrap()),
        }
    }
    fn known(&self) -> Client {
        self.controls.trust([self.device.public]);
        Client::start(self.device.clone(), self.link)
    }
    async fn done(self) {
        self.stop.cancel();
        timeout(Duration::from_secs(2), self.task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}

#[tokio::test]
async fn explicit_pair_then_stream_pause_resume_and_revoke() {
    let mut rig = Rig::new(true).await;
    let denied = Client::start(rig.device.clone(), rig.link);
    wait(|| denied.status() == Status::Denied(Denied::PairingClosed)).await;
    assert!(denied.frame().is_none());
    rig.controls.pair(true);
    let client = Client::start(rig.device.clone(), rig.link);
    let request = timeout(Duration::from_secs(5), rig.controls.requests.recv())
        .await
        .unwrap()
        .unwrap();
    wait(|| client.status() == Status::Compare(request.code)).await;
    assert_eq!(request.peer, rig.device.public);
    assert!(client.frame().is_none());
    assert!(rig.seats.try_recv().is_err());
    rig.controls.trust([request.peer]);
    rig.controls.pair(false);
    request.answer.send(true).unwrap();
    wait(|| client.frame().is_some()).await;
    assert_eq!(client.frame().unwrap().pixels(), image(1).pixels());
    let mut seat = rig.seats.try_recv().unwrap();
    for event in [
        Input::Move { x: 100, y: 65535 },
        Input::Button {
            button: Button::Left,
            down: true,
        },
        Input::Text('é'),
    ] {
        client.send(event);
        assert_eq!(
            timeout(Duration::from_secs(2), seat.recv()).await.unwrap(),
            Some(event)
        );
    }
    client.foreground(false);
    client.foreground(false);
    wait(|| rig.controls.viewer.borrow().is_some_and(|v| v.paused)).await;
    assert_eq!(
        timeout(Duration::from_secs(2), seat.recv()).await.unwrap(),
        Some(Input::Release)
    );
    client.send(Input::Text('X'));
    rig.frames.send_replace(Some(image(15)));
    assert_eq!(client.status(), Status::Paused);
    client.foreground(true);
    client.foreground(true);
    wait(|| client.frame().as_ref().is_some_and(|f| f.pixels()[0] == 15)).await;
    assert!(
        rig.seats.try_recv().is_err(),
        "Healthy resume replaced the seat"
    );
    assert!(seat.try_recv().is_err());
    rig.controls.trust([]);
    wait(|| client.status() == Status::Denied(Denied::Revoked)).await;
    assert!(client.frame().is_none());
    assert!(seat.recv().await.is_none());
    rig.done().await;
}

#[tokio::test]
async fn reject_cancel_and_wrong_host_pin() {
    let mut rig = Rig::new(true).await;
    rig.controls.pair(true);
    let mut link = rig.link;
    link.host = Identity::generate().unwrap().public;
    let pinned = Client::start(rig.device.clone(), link);
    wait(|| matches!(pinned.status(), Status::Waiting { .. })).await;
    assert!(rig.controls.requests.try_recv().is_err());
    pinned.disconnect();
    let client = Client::start(rig.device.clone(), rig.link);
    let request = timeout(Duration::from_secs(3), rig.controls.requests.recv())
        .await
        .unwrap()
        .unwrap();
    request.answer.send(false).unwrap();
    wait(|| client.status() == Status::Denied(Denied::Rejected)).await;
    assert!(client.frame().is_none());
    let pending = Client::start(rig.device.clone(), rig.link);
    let request = timeout(Duration::from_secs(3), rig.controls.requests.recv())
        .await
        .unwrap()
        .unwrap();
    pending.disconnect();
    wait(|| request.answer.is_closed()).await;
    assert!(rig.seats.try_recv().is_err());
    rig.done().await;
}

#[tokio::test]
async fn readonly_and_second_device_cannot_displace_viewer() {
    let mut rig = Rig::new(false).await;
    let a = rig.known();
    wait(|| a.frame().is_some()).await;
    let other = Arc::new(Identity::generate().unwrap());
    rig.controls.trust([rig.device.public, other.public]);
    let b = Client::start(other, rig.link);
    wait(|| b.status() == Status::Denied(Denied::Busy)).await;
    assert!(matches!(a.status(), Status::Live { control: false, .. }));
    a.send(Input::Text('t'));
    assert!(rig.seats.try_recv().is_err());
    a.disconnect();
    a.foreground(false);
    a.foreground(true);
    a.retry();
    wait(|| a.status() == Status::Disconnected && rig.controls.viewer.borrow().is_none()).await;
    rig.done().await;
}

#[tokio::test]
async fn sleeping_socket_that_never_answers_reconnects_without_prompt() {
    let (listener, link, identity) = listener().await;
    let device = Arc::new(Identity::generate().unwrap());
    let client = Client::start(device.clone(), link);
    let mut first = Session::accept(listener.accept().await.unwrap().0, &identity)
        .await
        .unwrap();
    assert_eq!(first.rx.control::<Request>().await.unwrap(), Request::Hello);
    first
        .tx
        .control(&Reply::Ready { control: true })
        .await
        .unwrap();
    assert!(matches!(
        first.rx.control::<Request>().await.unwrap(),
        Request::Resume(_)
    ));
    client.foreground(false);
    assert_eq!(first.rx.control::<Request>().await.unwrap(), Request::Pause);
    client.foreground(true);
    assert!(matches!(
        first.rx.control::<Request>().await.unwrap(),
        Request::Resume(_)
    ));
    // Buffered traffic from the old foreground period is not proof of liveness.
    first.tx.control(&Reply::Pong(1)).await.unwrap();
    wait(|| client.status() == Status::Resuming).await;
    client.send(Input::Text('z'));
    assert!(
        timeout(Duration::from_millis(100), first.rx.control::<Request>())
            .await
            .is_err()
    );
    let (socket, _) = timeout(WAKE_TIMEOUT + Duration::from_secs(2), listener.accept())
        .await
        .unwrap()
        .unwrap();
    let mut second = Session::accept(socket, &identity).await.unwrap();
    assert_eq!(second.peer, device.public);
    assert_eq!(
        second.rx.control::<Request>().await.unwrap(),
        Request::Hello
    );
    second
        .tx
        .control(&Reply::Ready { control: true })
        .await
        .unwrap();
    assert_eq!(
        second.rx.control::<Request>().await.unwrap(),
        Request::Resume(1)
    );
    second.tx.control(&Reply::Pong(1)).await.unwrap();
    let encoded = riftdesk_protocol::video::Encoder::default()
        .encode(image(44), false)
        .unwrap()
        .unwrap();
    second
        .tx
        .control(&Reply::Frame(encoded.header))
        .await
        .unwrap();
    for tile in &encoded.tiles {
        second.tx.tile(tile).await.unwrap();
    }
    wait(|| matches!(client.status(), Status::Live { .. })).await;
    client.disconnect();
    wait(|| client.status() == Status::Disconnected).await;
    assert!(
        timeout(Duration::from_millis(150), listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn reconnect_after_socket_loss_while_backgrounded() {
    let (listener, link, identity) = listener().await;
    let client = Client::start(Arc::new(Identity::generate().unwrap()), link);
    let mut first = Session::accept(listener.accept().await.unwrap().0, &identity)
        .await
        .unwrap();
    assert_eq!(first.rx.control::<Request>().await.unwrap(), Request::Hello);
    first
        .tx
        .control(&Reply::Ready { control: true })
        .await
        .unwrap();
    let _ = first.rx.control::<Request>().await.unwrap();
    client.foreground(false);
    assert_eq!(first.rx.control::<Request>().await.unwrap(), Request::Pause);
    drop(first);
    assert!(
        timeout(Duration::from_millis(250), listener.accept())
            .await
            .is_err()
    );
    client.foreground(true);
    let _ = timeout(Duration::from_secs(1), listener.accept())
        .await
        .unwrap()
        .unwrap();
    client.disconnect();
}

#[tokio::test]
async fn rapid_app_switch_releases_held_input_and_drops_stale_events() {
    let mut rig = Rig::new(true).await;
    let client = rig.known();
    wait(|| matches!(client.status(), Status::Live { .. })).await;
    let mut seat = rig.seats.try_recv().unwrap();
    let down = Input::Key {
        code: 29,
        down: true,
    };
    client.send(down);
    assert_eq!(seat.recv().await, Some(down));
    // No runtime yield between these operations. The worker sees just the final value.
    client.foreground(false);
    client.foreground(true);
    client.send(Input::Text('x'));
    assert_eq!(
        timeout(Duration::from_secs(2), seat.recv()).await.unwrap(),
        Some(Input::Release)
    );
    wait(|| matches!(client.status(), Status::Live { .. })).await;
    client.send(Input::Text('y'));
    assert_eq!(
        timeout(Duration::from_secs(2), seat.recv()).await.unwrap(),
        Some(Input::Text('y'))
    );
    assert!(rig.seats.try_recv().is_err());
    rig.done().await;
}
