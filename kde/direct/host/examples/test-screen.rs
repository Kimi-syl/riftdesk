//! Synthetic BGRx output for the isolated integration tests. Follow the
//! negotiated dimensions and use a padded stride like a compositor can.
#![forbid(unsafe_code)]
use anyhow::{Result, ensure};
use pw::{
    context::ContextRc,
    loop_::Timeout,
    main_loop::MainLoopRc,
    properties::PropertiesBox,
    spa::{
        param::ParamBuffers,
        param::{
            ParamType,
            format::{FormatProperties as F, MediaSubtype, MediaType},
            video::{VideoFormat, VideoInfoRaw},
        },
        pod::{self, PodBuf, Property, Value},
        utils::{Fraction, Rectangle, SpaTypes},
    },
    stream::{Connect, OutputStream, StreamFlags, StreamState},
};
use std::{
    cell::Cell,
    os::unix::net::UnixStream,
    rc::Rc,
    time::{Duration, Instant},
};

fn main() -> Result<()> {
    let socket = std::env::var("RIFT_SYNTHETIC_SOCKET")?;
    pw::load()?;
    let main = MainLoopRc::new(None)?;
    let context = ContextRc::new(&main, None)?;
    let core = context.connect_fd_rc(UnixStream::connect(socket)?.into(), None)?;
    let mut props = PropertiesBox::new();
    props.insert("media.type", "Video")?;
    props.insert("media.class", "Video/Source")?;
    props.insert("media.role", "Screen")?;
    props.insert("node.name", "riftdesk-test-screen")?;
    let stream = OutputStream::new(core, "RiftDesk test screen", props)?;
    let offer = PodBuf::new(&Value::Object(pod::object!(
        SpaTypes::ObjectParamFormat,
        ParamType::EnumFormat,
        pod::property!(F::MediaType, Id, MediaType::Video),
        pod::property!(F::MediaSubtype, Id, MediaSubtype::Raw),
        pod::property!(F::VideoFormat, Id, VideoFormat::BGRx),
        pod::property!(
            F::VideoSize,
            Choice,
            Range,
            Rectangle,
            Rectangle {
                width: 320,
                height: 240
            },
            Rectangle {
                width: 200,
                height: 200
            },
            Rectangle {
                width: 4096,
                height: 4096
            }
        ),
        pod::property!(F::VideoFramerate, Fraction, Fraction { num: 0, denom: 1 }),
        pod::property!(
            F::VideoMaxFramerate,
            Choice,
            Range,
            Fraction,
            Fraction { num: 60, denom: 1 },
            Fraction { num: 0, denom: 1 },
            Fraction { num: 60, denom: 1 }
        )
    )))?;
    let geometry = Rc::new(Cell::new((0, 0)));
    let size = geometry.clone();
    let _listener = stream
        .add_listener_local()
        .param_changed(move |stream, id, raw| {
            let Some(format) = raw.filter(|_| id == ParamType::Format) else {
                return;
            };
            let mut video = VideoInfoRaw::new();
            video.parse(format).unwrap();
            let width = video.size().width;
            let height = video.size().height;
            assert!((200..=4096).contains(&width) && (200..=4096).contains(&height));
            let stride = width * 4 + 16;
            size.set((stride, height));
            let buffers = PodBuf::new(&Value::Object(pod::Object {
                type_: SpaTypes::ObjectParamBuffers.as_raw(),
                id: ParamType::Buffers.as_raw(),
                properties: vec![
                    Property::new(ParamBuffers::Buffers.as_raw(), Value::Int(3)),
                    Property::new(ParamBuffers::Blocks.as_raw(), Value::Int(1)),
                    Property::new(
                        ParamBuffers::Size.as_raw(),
                        Value::Int((height * stride) as i32),
                    ),
                    Property::new(ParamBuffers::Stride.as_raw(), Value::Int(stride as i32)),
                ],
            }))
            .unwrap();
            stream.update_params(&[&buffers]).unwrap();
        })
        .process(move |stream| {
            let Some(mut buffer) = stream.dequeue_buffer() else {
                return;
            };
            let (stride, height) = geometry.get();
            let len = stride * height;
            let data = &mut buffer.data_mut(0).unwrap()[..len as usize];
            data.fill(0);
            for row in data.chunks_exact_mut(stride as usize) {
                // Adjacent red and blue, a green right edge and nonzero padding.
                row[..8].copy_from_slice(&[0, 0, 255, 0, 255, 0, 0, 0]);
                row[stride as usize - 20..].fill(85);
                row[stride as usize - 20..stride as usize - 16].copy_from_slice(&[0, 255, 0, 0]);
            }
            let chunk = buffer.chunk_mut(0).unwrap();
            *chunk.offset_mut() = 0;
            *chunk.stride_mut() = stride as i32;
            *chunk.size_mut() = len;
        })
        .register();
    stream.connect(Connect {
        flags: StreamFlags::DRIVER | StreamFlags::MAP_BUFFERS,
        params: &[&offer],
        ..Default::default()
    })?;
    let mut next = Instant::now();
    loop {
        main.loop_()
            .iterate(Timeout::Finite(Duration::from_millis(20)))?;
        ensure!(
            !matches!(stream.state(), StreamState::Error(_)),
            "Failed to produce a test screen"
        );
        if matches!(stream.state(), StreamState::Streaming) && Instant::now() >= next {
            stream.trigger_process()?;
            next = Instant::now() + Duration::from_millis(100);
        }
    }
}
