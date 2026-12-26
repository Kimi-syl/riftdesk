/**
 * Settings dialog: mouse-look sensitivity, overlay visibility, canvas
 * tap/click mapping, keyboard capture and the release-all panic button.
 */

import { useId, useMemo, useState, type ReactNode } from 'react';
import {
  Clipboard,
  ClipboardPaste,
  Gauge,
  Hand,
  Keyboard,
  Layers,
  LifeBuoy,
  MonitorPlay,
  MousePointerClick,
  Send,
  Smartphone,
  Siren,
  Sparkles,
  Volume2,
} from 'lucide-react';
import { Modal } from './Modal';
import { useLayouts, usePrefs } from '../lib/hooks';
import {
  DEFAULT_SENSITIVITY,
  MAX_BITRATE_MBPS,
  MAX_JPEG_QUALITY,
  MAX_SENSITIVITY,
  MIN_BITRATE_MBPS,
  MIN_JPEG_QUALITY,
  MIN_SENSITIVITY,
} from '../lib/prefs';
import { MAX_OPACITY, MIN_OPACITY } from '../lib/layouts';
import { MAX_CLIPBOARD_CHARS, type StreamCodecMessage } from '../lib/protocol';
import { canReadDeviceClipboard, readDeviceClipboardText } from '../lib/clipboard';

export interface SettingsModalProps {
  onClose: () => void;
  onReleaseAll: () => void;
  captureOn: boolean;
  onToggleCapture: (next: boolean) => void;
  /** Host allows on-demand clipboard text exchange. */
  clipboardEnabled: boolean;
  /** Ask the host for its current clipboard text. */
  onGetPcClipboard: () => void;
  /** Send text to the host clipboard. */
  onSendClipboard: (text: string) => void;
  /** Codecs advertised by the host (e.g. ['h264', 'jpeg']). */
  hostCodecs?: string[];
  /** Whether this browser/WebView supports WebCodecs H.264 decoding. */
  h264Supported?: boolean;
  /** Active encoder/resolution reported by the host. */
  activeCodecInfo?: StreamCodecMessage | null;
  liveBitrateMbps?: number;
  liveDecodeMs?: number;
}

function ToggleRow({
  icon,
  title,
  description,
  checked,
  onChange,
  testId,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  testId?: string;
}) {
  const id = useId();
  return (
    <div className="set-row">
      <span className="set-row-icon" aria-hidden="true">
        {icon}
      </span>
      <label className="set-row-text" htmlFor={id}>
        <span className="set-row-title">{title}</span>
        <span className="set-row-desc">{description}</span>
      </label>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        className={`switch ${checked ? 'is-on' : ''}`}
        onClick={() => onChange(!checked)}
        data-testid={testId}
      >
        <span className="switch-knob" aria-hidden="true" />
      </button>
    </div>
  );
}

export function SettingsModal({
  onClose,
  onReleaseAll,
  captureOn,
  onToggleCapture,
  clipboardEnabled,
  onGetPcClipboard,
  onSendClipboard,
  hostCodecs = ['jpeg'],
  h264Supported = false,
  activeCodecInfo = null,
  liveBitrateMbps = 0,
  liveDecodeMs = 0,
}: SettingsModalProps) {
  const { store, prefs } = usePrefs();
  const { store: layoutStore, layout } = useLayouts();
  const sensId = useId();
  const opacityId = useId();
  const volumeId = useId();
  const bitrateId = useId();
  const qualityId = useId();
  const volumePct = Math.round(prefs.volume * 100);
  const bitrateFill = ((prefs.bitrateMbps - MIN_BITRATE_MBPS) / (MAX_BITRATE_MBPS - MIN_BITRATE_MBPS)) * 100;
  const qualityFill = ((prefs.jpegQuality - MIN_JPEG_QUALITY) / (MAX_JPEG_QUALITY - MIN_JPEG_QUALITY)) * 100;
  const h264Ready = hostCodecs.includes('h264') && h264Supported;
  const showH264Slider = h264Ready && (prefs.videoCodec === 'auto' || prefs.videoCodec === 'h264');
  const canReadClipboard = useMemo(() => canReadDeviceClipboard(), []);
  const [clipText, setClipText] = useState('');
  const [clipNote, setClipNote] = useState<string | null>(null);
  const sliderPct = ((prefs.sensitivity - MIN_SENSITIVITY) / (MAX_SENSITIVITY - MIN_SENSITIVITY)) * 100;
  const opacity = layout.opacity ?? 1;
  const opacityPct = Math.round(opacity * 100);
  const opacityFill = ((opacity - MIN_OPACITY) / (MAX_OPACITY - MIN_OPACITY)) * 100;

  const handleReadDeviceClipboard = async () => {
    const text = await readDeviceClipboardText();
    if (text === null) {
      setClipNote('Clipboard access was blocked. Type or paste into the box instead.');
      return;
    }
    setClipText(text.slice(0, MAX_CLIPBOARD_CHARS));
    setClipNote(text.length > MAX_CLIPBOARD_CHARS ? 'Loaded (trimmed to 8,192 characters).' : 'Loaded from this device\u2019s clipboard.');
  };

  const handleSendClipboard = () => {
    const text = clipText.slice(0, MAX_CLIPBOARD_CHARS);
    if (!text) {
      setClipNote('Type or paste some text first.');
      return;
    }
    onSendClipboard(text);
    setClipNote('Sending to the PC clipboard\u2026');
  };

  return (
    <Modal
      title="Settings"
      subtitle="Tune how RiftDesk feels on this device. Changes save automatically."
      icon={<Sparkles size={18} />}
      onClose={onClose}
      size="md"
      className="settings-modal"
    >
      <div className="set-body" data-testid="settings-modal">
        {/* ------------------------- video & performance ---------------------- */}
        <section className="set-section">
          <div className="set-section-head">
            <h3 className="set-section-title">
              <MonitorPlay size={15} /> Video &amp; performance
            </h3>
            {activeCodecInfo && (
              <span className="set-value" data-testid="active-encoder-info">
                {activeCodecInfo.codec === 'h264' ? 'H.264' : 'JPEG'}
                {activeCodecInfo.hardware ? ' · HW' : ''}
                {activeCodecInfo.width > 0 ? ` · ${activeCodecInfo.width}×${activeCodecInfo.height}` : ''}
              </span>
            )}
          </div>
          <p className="set-hint">
            Changes apply live without reconnecting. Use <strong>Gaming</strong> for 60 fps low-latency motion, or{' '}
            <strong>Text &amp; Daily</strong> for crisp native-resolution reading.
            {!hostCodecs.includes('h264')
              ? ' This host does not currently expose H.264, so JPEG is used.'
              : !h264Supported
                ? ' This browser/WebView does not support WebCodecs H.264, so JPEG is used.'
                : ''}
            {liveBitrateMbps > 0 || liveDecodeMs > 0
              ? ` Live: ${liveBitrateMbps.toFixed(1)} Mbps${liveDecodeMs > 0 ? ` · decode ${liveDecodeMs.toFixed(1)} ms` : ''}.`
              : ''}
          </p>

          <div className="set-section-head" style={{ marginTop: 10 }}>
            <span className="set-row-title">Preset</span>
          </div>
          <div className="segmented" role="group" aria-label="Stream preset">
            <button
              type="button"
              className={`segmented-btn ${prefs.streamPreset === 'gaming' ? 'is-active' : ''}`}
              aria-pressed={prefs.streamPreset === 'gaming'}
              onClick={() => store.setStreamPreset('gaming')}
              data-testid="preset-gaming"
            >
              Gaming
            </button>
            <button
              type="button"
              className={`segmented-btn ${prefs.streamPreset === 'balanced' ? 'is-active' : ''}`}
              aria-pressed={prefs.streamPreset === 'balanced'}
              onClick={() => store.setStreamPreset('balanced')}
              data-testid="preset-balanced"
            >
              Balanced
            </button>
            <button
              type="button"
              className={`segmented-btn ${prefs.streamPreset === 'text' ? 'is-active' : ''}`}
              aria-pressed={prefs.streamPreset === 'text'}
              onClick={() => store.setStreamPreset('text')}
              data-testid="preset-text"
            >
              Text &amp; Daily
            </button>
          </div>

          <div className="set-section-head" style={{ marginTop: 12 }}>
            <span className="set-row-title">Codec</span>
          </div>
          <div className="segmented" role="group" aria-label="Video codec">
            <button
              type="button"
              className={`segmented-btn ${prefs.videoCodec === 'auto' ? 'is-active' : ''}`}
              aria-pressed={prefs.videoCodec === 'auto'}
              onClick={() => store.setVideoCodec('auto')}
              data-testid="codec-auto"
            >
              Auto
            </button>
            <button
              type="button"
              className={`segmented-btn ${prefs.videoCodec === 'h264' ? 'is-active' : ''}`}
              aria-pressed={prefs.videoCodec === 'h264'}
              onClick={() => store.setVideoCodec('h264')}
              disabled={!h264Ready}
              data-testid="codec-h264"
            >
              H.264
            </button>
            <button
              type="button"
              className={`segmented-btn ${prefs.videoCodec === 'jpeg' ? 'is-active' : ''}`}
              aria-pressed={prefs.videoCodec === 'jpeg'}
              onClick={() => store.setVideoCodec('jpeg')}
              data-testid="codec-jpeg"
            >
              JPEG
            </button>
          </div>

          <div className="set-section-head" style={{ marginTop: 12 }}>
            <span className="set-row-title">Max resolution</span>
          </div>
          <div className="segmented" role="group" aria-label="Max resolution">
            <button
              type="button"
              className={`segmented-btn ${prefs.maxResolution === 'native' ? 'is-active' : ''}`}
              aria-pressed={prefs.maxResolution === 'native'}
              onClick={() => store.setMaxResolution('native')}
              data-testid="res-native"
            >
              Native
            </button>
            <button
              type="button"
              className={`segmented-btn ${prefs.maxResolution === '1080p' ? 'is-active' : ''}`}
              aria-pressed={prefs.maxResolution === '1080p'}
              onClick={() => store.setMaxResolution('1080p')}
              data-testid="res-1080p"
            >
              1080p
            </button>
            <button
              type="button"
              className={`segmented-btn ${prefs.maxResolution === '720p' ? 'is-active' : ''}`}
              aria-pressed={prefs.maxResolution === '720p'}
              onClick={() => store.setMaxResolution('720p')}
              data-testid="res-720p"
            >
              720p
            </button>
          </div>

          <div className="set-section-head" style={{ marginTop: 12 }}>
            <span className="set-row-title">Target FPS</span>
          </div>
          <div className="segmented" role="group" aria-label="Target FPS">
            <button
              type="button"
              className={`segmented-btn ${prefs.targetFps === 30 ? 'is-active' : ''}`}
              aria-pressed={prefs.targetFps === 30}
              onClick={() => store.setTargetFps(30)}
              data-testid="fps-30"
            >
              30 fps
            </button>
            <button
              type="button"
              className={`segmented-btn ${prefs.targetFps === 60 ? 'is-active' : ''}`}
              aria-pressed={prefs.targetFps === 60}
              onClick={() => store.setTargetFps(60)}
              data-testid="fps-60"
            >
              60 fps
            </button>
          </div>

          {showH264Slider ? (
            <>
              <div className="set-section-head" style={{ marginTop: 14 }}>
                <label className="set-section-title" htmlFor={bitrateId}>
                  H.264 bitrate
                </label>
                <output className="set-value" htmlFor={bitrateId} data-testid="bitrate-value">
                  {prefs.bitrateMbps} Mbps
                </output>
              </div>
              <input
                id={bitrateId}
                type="range"
                className="range"
                min={MIN_BITRATE_MBPS}
                max={MAX_BITRATE_MBPS}
                step={1}
                value={prefs.bitrateMbps}
                style={{ ['--fill' as string]: `${bitrateFill}%` }}
                onChange={(ev) => store.setBitrateMbps(Number(ev.target.value))}
                aria-label="H.264 bitrate in Mbps"
                data-testid="bitrate-slider"
              />
              <div className="set-scale" aria-hidden="true">
                <span>{MIN_BITRATE_MBPS} Mbps (mobile/Tailscale)</span>
                <span>{MAX_BITRATE_MBPS} Mbps (LAN)</span>
              </div>
            </>
          ) : (
            <>
              <div className="set-section-head" style={{ marginTop: 14 }}>
                <label className="set-section-title" htmlFor={qualityId}>
                  JPEG quality
                </label>
                <output className="set-value" htmlFor={qualityId} data-testid="jpeg-quality-value">
                  {prefs.jpegQuality}
                </output>
              </div>
              <input
                id={qualityId}
                type="range"
                className="range"
                min={MIN_JPEG_QUALITY}
                max={MAX_JPEG_QUALITY}
                step={5}
                value={prefs.jpegQuality}
                style={{ ['--fill' as string]: `${qualityFill}%` }}
                onChange={(ev) => store.setJpegQuality(Number(ev.target.value))}
                aria-label="JPEG quality"
                data-testid="jpeg-quality-slider"
              />
              <div className="set-scale" aria-hidden="true">
                <span>faster</span>
                <span>sharper</span>
              </div>
            </>
          )}
        </section>

        {/* ---------------------------- sensitivity --------------------------- */}
        <section className="set-section">
          <div className="set-section-head">
            <h3 className="set-section-title">
              <Gauge size={15} /> Mouse-look sensitivity
            </h3>
            <output className="set-value" htmlFor={sensId} data-testid="sensitivity-value">
              {prefs.sensitivity.toFixed(2)}×
            </output>
          </div>
          <p className="set-hint">
            Scales relative mouse movement in pointer-lock look mode and the on-screen look pads. 1.00× sends raw counts.
          </p>
          <input
            id={sensId}
            type="range"
            className="range"
            min={MIN_SENSITIVITY}
            max={MAX_SENSITIVITY}
            step={0.05}
            value={prefs.sensitivity}
            style={{ ['--fill' as string]: `${sliderPct}%` }}
            onChange={(ev) => store.setSensitivity(Number(ev.target.value))}
            aria-label="Mouse-look sensitivity"
            data-testid="sensitivity-slider"
          />
          <div className="set-scale" aria-hidden="true">
            <span>{MIN_SENSITIVITY.toFixed(1)}× slow</span>
            <span>1.0×</span>
            <span>fast {MAX_SENSITIVITY.toFixed(1)}×</span>
          </div>
          <div className="set-presets">
            {[0.5, 0.75, 1, 1.5, 2, 3].map((value) => (
              <button
                key={value}
                type="button"
                className={`chip-btn ${Math.abs(prefs.sensitivity - value) < 0.001 ? 'is-active' : ''}`}
                onClick={() => store.setSensitivity(value)}
              >
                {value}×
              </button>
            ))}
            <button
              type="button"
              className="chip-btn chip-btn-ghost"
              onClick={() => store.setSensitivity(DEFAULT_SENSITIVITY)}
            >
              Reset
            </button>
          </div>
        </section>

        {/* ------------------------------ opacity ----------------------------- */}
        <section className="set-section">
          <div className="set-section-head">
            <h3 className="set-section-title">
              <Layers size={15} /> On-screen controls opacity
            </h3>
            <output className="set-value" htmlFor={opacityId} data-testid="opacity-value">
              {opacityPct}%
            </output>
          </div>
          <p className="set-hint">
            Fades the key buttons, mouse buttons and look pads of the “{layout.name}” layout so they stay out of the
            way of your game. The layout editor has the same control.
          </p>
          <input
            id={opacityId}
            type="range"
            className="range"
            min={MIN_OPACITY}
            max={MAX_OPACITY}
            step={0.05}
            value={opacity}
            style={{ ['--fill' as string]: `${opacityFill}%` }}
            onChange={(ev) => layoutStore.setOpacity(layout.id, Number(ev.target.value))}
            aria-label="On-screen controls opacity"
            data-testid="settings-opacity"
          />
          <div className="set-scale" aria-hidden="true">
            <span>subtle</span>
            <span>solid</span>
          </div>
        </section>

        {/* ------------------------------ toggles ----------------------------- */}
        <section className="set-section">
          <div className="set-section-head">
            <h3 className="set-section-title">
              <Hand size={15} /> Input
            </h3>
          </div>
          <div className="set-rows">
            <ToggleRow
              icon={<Keyboard size={17} />}
              title="Keyboard capture"
              description="Send physical key presses to the host. Turn off while typing here."
              checked={captureOn}
              onChange={onToggleCapture}
              testId="settings-capture-toggle"
            />
            <ToggleRow
              icon={<Sparkles size={17} />}
              title="Show on-screen controls"
              description="Key buttons, mouse buttons and look pads from the active layout."
              checked={prefs.overlayEnabled}
              onChange={(next) => store.setOverlayEnabled(next)}
              testId="settings-overlay-toggle"
            />
            <ToggleRow
              icon={<MousePointerClick size={17} />}
              title="Stream tap / click"
              description="Map taps and clicks on the video to the host cursor. Turn off to use only the pads."
              checked={prefs.canvasTapClick}
              onChange={(next) => store.setCanvasTapClick(next)}
              testId="settings-tap-toggle"
            />
          </div>

          <div className="set-section-head" style={{ marginTop: 14 }}>
            <h4 className="set-section-title">
              <Hand size={15} /> Screen touch mode
            </h4>
          </div>
          <p className="set-hint">
            <strong>Direct touch</strong>: tap or drag exactly where you touch on the remote screen.{' '}
            <strong>Touchpad</strong>: drag to move the PC cursor like a laptop trackpad, tap to click, touch and hold
            to drag, two fingers to scroll. The toolbar button also switches quickly on touch devices.
          </p>
          <div className="segmented" role="group" aria-label="Screen touch mode">
            <button
              type="button"
              className={`segmented-btn ${prefs.touchMode === 'direct' ? 'is-active' : ''}`}
              aria-pressed={prefs.touchMode === 'direct'}
              onClick={() => store.setTouchMode('direct')}
              data-testid="touch-mode-direct"
            >
              Direct touch
            </button>
            <button
              type="button"
              className={`segmented-btn ${prefs.touchMode === 'touchpad' ? 'is-active' : ''}`}
              aria-pressed={prefs.touchMode === 'touchpad'}
              onClick={() => store.setTouchMode('touchpad')}
              data-testid="touch-mode-touchpad"
            >
              Touchpad
            </button>
          </div>
        </section>

        {/* ------------------------------- sound ------------------------------ */}
        <section className="set-section">
          <div className="set-section-head">
            <h3 className="set-section-title">
              <Volume2 size={15} /> Sound &amp; display
            </h3>
          </div>
          <div className="set-rows">
            <ToggleRow
              icon={<Volume2 size={17} />}
              title="Stream PC sound"
              description="Hear the host's system audio on this device. The first tap unlocks browser autoplay."
              checked={prefs.soundOn}
              onChange={(next) => store.setSoundOn(next)}
              testId="settings-sound-toggle"
            />
            <ToggleRow
              icon={<Smartphone size={17} />}
              title="Keep screen awake"
              description="Hold a screen wake lock while connected so the phone does not sleep mid-game."
              checked={prefs.keepAwake}
              onChange={(next) => store.setKeepAwake(next)}
              testId="settings-awake-toggle"
            />
          </div>
          <div className="set-section-head" style={{ marginTop: 14 }}>
            <label className="set-section-title" htmlFor={volumeId}>
              <Volume2 size={14} /> PC sound volume
            </label>
            <output className="set-value" htmlFor={volumeId} data-testid="volume-value">
              {volumePct}%
            </output>
          </div>
          <input
            id={volumeId}
            type="range"
            className="range"
            min={0}
            max={1}
            step={0.05}
            value={prefs.volume}
            style={{ ['--fill' as string]: `${volumePct}%` }}
            onChange={(ev) => store.setVolume(Number(ev.target.value))}
            aria-label="PC sound volume"
            data-testid="volume-slider"
          />
          <div className="set-scale" aria-hidden="true">
            <span>muted</span>
            <span>100%</span>
          </div>
        </section>

        {/* ----------------------------- clipboard ---------------------------- */}
        <section className="set-section">
          <div className="set-section-head">
            <h3 className="set-section-title">
              <Clipboard size={15} /> Clipboard
            </h3>
          </div>
          {clipboardEnabled ? (
            <>
              <p className="set-hint">
                Send text between this device and the PC on demand - nothing is synced automatically. Up to 8,192
                characters.
              </p>
              <div className="clipboard-row">
                <button type="button" className="btn btn-secondary" onClick={onGetPcClipboard} data-testid="clipboard-get">
                  <ClipboardPaste size={15} />
                  Copy PC clipboard
                </button>
                {canReadClipboard && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void handleReadDeviceClipboard()}
                    data-testid="clipboard-read-device"
                  >
                    <Clipboard size={15} />
                    Use this device&apos;s clipboard
                  </button>
                )}
              </div>
              <textarea
                className="clipboard-input"
                value={clipText}
                maxLength={MAX_CLIPBOARD_CHARS}
                rows={3}
                placeholder="Type or paste text to send to the PC clipboard…"
                onChange={(ev) => {
                  setClipText(ev.target.value);
                  setClipNote(null);
                }}
                aria-label="Text to send to the PC clipboard"
                data-testid="clipboard-input"
              />
              <div className="clipboard-row clipboard-row-end">
                {clipNote && <span className="clipboard-note">{clipNote}</span>}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleSendClipboard}
                  disabled={!clipText}
                  data-testid="clipboard-send"
                >
                  <Send size={15} />
                  Send to PC
                </button>
              </div>
            </>
          ) : (
            <p className="set-hint">
              Clipboard exchange is turned off on the host. Start the host without <code>--no-clipboard</code> to
              enable it.
            </p>
          )}
        </section>

        {/* ------------------------------ safety ------------------------------ */}
        <section className="set-section set-section-panic">
          <div className="set-section-head">
            <h3 className="set-section-title">
              <LifeBuoy size={15} /> Safety
            </h3>
          </div>
          <p className="set-hint">
            If a key or button ever sticks on the host, release everything at once. RiftDesk also releases all inputs
            automatically when this tab loses focus, is hidden, or the connection drops.
          </p>
          <button type="button" className="btn btn-danger btn-block" onClick={onReleaseAll} data-testid="release-all">
            <Siren size={16} />
            Release all inputs
          </button>
        </section>

        <p className="set-footnote">
          Sensitivity and overlay settings are stored only on this device.
        </p>
      </div>
    </Modal>
  );
}
