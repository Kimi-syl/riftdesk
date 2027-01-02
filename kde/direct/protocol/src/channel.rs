//! The invitation pins the server key. Noise IK authenticates both endpoints.
//! Approval is *after* the first authenticated transport packet to prevent a
//! replayed first flight from displaying a pairing prompt or taking a session.
use std::{
    fmt,
    net::{Ipv4Addr, SocketAddrV4},
    str::FromStr,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use snow::{
    Builder, TransportState,
    params::DHChoice,
    resolvers::{CryptoResolver, DefaultResolver},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        TcpStream,
        tcp::{OwnedReadHalf, OwnedWriteHalf},
    },
    time::timeout,
};
use tokio_util::codec::{FramedRead, LengthDelimitedCodec};
use zeroize::{ZeroizeOnDrop, Zeroizing};

const PROTOCOL: &str = "Noise_IK_25519_ChaChaPoly_BLAKE2s";
const PROLOGUE: &[u8] = b"RiftDesk/direct/1";
const PREFIX: &str = "riftdesk://";
const CONTROL: u8 = 1;
const TILE: u8 = 2;
const MAX_CONTROL: usize = 128;
const MAX_PACKET: usize = 65535;
const TAG: usize = 16;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Hash, Serialize, Deserialize)]
pub struct Peer(pub [u8; 32]);

impl Peer {
    pub fn label(self) -> String {
        URL_SAFE_NO_PAD.encode(&self.0[..9])
    }
}

#[derive(ZeroizeOnDrop)]
pub struct Identity {
    secret: [u8; 32],
    #[zeroize(skip)]
    pub public: Peer,
}

impl Identity {
    pub fn generate() -> Result<Self> {
        let keys = Builder::new(PROTOCOL.parse()?).generate_keypair()?;
        Self::load(&Zeroizing::new(keys.private))
    }

    pub fn load(bytes: &[u8]) -> Result<Self> {
        let secret: [u8; 32] = bytes
            .try_into()
            .context("Expected a 32-byte device identity")?;
        let mut dh = DefaultResolver
            .resolve_dh(&DHChoice::Curve25519)
            .context("X25519 unavailable")?;
        dh.set(&secret);
        Ok(Self {
            secret,
            public: Peer(dh.pubkey().try_into()?),
        })
    }

    /// For Keychain / owner-only host storage. Never sent to the peer.
    pub fn secret(&self) -> &[u8; 32] {
        &self.secret
    }
}

/// Direct access only. No DNS lookup or public Internet listener.
pub fn local(ip: Ipv4Addr) -> bool {
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || (ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Invitation {
    pub addr: SocketAddrV4,
    pub host: Peer,
}

impl fmt::Display for Invitation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{PREFIX}{}/{}",
            self.addr,
            URL_SAFE_NO_PAD.encode(self.host.0)
        )
    }
}

impl FromStr for Invitation {
    type Err = anyhow::Error;
    fn from_str(text: &str) -> Result<Self> {
        let text = text.trim();
        ensure!(text.len() < 128, "Invalid host link");
        let (addr, key) = text
            .strip_prefix(PREFIX)
            .and_then(|s| s.split_once('/'))
            .context("Paste the complete RiftDesk host link")?;
        let addr: SocketAddrV4 = addr.parse().context("Expected an IPv4 address and port")?;
        ensure!(
            local(*addr.ip()) && addr.port() != 0,
            "Use a LAN or Tailscale address"
        );
        let key = URL_SAFE_NO_PAD.decode(key).context("Invalid host key")?;
        let host = Peer(
            key.as_slice()
                .try_into()
                .context("Invalid host key length")?,
        );
        Ok(Self { addr, host })
    }
}

type Crypto = Arc<Mutex<TransportState>>;

pub struct Session {
    pub peer: Peer,
    pub code: u32,
    pub tx: Sender,
    pub rx: Receiver,
}

pub struct Sender {
    crypto: Crypto,
    stream: OwnedWriteHalf,
    wire: Vec<u8>,
}

pub struct Receiver {
    crypto: Crypto,
    stream: FramedRead<OwnedReadHalf, LengthDelimitedCodec>,
    clear: Vec<u8>,
}

pub enum Packet<'a, M> {
    Control(M),
    Tile(&'a [u8]),
}

impl Session {
    pub async fn dial(identity: &Identity, host: Invitation) -> Result<Self> {
        let socket = timeout(Duration::from_secs(4), TcpStream::connect(host.addr))
            .await
            .context("Host did not answer")??;
        Self::open(socket, identity, Some(host.host)).await
    }

    #[cfg(feature = "host")]
    pub async fn accept(socket: TcpStream, identity: &Identity) -> Result<Self> {
        Self::open(socket, identity, None).await
    }

    async fn open(mut socket: TcpStream, identity: &Identity, host: Option<Peer>) -> Result<Self> {
        socket.set_nodelay(true)?;
        let builder = Builder::new(PROTOCOL.parse()?)
            .prologue(PROLOGUE)?
            .local_private_key(&identity.secret)?;
        let mut state = if let Some(pin) = &host {
            builder.remote_public_key(&pin.0)?.build_initiator()?
        } else {
            builder.build_responder()?
        };
        timeout(Duration::from_secs(5), async {
            let mut buf = [0; 256];
            while !state.is_handshake_finished() {
                if state.is_my_turn() {
                    let n = state.write_message(&[], &mut buf)?;
                    socket.write_u16(n as u16).await?;
                    socket.write_all(&buf[..n]).await?;
                } else {
                    let n = usize::from(socket.read_u16().await?);
                    ensure!(n <= buf.len(), "Invalid handshake length");
                    socket.read_exact(&mut buf[..n]).await?;
                    ensure!(
                        state.read_message(&buf[..n], &mut [])? == 0,
                        "Unexpected handshake payload"
                    );
                }
            }
            Ok::<_, anyhow::Error>(())
        })
        .await
        .context("Handshake timed out")??;
        let peer = Peer(
            state
                .get_remote_static()
                .context("Missing peer identity")?
                .try_into()?,
        );
        let code = u32::from_be_bytes(state.get_handshake_hash()[..4].try_into()?) % 1_000_000;
        let crypto = Arc::new(Mutex::new(state.into_transport_mode()?));
        let (reader, writer) = socket.into_split();
        let stream = LengthDelimitedCodec::builder()
            .length_field_type::<u16>()
            .max_frame_length(MAX_PACKET)
            .new_read(reader);
        Ok(Self {
            peer,
            code,
            tx: Sender {
                crypto: crypto.clone(),
                stream: writer,
                wire: vec![0; MAX_PACKET + 2],
            },
            rx: Receiver {
                crypto,
                stream,
                clear: vec![0; MAX_PACKET],
            },
        })
    }
}

impl Sender {
    pub async fn control(&mut self, msg: &impl Serialize) -> Result<()> {
        let mut buf = [0; MAX_CONTROL + 1];
        buf[0] = CONTROL;
        let n = postcard::to_slice(msg, &mut buf[1..])?.len();
        self.send(&buf[..=n]).await
    }

    #[cfg(feature = "host")]
    pub async fn tile(&mut self, tile: &[u8]) -> Result<()> {
        let mut bytes = Vec::with_capacity(tile.len() + 1);
        bytes.push(TILE);
        bytes.extend_from_slice(tile);
        self.send(&bytes).await
    }

    // A failed or cancelled write invalidates the session. Callers drop both
    // halves on timeout, never retry a partially written packet.
    async fn send(&mut self, clear: &[u8]) -> Result<()> {
        ensure!(clear.len() <= MAX_PACKET - TAG, "Packet too large");
        let len = self
            .crypto
            .lock()
            .unwrap()
            .write_message(clear, &mut self.wire[2..])?;
        self.wire[..2].copy_from_slice(&(len as u16).to_be_bytes());
        timeout(
            Duration::from_secs(5),
            self.stream.write_all(&self.wire[..len + 2]),
        )
        .await??;
        Ok(())
    }
}

impl Receiver {
    /// Cancellation safe. The framed reader owns any partial length or body.
    pub async fn packet<M: DeserializeOwned>(&mut self) -> Result<Packet<'_, M>> {
        let msg = self.stream.next().await.context("Peer disconnected")??;
        ensure!(msg.len() > TAG, "Missing payload");
        let n = self
            .crypto
            .lock()
            .unwrap()
            .read_message(&msg, &mut self.clear)?;
        let data = &self.clear[1..n];
        match self.clear[0] {
            CONTROL if data.len() <= MAX_CONTROL => {
                let (m, rest) = postcard::take_from_bytes(data)?;
                ensure!(rest.is_empty(), "Trailing data");
                Ok(Packet::Control(m))
            }
            TILE => Ok(Packet::Tile(data)),
            _ => anyhow::bail!("Invalid record"),
        }
    }

    pub async fn control<M: DeserializeOwned>(&mut self) -> Result<M> {
        match self.packet().await? {
            Packet::Control(m) => Ok(m),
            _ => anyhow::bail!("Unexpected image record"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pinned_private_destinations() -> Result<()> {
        let identity = Identity::generate()?;
        assert_eq!(Identity::load(identity.secret())?.public, identity.public);
        for addr in ["10.0.0.2:4222", "100.64.1.2:3456", "192.168.1.3:3333"] {
            let link = Invitation {
                addr: addr.parse()?,
                host: identity.public,
            };
            assert_eq!(link.to_string().parse::<Invitation>()?, link);
        }
        for addr in [
            "0.0.0.0:4242",
            "100.128.0.1:3333",
            "8.8.8.8:4444",
            "10.0.0.1:0",
            "example.org:80",
            "localhost@10.0.0.1:8888",
        ] {
            assert!(
                format!("riftdesk://{addr}/{}", URL_SAFE_NO_PAD.encode([0u8; 32]))
                    .parse::<Invitation>()
                    .is_err()
            );
        }
        assert!(
            "riftdesk://127.0.0.1:1000/foo"
                .parse::<Invitation>()
                .is_err()
        );
        Ok(())
    }
}
