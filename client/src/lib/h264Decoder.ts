/**
 * Low-latency H.264 Annex-B decoder using the WebCodecs VideoDecoder API.
 * Feature-detects hardware-accelerated decoding (Chrome/Edge/Android WebView,
 * Safari/iOS 16.4+ WKWebView, Firefox 130+) and reports unsupported cleanly so
 * Session can stay on or fall back to JPEG.
 */

export interface H264DecoderCallbacks {
  /** Called immediately when a VideoFrame is decoded; receiver MUST draw synchronously (frame is closed after return). */
  onFrame: (frame: VideoFrame, width: number, height: number, decodeMs: number) => void;
  /** Called when the decoder needs an IDR keyframe to recover or initialize. */
  onNeedKeyframe: () => void;
  /** Called when the decoder hits a fatal error (caller should fall back to JPEG). */
  onFatalError: (reason: string) => void;
}

export interface H264DecoderStats {
  hardware: boolean;
  codec: string;
  avgDecodeMs: number;
  decodedFrames: number;
  droppedFrames: number;
  keyframes: number;
}

/**
 * Extracts the first SPS NAL unit from an Annex-B buffer and builds the matching
 * RFC 6381 codec string (`avc1.PPCCLL`). Returns `null` if no SPS is present.
 */
export function extractAvcCodecFromAnnexB(data: Uint8Array): string | null {
  let i = 0;
  while (i < data.length - 3) {
    let scLen = 0;
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) scLen = 3;
      else if (i + 3 < data.length && data[i + 2] === 0 && data[i + 3] === 1) scLen = 4;
    }
    if (scLen === 0) {
      i++;
      continue;
    }
    const nalStart = i + scLen;
    if (nalStart + 4 <= data.length && (data[nalStart] & 0x1f) === 7) {
      const profile = data[nalStart + 1].toString(16).padStart(2, '0');
      const constraints = data[nalStart + 2].toString(16).padStart(2, '0');
      const level = data[nalStart + 3].toString(16).padStart(2, '0');
      return `avc1.${profile}${constraints}${level}`;
    }
    i = nalStart + 1;
  }
  return null;
}

const PROBE_CODECS = ['avc1.42E01F', 'avc1.42001F', 'avc1.4D001F', 'avc1.420028', 'avc1.4D002A'];

let cachedSupport: Promise<{ supported: boolean; hardware: boolean; codec: string }> | null = null;

/** Probe whether this browser/WebView can decode H.264 via WebCodecs VideoDecoder. */
export function probeH264Support(): Promise<{ supported: boolean; hardware: boolean; codec: string }> {
  if (cachedSupport) return cachedSupport;
  cachedSupport = (async () => {
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
      return { supported: false, hardware: false, codec: '' };
    }
    for (const accel of ['prefer-hardware', 'no-preference', 'prefer-software'] as const) {
      for (const codec of PROBE_CODECS) {
        try {
          const result = await VideoDecoder.isConfigSupported({
            codec,
            hardwareAcceleration: accel,
            optimizeForLatency: true,
          });
          if (result.supported) {
            return {
              supported: true,
              hardware: accel === 'prefer-hardware',
              codec,
            };
          }
        } catch {
          /* try next */
        }
      }
    }
    return { supported: false, hardware: false, codec: '' };
  })();
  return cachedSupport;
}

/** Clear cached capability probe (used by tests). */
export function resetH264SupportCache(): void {
  cachedSupport = null;
}

export class H264StreamDecoder {
  private decoder: VideoDecoder | null = null;
  private configuredCodec = '';
  private configuredWidth = 0;
  private configuredHeight = 0;
  private waitingForKeyframe = true;
  private pendingTimestamps = new Map<number, number>();
  private errorCount = 0;
  private closed = false;
  private stats: H264DecoderStats = {
    hardware: false,
    codec: 'avc1.42E01F',
    avgDecodeMs: 0,
    decodedFrames: 0,
    droppedFrames: 0,
    keyframes: 0,
  };

  constructor(private readonly callbacks: H264DecoderCallbacks, hardwareHint = false) {
    this.stats.hardware = hardwareHint;
  }

  get currentStats(): H264DecoderStats {
    return { ...this.stats };
  }

  reset(): void {
    this.waitingForKeyframe = true;
    this.pendingTimestamps.clear();
    if (this.decoder && this.decoder.state === 'configured') {
      try {
        this.decoder.flush().catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
    this.callbacks.onNeedKeyframe();
  }

  decode(
    annexB: Uint8Array,
    width: number,
    height: number,
    isKeyframe: boolean,
    isReset: boolean,
    timestampMs: number,
  ): void {
    if (this.closed) return;

    if (isKeyframe) this.stats.keyframes++;

    // Never feed a P-frame until we have seen an IDR keyframe for the current decoder configuration.
    if (this.waitingForKeyframe || isReset || !this.decoder || this.decoder.state !== 'configured') {
      if (!isKeyframe) {
        this.stats.droppedFrames++;
        this.callbacks.onNeedKeyframe();
        return;
      }
      const detectedCodec = extractAvcCodecFromAnnexB(annexB) ?? this.configuredCodec ?? 'avc1.42E01F';
      if (!this.configure(detectedCodec, width, height, isReset)) {
        return;
      }
      this.waitingForKeyframe = false;
    }

    const decoder = this.decoder;
    if (!decoder || decoder.state !== 'configured') return;

    // Backpressure: if decoder queue backs up past ~6 frames, wait for a fresh keyframe instead of lagging.
    if (decoder.decodeQueueSize > 6 && !isKeyframe) {
      this.stats.droppedFrames++;
      this.waitingForKeyframe = true;
      this.callbacks.onNeedKeyframe();
      return;
    }

    const tsUs = Math.round(timestampMs * 1000);
    this.pendingTimestamps.set(tsUs, performance.now());
    if (this.pendingTimestamps.size > 32) {
      const oldest = this.pendingTimestamps.keys().next().value;
      if (oldest !== undefined) this.pendingTimestamps.delete(oldest);
    }

    try {
      const chunk = new EncodedVideoChunk({
        type: isKeyframe ? 'key' : 'delta',
        timestamp: tsUs,
        data: annexB,
      });
      decoder.decode(chunk);
    } catch (err) {
      this.errorCount++;
      this.waitingForKeyframe = true;
      if (this.errorCount >= 4) {
        this.close();
        this.callbacks.onFatalError(err instanceof Error ? err.message : 'H.264 decode failed');
      } else {
        this.callbacks.onNeedKeyframe();
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingTimestamps.clear();
    const decoder = this.decoder;
    this.decoder = null;
    if (decoder) {
      try {
        if (decoder.state !== 'closed') decoder.close();
      } catch {
        /* ignore */
      }
    }
  }

  private configure(codec: string, width: number, height: number, force: boolean): boolean {
    const needsRecreate =
      force ||
      !this.decoder ||
      this.decoder.state === 'closed' ||
      this.configuredCodec !== codec ||
      this.configuredWidth !== width ||
      this.configuredHeight !== height;

    if (!needsRecreate && this.decoder?.state === 'configured') return true;

    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        /* ignore */
      }
      this.decoder = null;
    }

    try {
      const decoder = new VideoDecoder({
        output: (frame: VideoFrame) => {
          if (this.closed) {
            frame.close();
            return;
          }
          const startedAt = this.pendingTimestamps.get(frame.timestamp);
          if (startedAt !== undefined) this.pendingTimestamps.delete(frame.timestamp);
          const decodeMs = startedAt !== undefined ? Math.max(0, performance.now() - startedAt) : 0;
          this.stats.decodedFrames++;
          this.stats.avgDecodeMs =
            this.stats.decodedFrames === 1 ? decodeMs : this.stats.avgDecodeMs * 0.85 + decodeMs * 0.15;
          this.errorCount = 0;
          try {
            this.callbacks.onFrame(
              frame,
              frame.displayWidth || frame.codedWidth || width,
              frame.displayHeight || frame.codedHeight || height,
              decodeMs,
            );
          } finally {
            frame.close();
          }
        },
        error: (err: DOMException) => {
          if (this.closed) return;
          this.errorCount++;
          this.waitingForKeyframe = true;
          if (this.errorCount >= 4) {
            this.close();
            this.callbacks.onFatalError(err?.message || 'H.264 decoder error');
          } else {
            this.callbacks.onNeedKeyframe();
          }
        },
      });

      const cfg: VideoDecoderConfig = {
        codec,
        codedWidth: width > 0 ? width : undefined,
        codedHeight: height > 0 ? height : undefined,
        optimizeForLatency: true,
        hardwareAcceleration: 'prefer-hardware',
      };
      decoder.configure(cfg);
      this.decoder = decoder;
      this.configuredCodec = codec;
      this.configuredWidth = width;
      this.configuredHeight = height;
      this.stats.codec = codec;
      return true;
    } catch (err) {
      this.errorCount++;
      if (this.errorCount >= 2) {
        this.close();
        this.callbacks.onFatalError(err instanceof Error ? err.message : 'Could not configure H.264 decoder');
      }
      return false;
    }
  }
}
