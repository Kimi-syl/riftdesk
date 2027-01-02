//! Consume only the remote and node granted by the desktop portal. Request
//! packed CPU-readable RGB, never a subsampled video or a GPU modifier.
use anyhow::{Context, Result, bail, ensure};
use pw::{
    context::ContextRc,
    loop_::Timeout,
    main_loop::MainLoopRc,
    properties::PropertiesBox,
    spa::{
        buffer::ChunkFlags,
        param::{
            ParamType,
            format::{FormatProperties as F, MediaSubtype, MediaType},
            video::{VideoFormat, VideoInfoRaw},
        },
        pod::{self, PodBuf, Value},
        utils::{Fraction, Rectangle, SpaTypes},
    },
    stream::{Connect, InputStream, StreamFlags, StreamState},
};
use rift::video::{Frame, MAX_SIDE};
use std::{
    cell::Cell,
    os::fd::OwnedFd,
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

pub struct Source {
    pub remote: OwnedFd,
    pub node: u32,
    pub serial: Option<u64>,
    pub resolution: Option<(u32, u32)>,
    pub fps: u32,
}

fn offer(size: Option<(u32, u32)>, fps: u32, fmt: VideoFormat) -> Result<PodBuf> {
    let size = match size {
        Some((width, height)) => {
            pod::property!(F::VideoSize, Rectangle, Rectangle { width, height })
        }
        None => pod::property!(
            F::VideoSize,
            Choice,
            Range,
            Rectangle,
            Rectangle {
                width: 1920,
                height: 1080
            },
            Rectangle {
                width: 1,
                height: 1
            },
            Rectangle {
                width: MAX_SIDE as u32,
                height: MAX_SIDE as u32
            }
        ),
    };
    let zero = Fraction { num: 0, denom: 1 };
    let limit = Fraction { num: fps, denom: 1 };
    Ok(PodBuf::new(&Value::Object(pod::object!(
        SpaTypes::ObjectParamFormat,
        ParamType::EnumFormat,
        pod::property!(F::MediaType, Id, MediaType::Video),
        pod::property!(F::MediaSubtype, Id, MediaSubtype::Raw),
        pod::property!(F::VideoFormat, Id, fmt),
        size,
        pod::property!(
            F::VideoFramerate,
            Choice,
            Range,
            Fraction,
            limit,
            zero,
            limit
        ),
        pod::property!(
            F::VideoMaxFramerate,
            Choice,
            Range,
            Fraction,
            limit,
            zero,
            limit
        )
    )))?)
}

#[derive(Clone, Copy)]
struct Format {
    width: usize,
    height: usize,
    bgr: bool,
    bpp: usize,
}
impl Format {
    fn parse(raw: &pw::spa::pod::Pod) -> Result<Self> {
        let mut info = VideoInfoRaw::new();
        info.parse(raw)?;
        let (bgr, bpp) = match info.format() {
            VideoFormat::BGRx | VideoFormat::BGRA => (true, 4),
            VideoFormat::BGR => (true, 3),
            VideoFormat::RGBx | VideoFormat::RGBA => (false, 4),
            VideoFormat::RGB => (false, 3),
            _ => bail!("PipeWire selected a non-RGB format"),
        };
        Ok(Self {
            width: info.size().width as usize,
            height: info.size().height as usize,
            bgr,
            bpp,
        })
    }
    fn frame(self, buffer: &pw::buffer::InputBuffer<'_>) -> Result<Option<Frame>> {
        let Some(plane) = buffer.datas().first() else {
            return Ok(None);
        };
        let Some(chunk) = plane.chunk() else {
            return Ok(None);
        };
        if chunk.size() == 0
            || chunk
                .flags()
                .intersects(ChunkFlags::EMPTY | ChunkFlags::CORRUPTED)
        {
            return Ok(None);
        }
        let data = plane
            .data()
            .context("PipeWire did not map a CPU-readable buffer")?;
        ensure!(!data.is_empty(), "Empty PipeWire mapping");
        let offset = chunk.offset() as usize % data.len();
        let end = offset
            .checked_add(chunk.size() as usize)
            .context("Invalid buffer length")?;
        let pixels = data.get(offset..end).context("Truncated PipeWire buffer")?;
        let stride = if chunk.stride() == 0 {
            self.width * self.bpp
        } else {
            usize::try_from(chunk.stride()).context("Unsupported negative video stride")?
        };
        let (x, y, w, h) = match buffer
            .crop()
            .filter(|c| c.size.width > 0 && c.size.height > 0)
        {
            Some(c) => (
                usize::try_from(c.position.x)?,
                usize::try_from(c.position.y)?,
                c.size.width as usize,
                c.size.height as usize,
            ),
            None => (0, 0, self.width, self.height),
        };
        ensure!(
            x + w <= self.width && y + h <= self.height && stride >= self.bpp * self.width,
            "Invalid capture crop"
        );
        let pixels = pixels
            .get(y * stride + x * self.bpp..)
            .context("Crop outside buffer")?;
        Ok(Some(if self.bpp == 3 {
            Frame::capture::<3>(w, h, stride, self.bgr, pixels)?
        } else {
            Frame::capture::<4>(w, h, stride, self.bgr, pixels)?
        }))
    }
}

/// Own the PipeWire loop and all of its callbacks on one blocking thread.
/// The watch channel replaces stale captures instead of building a FIFO.
pub fn run(
    source: Source,
    frames: watch::Sender<Option<Arc<Frame>>>,
    stop: CancellationToken,
) -> Result<()> {
    pw::load().context("Install PipeWire on the Fedora host")?;
    let main = MainLoopRc::new(None)?;
    let context = ContextRc::new(&main, None)?;
    let core = context.connect_fd_rc(source.remote, None)?;
    let failure = Rc::new(Cell::new(None));
    let err = failure.clone();
    let _core_listener = core
        .add_listener_local()
        .error(move |id, _, _, msg| {
            if id == 0 {
                err.set(Some(format!("PipeWire disconnected: {msg}")));
            }
        })
        .register();
    let mut properties = PropertiesBox::new();
    properties.insert("media.type", "Video")?;
    properties.insert("media.category", "Capture")?;
    properties.insert("media.role", "Screen")?;
    let id = if let Some(serial) = source.serial {
        properties.insert("target.object", serial.to_string())?;
        None
    } else {
        Some(source.node)
    };
    let stream = InputStream::new(core, "RiftDesk", properties)?;
    let error = failure.clone();
    let format = Rc::new(Cell::new(None::<Format>));
    let format_update = format.clone();
    let format_error = failure.clone();
    let capture_error = failure.clone();
    let started = Rc::new(Cell::new(false));
    let first = started.clone();
    let _listener = stream
        .add_listener_local()
        .state_changed(move |_, _, state| match state {
            StreamState::Error(e) => error.set(Some(format!("PipeWire stream: {e}"))),
            StreamState::Unconnected => error.set(Some("Screen sharing ended".into())),
            _ => {}
        })
        .param_changed(move |_, kind, raw| {
            if kind == ParamType::Format {
                match raw.map(Format::parse).transpose() {
                    Ok(info) => format_update.set(info),
                    Err(e) => format_error.set(Some(e.to_string())),
                }
            }
        })
        .process(move |process| {
            let Some(buffer) = process.dequeue_buffer() else {
                return;
            };
            let Some(format) = format.get() else { return };
            match format.frame(&buffer) {
                Ok(Some(frame)) => {
                    first.set(true);
                    frames.send_replace(Some(Arc::new(frame)));
                }
                Ok(None) => {}
                Err(e) => capture_error.set(Some(e.to_string())),
            }
        })
        .register();
    let params = [
        VideoFormat::BGRx,
        VideoFormat::BGRA,
        VideoFormat::RGBx,
        VideoFormat::RGBA,
        VideoFormat::BGR,
        VideoFormat::RGB,
    ]
    .into_iter()
    .map(|fmt| offer(source.resolution, source.fps, fmt))
    .collect::<Result<Vec<_>>>()?;
    let refs = params.iter().map(|p| &**p).collect::<Vec<_>>();
    stream.connect(Connect {
        id,
        flags: StreamFlags::AUTOCONNECT | StreamFlags::MAP_BUFFERS | StreamFlags::DONT_RECONNECT,
        params: &refs,
    })?;
    let deadline = Instant::now() + Duration::from_secs(12);
    while !stop.is_cancelled() {
        main.loop_()
            .iterate(Timeout::Finite(Duration::from_millis(75)))?;
        if let Some(error) = failure.take() {
            bail!("{error}");
        }
        ensure!(
            started.get() || Instant::now() < deadline,
            "No frame from KDE. Check PipeWire and WirePlumber. For older Plasma, try the desktop or default virtual size."
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_virtual_format_and_dynamic_desktop() {
        for size in [Some((2048, 1536)), Some((2560, 1440)), None] {
            let format = Format::parse(&offer(size, 60, VideoFormat::BGRx).unwrap()).unwrap();
            assert_eq!(
                (format.width, format.height),
                size.map(|(w, h)| (w as usize, h as usize))
                    .unwrap_or((0, 0))
            );
            assert!(format.bgr);
        }
    }

    #[tokio::test]
    #[ignore = "requires the isolated synthetic PipeWire server in scripts/test-capture.sh"]
    async fn synthetic_pipewire() -> Result<()> {
        let path = std::env::var("RIFT_SYNTHETIC_SOCKET")?;
        let node = std::env::var("RIFT_TEST_NODE")?.parse()?;
        let serial = std::env::var("RIFT_TEST_SERIAL")?.parse()?;
        for res in [Some((2048, 1536)), Some((2560, 1440)), None] {
            let remote = std::os::unix::net::UnixStream::connect(&path)?.into();
            let source = Source {
                remote,
                node,
                serial: res.map(|_| serial),
                resolution: res,
                fps: 30,
            };
            let (tx, mut rx) = watch::channel(None);
            let cancel = CancellationToken::new();
            let stop = cancel.clone();
            let task = tokio::task::spawn_blocking(move || run(source, tx, stop));
            let received = tokio::time::timeout(Duration::from_secs(15), rx.changed()).await;
            cancel.cancel();
            task.await??;
            received??;
            let frame = rx.borrow().clone().context("No frame")?;
            eprintln!("PipeWire synthetic source {:?}", frame.size());
            if let Some((w, h)) = res {
                assert_eq!(frame.size(), (w as usize, h as usize));
            }
            for row in frame.pixels().chunks_exact(frame.width() * 4) {
                assert_eq!(&row[..8], &[255, 0, 0, 255, 0, 0, 255, 255]);
                assert_eq!(&row[row.len() - 4..], &[0, 255, 0, 255]);
            }
        }
        Ok(())
    }
}
