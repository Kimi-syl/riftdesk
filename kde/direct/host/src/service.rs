use crate::{
    capture::{self, Source},
    display::Screens,
    input::Access,
    profile::{Output, PORT, Profile, Store},
};
use anyhow::{Context, Result, bail, ensure};
use ashpd::desktop::{
    PersistMode,
    remote_desktop::{DeviceType, RemoteDesktop, SelectDevicesOptions},
    screencast::{CursorMode, Screencast, SelectSourcesOptions, SourceType, Stream},
};
use futures_util::StreamExt;
use rift::{
    channel::{Identity, Invitation},
    server::{Controls, Desktop, Seat, Server},
    video::Frame,
};
use std::{net::SocketAddrV4, os::fd::OwnedFd, sync::Arc, time::Duration};
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub enum Stage {
    Permission,
    Preparing,
    Ready {
        size: (usize, usize),
        remembered: bool,
    },
    Ended(String),
}

pub struct Running {
    pub controls: Controls,
    pub stage: watch::Receiver<Stage>,
    pub link: Invitation,
    pub stop: CancellationToken,
}
impl Drop for Running {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

struct Service {
    store: Store,
    config: Profile,
    stage: watch::Sender<Stage>,
    frames: watch::Sender<Option<Arc<Frame>>>,
    seats: mpsc::Receiver<Seat>,
    server: Server,
    address: SocketAddrV4,
    stop: CancellationToken,
}

pub fn start(config: Profile, store: Store, identity: Arc<Identity>) -> Result<Running> {
    config.validate()?;
    ensure!(
        std::env::var("XDG_SESSION_TYPE").as_deref() == Ok("wayland"),
        "Start sharing inside a Plasma Wayland session."
    );
    let address = SocketAddrV4::new(config.address.context("Choose a private address")?, PORT);
    let link = Invitation {
        addr: address,
        host: identity.public,
    };
    let (frames, rx) = watch::channel(None);
    let (input, seats) = mpsc::channel(2);
    let (server, controls) = Server::new(
        identity,
        Desktop {
            frames: rx,
            seats: input,
            control: config.control,
            balanced: config.balanced,
        },
    );
    controls.trust(config.devices.iter().copied());
    let (stage, status) = watch::channel(Stage::Permission);
    let stop = CancellationToken::new();
    let service = Service {
        store,
        config,
        stage: stage.clone(),
        frames,
        seats,
        server,
        address,
        stop: stop.clone(),
    };
    tokio::spawn(async move {
        let end = match service.run().await {
            Ok(()) => "Sharing stopped.".to_owned(),
            Err(e) => format!("{e:#}"),
        };
        stage.send_replace(Stage::Ended(end));
    });
    Ok(Running {
        controls,
        stage: status,
        link,
        stop,
    })
}

impl Service {
    async fn run(self) -> Result<()> {
        let screens = if self.config.output == Output::Retina {
            Some(Screens::read().await?)
        } else {
            None
        };
        let sc = Screencast::new()
            .await
            .context("Open the KDE ScreenCast portal")?;
        let token = self.store.token(&self.config)?;
        let persist = if self.config.restore {
            PersistMode::ExplicitlyRevoked
        } else {
            PersistMode::DoNot
        };
        let source = if self.config.output == Output::Desktop {
            SourceType::MONITOR
        } else {
            SourceType::VIRTUAL
        };
        ensure!(
            sc.available_source_types().await?.contains(source),
            "KDE does not offer this screen type. Update xdg-desktop-portal-kde."
        );
        let options = SelectSourcesOptions::default()
            .set_multiple(false)
            .set_cursor_mode(CursorMode::EMBEDDED)
            .set_sources(source);
        let stop = self.stop.clone();
        if self.config.control {
            let rd = RemoteDesktop::new()
                .await
                .context("Open the KDE RemoteDesktop portal")?;
            let session = rd.create_session(Default::default()).await?;
            let share = async {
                let devices = DeviceType::KEYBOARD | DeviceType::POINTER;
                let selection = SelectDevicesOptions::default()
                    .set_devices(devices)
                    .set_persist_mode(persist)
                    .set_restore_token(token.as_deref());
                rd.select_devices(&session, selection).await?.response()?;
                sc.select_sources(&session, options).await?.response()?;
                let reply = rd
                    .start(&session, None, Default::default())
                    .await?
                    .response()
                    .context("Allow KDE screen sharing and remote control")?;
                ensure!(
                    reply.devices().contains(devices),
                    "KDE did not grant keyboard and pointer access"
                );
                self.store
                    .update_token(&self.config, reply.restore_token())?;
                let stream = self.select(reply.streams())?;
                let fd = sc
                    .open_pipe_wire_remote(&session, Default::default())
                    .await?;
                let logical = if self.config.output == Output::Retina {
                    self.config.logical()
                } else {
                    let (w, h) = stream
                        .size()
                        .context("KDE omitted the logical size. Try a single display.")?;
                    (u32::try_from(w)?, u32::try_from(h)?)
                };
                let access = Access {
                    portal: &rd,
                    session: &session,
                    node: stream.pipe_wire_node_id(),
                    logical,
                };
                self.serve(
                    stream,
                    fd,
                    screens,
                    Some(access),
                    reply.restore_token().is_some(),
                )
                .await
            };
            let result = {
                let closed = session.receive_closed().await?;
                tokio::pin!(closed);
                tokio::select! {
                    _=stop.cancelled()=>Ok(()),
                    _=closed.next()=>Ok(()),
                    result=share=>result,
                }
            };
            let _ = timeout(Duration::from_secs(3), session.close()).await;
            result
        } else {
            // View-only never requests or receives an input capability.
            let session = sc.create_session(Default::default()).await?;
            let share = async {
                sc.select_sources(
                    &session,
                    options
                        .set_persist_mode(persist)
                        .set_restore_token(token.as_deref()),
                )
                .await?
                .response()?;
                let reply = sc
                    .start(&session, None, Default::default())
                    .await?
                    .response()
                    .context("Choose the screen to share in KDE")?;
                self.store
                    .update_token(&self.config, reply.restore_token())?;
                let stream = self.select(reply.streams())?;
                let fd = sc
                    .open_pipe_wire_remote(&session, Default::default())
                    .await?;
                self.serve(stream, fd, screens, None, reply.restore_token().is_some())
                    .await
            };
            let result = {
                let closed = session.receive_closed().await?;
                tokio::pin!(closed);
                tokio::select! {
                    _=stop.cancelled()=>Ok(()),
                    _=closed.next()=>Ok(()),
                    result=share=>result,
                }
            };
            let _ = timeout(Duration::from_secs(3), session.close()).await;
            result
        }
    }
    fn select<'a>(&self, streams: &'a [Stream]) -> Result<&'a Stream> {
        let [stream] = streams else {
            bail!("Select exactly one screen")
        };
        if self.config.output != Output::Desktop {
            ensure!(
                stream.source_type() == Some(SourceType::VIRTUAL),
                "KDE did not provide a dedicated virtual screen. The physical desktop was not shared."
            );
        }
        Ok(stream)
    }

    async fn serve(
        self,
        stream: &Stream,
        remote: OwnedFd,
        screens: Option<Screens>,
        access: Option<Access<'_>>,
        remembered: bool,
    ) -> Result<()> {
        self.stage.send_replace(Stage::Preparing);
        let source = Source {
            remote,
            node: stream.pipe_wire_node_id(),
            serial: stream.pipewire_serial(),
            resolution: self.config.resolution(),
            fps: self.config.fps,
        };
        let mut preview = self.frames.subscribe();
        let shutdown = self.stop.child_token();
        let cancel = shutdown.clone();
        let _guard = shutdown.clone().drop_guard();
        let capture =
            tokio::task::spawn_blocking(move || capture::run(source, self.frames, cancel));
        let active = async {
            preview
                .changed()
                .await
                .context("KDE ended screen capture")?;
            let size = preview
                .borrow()
                .as_ref()
                .context("Missing first frame")?
                .size();
            if let Some(screens) = screens {
                ensure!(
                    size == (self.config.width as usize, self.config.height as usize),
                    "KWin did not negotiate the requested size"
                );
                screens.scale(&self.config, stream.mapping_id()).await?;
            }
            // Bind only after local grant, first frame, and mode verification.
            let listener = TcpListener::bind(self.address)
                .await
                .context("Unable to listen on this interface")?;
            self.stage.send_replace(Stage::Ready { size, remembered });
            let input = async {
                if let Some(access) = access {
                    access.run(self.seats).await
                } else {
                    std::future::pending::<Result<()>>().await
                }
            };
            tokio::select! {
                result=self.server.run(listener,shutdown)=>result,
                result=input=>result,
            }
        };
        tokio::select! {
            biased;
            result=capture=>result?,
            result=active=>result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rift::{
        Button, Input,
        client::{Client, Status},
    };
    use std::{fs, net::Ipv4Addr, path::PathBuf};
    use tokio::time::sleep;

    async fn until(mut ready: impl FnMut() -> bool) -> Result<()> {
        timeout(Duration::from_secs(15), async {
            while !ready() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .context("Timed out waiting for synthetic portal")?;
        Ok(())
    }

    fn is_ready(host: &Running) -> bool {
        matches!(*host.stage.borrow(), Stage::Ready { .. } | Stage::Ended(_))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires the isolated D-Bus peer and synthetic source in scripts/test-capture.sh"]
    async fn synthetic_portal_roundtrip() -> Result<()> {
        let dir =
            PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR").context("Missing test directory")?);
        ensure!(
            dir.join("portal-ready").exists() && std::env::var("RIFT_SYNTHETIC_SOCKET").is_ok(),
            "Start the isolated fixture first"
        );
        let events = || fs::read_to_string(dir.join("events")).unwrap_or_default();
        let store = Store::open()?;
        let identity = store.identity()?;
        let device = Arc::new(Identity::generate()?);
        let mut config = Profile {
            address: Some(Ipv4Addr::LOCALHOST),
            restore: true,
            ..Profile::default()
        };
        let mut host = start(config.clone(), store.clone(), identity.clone())?;
        let link = host.link;
        until(|| is_ready(&host)).await?;
        assert!(
            matches!(
                *host.stage.borrow(),
                Stage::Ready {
                    size: (2048, 1536),
                    remembered: true
                }
            ),
            "{:?}",
            host.stage.borrow()
        );
        assert_eq!(fs::read_to_string(dir.join("display"))?, "2");
        assert_eq!(store.token(&config)?.as_deref(), Some("synthetic-grant"));
        host.controls.pair(true);
        let client = Client::start(device.clone(), link);
        let pair = timeout(Duration::from_secs(5), host.controls.requests.recv())
            .await?
            .context("Missing comparison")?;
        until(|| client.status() == Status::Compare(pair.code)).await?;
        ensure!(client.frame().is_none());
        config.devices.push(pair.peer);
        store.save(&config)?;
        host.controls.trust([pair.peer]);
        host.controls.pair(false);
        pair.answer.send(true).unwrap();
        until(|| matches!(client.status(), Status::Live { control: true, .. })).await?;
        let image = client.frame().unwrap();
        assert_eq!(image.size(), (2048, 1536));
        for row in image.pixels().as_chunks::<{ 2048 * 4 }>().0 {
            assert_eq!(&row[..8], &[255, 0, 0, 255, 0, 0, 255, 255]);
            assert_eq!(&row[row.len() - 4..], &[0, 255, 0, 255]);
        }
        for event in [
            Input::Move {
                x: u16::MAX,
                y: u16::MAX,
            },
            Input::Button {
                button: Button::Left,
                down: true,
            },
            Input::Key {
                code: 29,
                down: true,
            },
            Input::Key {
                code: 116,
                down: true,
            },
        ] {
            client.send(event);
        }
        until(|| events().contains("NotifyKeyboardKeycode [29, 1]")).await?;
        client.foreground(false);
        until(|| events().contains("NotifyKeyboardKeycode [29, 0]")).await?;
        let log = events();
        assert!(
            log.contains("SelectDevices 3") && log.contains("SelectSources 4"),
            "{log}"
        );
        assert!(log.contains("1023.0, 767.0]"), "{log}");
        assert!(log.contains("NotifyPointerButton [272, 0]"));
        assert!(!log.contains("[116,"), "power key must be blocked");
        client.foreground(true);
        until(|| matches!(client.status(), Status::Live { .. })).await?;
        client.send(Input::Text('a'));
        until(|| events().contains("NotifyKeyboardKeysym [97, 0]")).await?;
        assert_eq!(events().matches("CreateSession").count(), 1);
        client.disconnect();
        until(|| host.controls.viewer.borrow().is_none()).await?;
        let again = Client::start(device.clone(), link);
        until(|| matches!(again.status(), Status::Live { .. })).await?;
        assert!(host.controls.requests.try_recv().is_err());
        host.controls.trust([]);
        until(|| again.status() == Status::Denied(rift::Denied::Revoked)).await?;
        assert!(again.frame().is_none());
        host.stop.cancel();
        until(|| matches!(*host.stage.borrow(), Stage::Ended(_))).await?;
        assert!(events().contains("Close"));
        assert!(tokio::net::TcpStream::connect(link.addr).await.is_err());

        // Restart with the same approved key and the matching grant. If KDE
        // returns a physical display for a virtual request, never listen.
        fs::remove_file(dir.join("display"))?;
        fs::write(dir.join("wrong-source"), "")?;
        let host = start(store.load()?, store.clone(), identity.clone())?;
        until(|| is_ready(&host)).await?;
        assert!(matches!(&*host.stage.borrow(),Stage::Ended(e) if e.contains("dedicated virtual")));
        assert!(events().contains("Restored"));
        assert!(tokio::net::TcpStream::connect(link.addr).await.is_err());

        // A view-only run has its own grant and never selects input devices.
        fs::remove_file(dir.join("wrong-source"))?;
        fs::remove_file(dir.join("display"))?;
        fs::write(dir.join("events"), "")?;
        config.control = false;
        let host = start(config, store, identity)?;
        until(|| is_ready(&host)).await?;
        assert!(
            matches!(*host.stage.borrow(), Stage::Ready { .. }),
            "{:?}",
            host.stage.borrow()
        );
        let view = Client::start(device, host.link);
        until(|| matches!(view.status(), Status::Live { control: false, .. })).await?;
        assert!(!events().contains("SelectDevices"));
        assert!(!events().contains("Restored"));
        host.stop.cancel();
        until(|| matches!(*host.stage.borrow(), Stage::Ended(_))).await?;
        Ok(())
    }
}
