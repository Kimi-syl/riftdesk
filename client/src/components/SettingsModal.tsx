/**
 * Settings dialog: mouse-look sensitivity, overlay visibility, canvas
 * tap/click mapping, keyboard capture and the release-all panic button.
 */

import { useId, type ReactNode } from 'react';
import { Gauge, Hand, Keyboard, Layers, LifeBuoy, MousePointerClick, Smartphone, Siren, Sparkles, Volume2 } from 'lucide-react';
import { Modal } from './Modal';
import { useLayouts, usePrefs } from '../lib/hooks';
import {
  DEFAULT_SENSITIVITY,
  MAX_SENSITIVITY,
  MIN_SENSITIVITY,
} from '../lib/prefs';
import { MAX_OPACITY, MIN_OPACITY } from '../lib/layouts';

export interface SettingsModalProps {
  onClose: () => void;
  onReleaseAll: () => void;
  captureOn: boolean;
  onToggleCapture: (next: boolean) => void;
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

export function SettingsModal({ onClose, onReleaseAll, captureOn, onToggleCapture }: SettingsModalProps) {
  const { store, prefs } = usePrefs();
  const { store: layoutStore, layout } = useLayouts();
  const sensId = useId();
  const opacityId = useId();
  const volumeId = useId();
  const volumePct = Math.round(prefs.volume * 100);
  const sliderPct = ((prefs.sensitivity - MIN_SENSITIVITY) / (MAX_SENSITIVITY - MIN_SENSITIVITY)) * 100;
  const opacity = layout.opacity ?? 1;
  const opacityPct = Math.round(opacity * 100);
  const opacityFill = ((opacity - MIN_OPACITY) / (MAX_OPACITY - MIN_OPACITY)) * 100;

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
