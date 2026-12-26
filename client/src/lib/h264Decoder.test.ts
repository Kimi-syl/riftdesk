import { describe, expect, it } from 'vitest';
import { extractAvcCodecFromAnnexB } from './h264Decoder';
import {
  FRAME_KIND_H264,
  H264_FLAG_KEYFRAME,
  H264_FLAG_RESET,
  H264_HEADER_SIZE,
  parseAnyFrame,
  parseH264Frame,
  parseServerMessage,
  requestKeyframeMessage,
  streamConfigMessage,
} from './protocol';

function buildH264Binary(seq: number, width: number, height: number, flags: number, timestampMs: number, payload: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(H264_HEADER_SIZE + payload.length);
  const view = new DataView(buf);
  view.setUint8(0, FRAME_KIND_H264);
  view.setUint32(1, seq, false);
  view.setUint16(5, width, false);
  view.setUint16(7, height, false);
  view.setUint8(9, flags);
  view.setUint32(10, timestampMs, false);
  new Uint8Array(buf).set(payload, H264_HEADER_SIZE);
  return buf;
}

describe('H.264 frame protocol & Annex-B helpers', () => {
  it('parses an H.264 keyframe + reset header', () => {
    const nal = [0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f];
    const buf = buildH264Binary(42, 1920, 1080, H264_FLAG_KEYFRAME | H264_FLAG_RESET, 123456, nal);
    const frame = parseH264Frame(buf);
    expect(frame.kind).toBe(FRAME_KIND_H264);
    expect(frame.seq).toBe(42);
    expect(frame.width).toBe(1920);
    expect(frame.height).toBe(1080);
    expect(frame.isKeyframe).toBe(true);
    expect(frame.isReset).toBe(true);
    expect(frame.timestampMs).toBe(123456);
    expect(Array.from(frame.data)).toEqual(nal);

    const any = parseAnyFrame(buf);
    expect(any.isH264).toBe(true);
  });

  it('extracts avc1 codec string from Annex-B SPS (3-byte and 4-byte start codes)', () => {
    const sps4 = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);
    expect(extractAvcCodecFromAnnexB(sps4)).toBe('avc1.42e01f');

    const sps3 = new Uint8Array([0x00, 0x00, 0x01, 0x67, 0x4d, 0x00, 0x2a]);
    expect(extractAvcCodecFromAnnexB(sps3)).toBe('avc1.4d002a');

    expect(extractAvcCodecFromAnnexB(new Uint8Array([0x00, 0x00, 0x01, 0x65, 0x88]))).toBeNull();
  });

  it('builds streamConfig/requestKeyframe and parses streamCodec + welcome.stream.codecs', () => {
    expect(streamConfigMessage({ codec: 'h264', preset: 'gaming', fps: 60, bitrateKbps: 10000 })).toEqual({
      type: 'streamConfig',
      codec: 'h264',
      preset: 'gaming',
      fps: 60,
      bitrateKbps: 10000,
    });
    expect(requestKeyframeMessage()).toEqual({ type: 'requestKeyframe' });

    const msg = parseServerMessage(
      JSON.stringify({
        type: 'streamCodec',
        codec: 'h264',
        encoder: 'AMD H.264 (HW)',
        width: 1920,
        height: 1080,
        fps: 60,
        bitrateKbps: 10000,
        quality: 60,
        hardware: true,
      }),
    );
    expect(msg).toEqual({
      type: 'streamCodec',
      codec: 'h264',
      encoder: 'AMD H.264 (HW)',
      width: 1920,
      height: 1080,
      fps: 60,
      bitrateKbps: 10000,
      quality: 60,
      hardware: true,
    });

    const welcome = parseServerMessage(
      JSON.stringify({
        type: 'welcome',
        stream: { fps: 60, quality: 60, codecs: ['h264', 'jpeg'], activeCodec: 'jpeg', encoder: 'DXGI · JPEG' },
      }),
    );
    expect(welcome).toMatchObject({
      type: 'welcome',
      stream: { fps: 60, quality: 60, codecs: ['h264', 'jpeg'], activeCodec: 'jpeg', encoder: 'DXGI · JPEG' },
    });
  });
});
