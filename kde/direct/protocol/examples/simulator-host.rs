//! Disposable loopback-only peer for scripts/test-ipad.sh. No access to a
//! desktop, portal, real input backend, or production config.
use anyhow::{Context, Result, ensure};
use riftdesk_protocol::{
    Input,
    channel::{Identity, Invitation},
    server::{Desktop, Server},
    video::Frame,
};
use std::{net::SocketAddrV4, path::PathBuf, sync::Arc, time::Duration};
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch},
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

fn pattern(second: bool) -> Result<Arc<Frame>> {
    let mut pixels = Vec::with_capacity(2048 * 1536 * 4);
    for y in 0..1536 {
        for x in 0..2048 {
            // A one-pixel red/blue strip catches color subsampling. Change
            // the first pixel while suspended to prove delivery after wake.
            let color = if y == 0 {
                if (x % 2 == 0) ^ second {
                    [255, 0, 0, 255]
                } else {
                    [0, 0, 255, 255]
                }
            } else if (y / 128 + x / 128) % 2 == 0 {
                [0, 107, 99, 255]
            } else {
                [219, 244, 236, 255]
            };
            pixels.extend(color);
        }
    }
    Ok(Arc::new(Frame::new(2048, 1536, pixels)?))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    timeout(Duration::from_secs(210), run()).await?
}

async fn run() -> Result<()> {
    let directory = PathBuf::from(std::env::args().nth(1).context("Missing test directory")?);
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let identity = Arc::new(Identity::generate()?);
    let invitation = Invitation {
        addr: SocketAddrV4::new([127, 0, 0, 1].into(), listener.local_addr()?.port()),
        host: identity.public,
    };
    let (frames, rx) = watch::channel(Some(pattern(false)?));
    let (tx, mut seats) = mpsc::channel(1);
    let (server, mut controls) = Server::new(
        identity,
        Desktop {
            frames: rx,
            seats: tx,
            control: true,
            balanced: false,
        },
    );
    let stop = CancellationToken::new();
    controls.pair(true);
    let task = tokio::spawn(server.run(listener, stop.clone()));
    std::fs::write(directory.join("invitation"), invitation.to_string())?;
    let request = controls.requests.recv().await.context("No comparison")?;
    let read_code = loop {
        if let Ok(value) = std::fs::read_to_string(directory.join("compare")) {
            break value;
        }
        sleep(Duration::from_millis(80)).await;
    };
    ensure!(
        read_code.trim() == format!("{:06}", request.code),
        "Mismatched pairing digits"
    );
    controls.trust([request.peer]);
    controls.pair(false);
    request
        .answer
        .send(true)
        .map_err(|_| anyhow::anyhow!("Client cancelled"))?;
    let mut seat = seats.recv().await.context("No authorized input channel")?;
    ensure!(
        seat.recv().await
            == Some(Input::Key {
                code: 29,
                down: true
            }),
        "Missing simulated key"
    );
    let mut released = false;
    loop {
        tokio::select! {
            changed=controls.viewer.changed()=>{
                changed?;
                if controls.viewer.borrow().is_some_and(|v| v.paused){
                    frames.send_replace(Some(pattern(true)?));
                    std::fs::write(directory.join("paused"),"paused")?;
                }
            }
            event=seat.recv()=>match event {
                Some(Input::Release)=>{released=true;}
                Some(Input::Key{code:28,down:true}) if released=>break,
                other=>anyhow::bail!("Unexpected simulator input {other:?}"),
            }
        }
    }
    ensure!(seats.try_recv().is_err(), "iPad created a second seat");
    std::fs::write(
        directory.join("passed"),
        "same seat, fresh frame and keyboard input",
    )?;
    // Leave the frame up until the script has taken the screenshot.
    while !directory.join("done").exists() {
        sleep(Duration::from_millis(100)).await;
    }
    stop.cancel();
    task.await?
}
