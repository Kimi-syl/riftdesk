import type { CSSProperties } from 'react';

/** RiftDesk brand mark: a lightning "rift" in the lime→cyan gradient on glass. */
export function Logo({ size = 36, style }: { size?: number; style?: CSSProperties }) {
  return (
    <svg
      className="logo"
      width={size}
      height={size}
      viewBox="0 0 48 48"
      role="img"
      aria-label="RiftDesk"
      style={style}
    >
      <defs>
        <linearGradient id="rd-logo-grad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#c8ff4d" />
          <stop offset="0.55" stopColor="#8ef59a" />
          <stop offset="1" stopColor="#5ce1e6" />
        </linearGradient>
        <linearGradient id="rd-logo-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#16223a" />
          <stop offset="1" stopColor="#0a111f" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="44" height="44" rx="14" fill="url(#rd-logo-bg)" />
      <rect x="2.75" y="2.75" width="42.5" height="42.5" rx="13.25" fill="none" stroke="rgba(200,255,77,0.45)" strokeWidth="1.5" />
      <path
        d="M27.6 8.5 13.2 27.4c-.5.7 0 1.6.8 1.6h7.9c.5 0 1 .4 1.1.9l1.3 9.6c.1.9 1.3 1.1 1.8.4l14.4-18.9c.5-.7 0-1.6-.8-1.6h-7.9c-.5 0-1-.4-1.1-.9l-1.3-9.6c-.1-.9-1.2-1.1-1.8-.4Z"
        fill="url(#rd-logo-grad)"
      />
    </svg>
  );
}

export function Wordmark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="wordmark" aria-label="RiftDesk">
      <span className="wordmark-rift">Rift</span>
      <span className="wordmark-desk">Desk</span>
      {!compact && <span className="wordmark-tag">REMOTE PLAY</span>}
    </span>
  );
}
