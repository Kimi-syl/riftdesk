import { useCallback, useEffect, useRef, useState } from 'react';
import { HostAudioSession, type AudioState } from './audio';

export interface UseHostAudioOptions {
  base: string;
  token: string;
  /** Main session is connected and welcomed. */
  connected: boolean;
  /** Host reports system-audio sharing enabled (welcome / `audio` state messages). */
  hostAudioEnabled: boolean;
  /** User preference: play PC sound on this device. */
  soundOn: boolean;
  /** Playback volume, 0..1. */
  volume: number;
  onError?: (message: string) => void;
}

export interface HostAudioBinding {
  state: AudioState;
  /** Call from a user gesture to satisfy browser autoplay rules. */
  unlock: () => void;
}

/** React binding around one {@link HostAudioSession} for the active session. */
export function useHostAudio(opts: UseHostAudioOptions): HostAudioBinding {
  const { base, token, connected, hostAudioEnabled, soundOn, volume } = opts;
  const active = connected && hostAudioEnabled && soundOn;
  const [state, setState] = useState<AudioState>('off');
  const sessionRef = useRef<HostAudioSession | null>(null);
  const onErrorRef = useRef(opts.onError);
  onErrorRef.current = opts.onError;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;

  useEffect(() => {
    if (!active) {
      setState('off');
      return;
    }
    let disposed = false;
    const session = new HostAudioSession({
      base,
      token,
      volume: volumeRef.current,
      onState: (next) => {
        if (!disposed) setState(next);
      },
      onError: (message) => {
        if (!disposed) onErrorRef.current?.(message);
      },
    });
    sessionRef.current = session;
    setState('off');
    session.start();
    return () => {
      disposed = true;
      if (sessionRef.current === session) sessionRef.current = null;
      session.stop();
    };
    // Recreate only when the stream target changes; volume is applied live by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, base, token]);

  useEffect(() => {
    sessionRef.current?.setVolume(volume);
  }, [volume]);

  const unlock = useCallback(() => {
    void sessionRef.current?.unlock();
  }, []);

  return { state, unlock };
}
