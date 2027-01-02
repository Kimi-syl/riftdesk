//! Bounded, independently decodable RGB tiles. 128 x 128 x 3 fits in a
//! single encrypted record even when completely incompressible.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use zune_core::{bytestream::ZCursor, colorspace::ColorSpace, options::DecoderOptions};
use zune_jpeg::JpegDecoder;

const EDGE: usize = 128;
const RAW: u8 = 0;
const LZ4: u8 = 1;
const JPEG444: u8 = 2;
pub const MAX_SIDE: usize = 5120;
const MAX_PIXELS: usize = 4096 * 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Header {
    pub sequence: u64,
    pub width: u16,
    pub height: u16,
    pub tiles: u16,
    pub full: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    width: usize,
    height: usize,
    rgba: Vec<u8>,
}

fn valid(w: usize, h: usize) -> bool {
    (1..=MAX_SIDE).contains(&w) && (1..=MAX_SIDE).contains(&h) && w * h <= MAX_PIXELS
}

impl Frame {
    pub fn new(width: usize, height: usize, rgba: Vec<u8>) -> Result<Self> {
        ensure!(
            valid(width, height) && rgba.len() == width * height * 4,
            "Invalid frame size"
        );
        Ok(Self {
            width,
            height,
            rgba,
        })
    }
    pub fn width(&self) -> usize {
        self.width
    }
    pub fn height(&self) -> usize {
        self.height
    }
    pub fn pixels(&self) -> &[u8] {
        &self.rgba
    }
    pub fn size(&self) -> (usize, usize) {
        (self.width, self.height)
    }

    #[cfg(feature = "host")]
    pub fn capture<const BPP: usize>(
        width: usize,
        height: usize,
        stride: usize,
        bgr: bool,
        data: &[u8],
    ) -> Result<Self> {
        ensure!(
            matches!(BPP, 3 | 4) && valid(width, height) && stride >= width * BPP,
            "Invalid PipeWire geometry"
        );
        let last = (height - 1)
            .checked_mul(stride)
            .and_then(|off| off.checked_add(width * BPP));
        ensure!(
            last.is_some_and(|n| n <= data.len()),
            "Truncated PipeWire frame"
        );
        let mut pixels = Vec::with_capacity(width * height * 4);
        for row in data.chunks(stride).take(height) {
            for px in row[..width * BPP].as_chunks::<BPP>().0 {
                if bgr {
                    pixels.extend_from_slice(&[px[2], px[1], px[0], 255]);
                } else {
                    pixels.extend_from_slice(&[px[0], px[1], px[2], 255]);
                }
            }
        }
        Self::new(width, height, pixels)
    }
}

struct Rect {
    x: usize,
    y: usize,
    w: usize,
    h: usize,
}
impl Rect {
    fn count(w: usize, h: usize) -> usize {
        w.div_ceil(EDGE) * h.div_ceil(EDGE)
    }
    fn at(i: usize, w: usize, h: usize) -> Self {
        let across = w.div_ceil(EDGE);
        let x = (i % across) * EDGE;
        let y = (i / across) * EDGE;
        Self {
            x,
            y,
            w: EDGE.min(w - x),
            h: EDGE.min(h - y),
        }
    }
    fn rows(&self, stride: usize) -> impl Iterator<Item = std::ops::Range<usize>> + '_ {
        (self.y..self.y + self.h).map(move |y| {
            let start = (y * stride + self.x) * 4;
            start..start + self.w * 4
        })
    }
}

#[cfg(feature = "host")]
pub use encode::{Encoder, Update};

#[cfg(feature = "host")]
mod encode {
    use super::*;
    use jpeg_encoder::{ColorType, SamplingFactor};

    pub struct Update {
        pub header: Header,
        pub tiles: Vec<Vec<u8>>,
    }

    #[derive(Default)]
    pub struct Encoder {
        previous: Option<Arc<Frame>>,
        refine: Vec<bool>,
        sequence: u64,
        rgb: Vec<u8>,
    }

    impl Encoder {
        pub fn needs_refinement(&self) -> bool {
            self.refine.iter().any(|&b| b)
        }

        /// Pass balanced=false when the desktop settles to make every
        /// previously quantized tile exact, even without a new capture.
        pub fn encode(&mut self, frame: Arc<Frame>, balanced: bool) -> Result<Option<Update>> {
            let (w, h) = frame.size();
            let prev = self
                .previous
                .as_deref()
                .filter(|old| old.size() == frame.size());
            let count = Rect::count(w, h);
            if prev.is_none() {
                self.refine = vec![false; count];
            }
            let mut tiles = Vec::new();
            for i in 0..count {
                let r = Rect::at(i, w, h);
                if (balanced || !self.refine[i])
                    && prev.is_some_and(|p| {
                        r.rows(w)
                            .all(|range| p.rgba[range.clone()] == frame.rgba[range])
                    })
                {
                    continue;
                }
                self.rgb.clear();
                self.rgb.reserve(r.w * r.h * 3);
                for row in r.rows(w) {
                    for px in frame.rgba[row].as_chunks::<4>().0.iter() {
                        self.rgb.extend_from_slice(&px[..3]);
                    }
                }
                let compressed = lz4_flex::block::compress(&self.rgb);
                let mut codec = if compressed.len() < self.rgb.len() {
                    LZ4
                } else {
                    RAW
                };
                let mut data = if codec == LZ4 { &compressed } else { &self.rgb };
                let mut photo = Vec::new();
                if balanced && data.len() > 2048 && data.len() > self.rgb.len() / 3 {
                    let mut jpeg = jpeg_encoder::Encoder::new(&mut photo, 88);
                    jpeg.set_sampling_factor(SamplingFactor::F_1_1);
                    jpeg.encode(&self.rgb, r.w as u16, r.h as u16, ColorType::Rgb)?;
                    if photo.len() < data.len() {
                        data = &photo;
                        codec = JPEG444;
                    }
                }
                self.refine[i] = codec == JPEG444;
                let mut packet = Vec::with_capacity(data.len() + 3);
                packet.extend_from_slice(&(i as u16).to_be_bytes());
                packet.push(codec);
                packet.extend_from_slice(data);
                tiles.push(packet);
            }
            if tiles.is_empty() {
                return Ok(None);
            }
            self.sequence += 1;
            let header = Header {
                sequence: self.sequence,
                width: w as u16,
                height: h as u16,
                tiles: tiles.len() as u16,
                full: prev.is_none(),
            };
            self.previous = Some(frame);
            Ok(Some(Update { header, tiles }))
        }
    }
}

/// Only publish a completed frame. A disconnect midway through a delta never
/// leaves partially updated pixels on the iPad.
#[derive(Default)]
pub struct Decoder {
    surface: Option<Arc<Frame>>,
    remaining: u16,
    sequence: u64,
    next: usize,
    rgb: Vec<u8>,
}

impl Decoder {
    pub fn start(&mut self, header: Header) -> Result<()> {
        let (w, h) = (usize::from(header.width), usize::from(header.height));
        ensure!(
            self.remaining == 0 && self.sequence.checked_add(1) == Some(header.sequence),
            "Missing frame"
        );
        ensure!(valid(w, h), "Invalid desktop dimensions");
        let n = Rect::count(w, h);
        ensure!(
            header.tiles > 0 && usize::from(header.tiles) <= n,
            "Invalid tile count"
        );
        if header.full {
            ensure!(usize::from(header.tiles) == n, "Incomplete refresh");
            self.surface = Some(Arc::new(Frame::new(w, h, vec![255; w * h * 4])?));
        } else {
            ensure!(
                self.surface
                    .as_ref()
                    .is_some_and(|frame| frame.size() == (w, h)),
                "Delta without base"
            );
        }
        self.remaining = header.tiles;
        self.sequence = header.sequence;
        self.next = 0;
        Ok(())
    }

    pub fn push(&mut self, packet: &[u8]) -> Result<Option<(u64, Arc<Frame>)>> {
        ensure!(self.remaining > 0 && packet.len() >= 4, "Invalid tile");
        let frame = Arc::make_mut(self.surface.as_mut().context("No desktop")?);
        let (w, h) = frame.size();
        let index = usize::from(u16::from_be_bytes([packet[0], packet[1]]));
        ensure!(
            index >= self.next && index + usize::from(self.remaining) <= Rect::count(w, h),
            "Invalid tile index"
        );
        let r = Rect::at(index, w, h);
        let n = r.w * r.h * 3;
        let data = &packet[3..];
        self.rgb.resize(n, 0);
        let rgb = match packet[2] {
            RAW if data.len() == n => data,
            LZ4 => {
                ensure!(
                    lz4_flex::block::decompress_into(data, &mut self.rgb)? == n,
                    "Incorrect tile length"
                );
                &self.rgb
            }
            JPEG444 => {
                let options = DecoderOptions::default()
                    .set_max_width(EDGE)
                    .set_max_height(EDGE)
                    .jpeg_set_max_scans(1)
                    .set_strict_mode(true)
                    .jpeg_set_out_colorspace(ColorSpace::RGB);
                let mut decoder = JpegDecoder::new_with_options(ZCursor::new(data), options);
                decoder
                    .decode_headers()
                    .map_err(|_| anyhow::anyhow!("Invalid JPEG header"))?;
                ensure!(
                    decoder.output_dimensions() == Some((r.w, r.h))
                        && decoder.info().is_some_and(|i| i.components == 3),
                    "Wrong JPEG dimensions"
                );
                decoder
                    .decode_into(&mut self.rgb)
                    .map_err(|_| anyhow::anyhow!("Invalid JPEG data"))?;
                &self.rgb
            }
            _ => bail!("Unknown or invalid tile encoding"),
        };
        for (range, src) in r.rows(w).zip(rgb.chunks_exact(3 * r.w)) {
            for (dst, px) in frame.rgba[range]
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(src.as_chunks::<3>().0.iter())
            {
                dst[..3].copy_from_slice(px);
            }
        }
        self.next = index + 1;
        self.remaining -= 1;
        if self.remaining == 0 {
            return Ok(Some((
                self.sequence,
                self.surface.as_ref().unwrap().clone(),
            )));
        }
        Ok(None)
    }
}

#[cfg(all(feature = "host", test))]
mod tests {
    use super::*;
    fn apply(d: &mut Decoder, update: Update) -> Result<Arc<Frame>> {
        d.start(update.header)?;
        let mut result = None;
        for t in update.tiles {
            assert!(result.is_none());
            result = d.push(&t)?;
        }
        Ok(result.unwrap().1)
    }
    fn chart(w: usize, h: usize) -> Arc<Frame> {
        let mut pixels = vec![255; w * h * 4];
        for (i, p) in pixels.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let x = i % w;
            let y = i / w;
            p[0] = if x % 2 == 0 { 255 } else { 0 };
            p[1] = (x * y) as u8;
            p[2] = 255 - p[0];
        }
        Arc::new(Frame::new(w, h, pixels).unwrap())
    }

    #[test]
    fn retina_exact_pixels_dirty_edges_and_rotation() -> Result<()> {
        let mut e = Encoder::default();
        let mut d = Decoder::default();
        for (w, h) in [(2048, 1536), (1668, 2388), (1, 1), (2560, 1440)] {
            let mut chart = chart(w, h);
            let full = e.encode(chart.clone(), false)?.unwrap();
            assert!(full.header.full);
            let first = apply(&mut d, full)?;
            assert_eq!(first.pixels(), chart.pixels());
            assert!(e.encode(chart.clone(), false)?.is_none());
            let last = w * h * 4 - 2;
            Arc::make_mut(&mut chart).rgba[last] ^= 1;
            let delta = e.encode(chart.clone(), false)?.unwrap();
            assert_eq!(delta.tiles.len(), 1);
            let second = apply(&mut d, delta)?;
            assert_ne!(first.pixels()[last], second.pixels()[last]);
            assert_eq!(second.pixels(), chart.pixels());
        }
        Ok(())
    }

    #[test]
    fn motion_444_refines_to_exact_rgb() -> Result<()> {
        let mut e = Encoder::default();
        let mut d = Decoder::default();
        let image = chart(259, 173);
        let u = e.encode(image.clone(), true)?.unwrap();
        assert!(e.needs_refinement());
        let photo = u.tiles.iter().find(|p| p[2] == JPEG444).unwrap();
        let sof = photo.windows(2).position(|w| w == [0xff, 0xc0]).unwrap();
        // Component sampling factors from the JPEG baseline SOF header.
        for i in [11, 14, 17] {
            assert_eq!(photo[sof + i], 0x11);
        }
        let _preview = apply(&mut d, u)?;
        let refined = apply(&mut d, e.encode(image.clone(), false)?.unwrap())?;
        assert!(!e.needs_refinement());
        assert_eq!(refined.pixels(), image.pixels());
        Ok(())
    }

    #[test]
    fn padding_bgr_and_bad_sizes() -> Result<()> {
        let f = Frame::capture::<4>(1, 2, 8, true, &[1, 2, 3, 0, 9, 9, 9, 9, 6, 5, 4, 0])?;
        assert_eq!(f.pixels(), [3, 2, 1, 255, 4, 5, 6, 255]);
        assert!(Frame::capture::<4>(1, 2, usize::MAX, true, &[]).is_err());
        assert!(Frame::capture::<4>(1, 2, 4, true, &[0; 7]).is_err());
        let mut d = Decoder::default();
        let header = Header {
            sequence: 1,
            width: 130,
            height: 8,
            tiles: 2,
            full: true,
        };
        assert!(
            d.start(Header {
                width: 65535,
                ..header
            })
            .is_err()
        );
        assert!(
            d.start(Header {
                full: false,
                ..header
            })
            .is_err()
        );
        d.start(header)?;
        assert!(d.push(&[0, 1, 0, 0]).is_err());
        assert!(d.push(&[0, 0, 1, 255]).is_err());
        assert!(d.push(&[0, 0, 2, 0]).is_err());
        Ok(())
    }
}
