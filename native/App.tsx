/**
 * RiftDesk Native Shell — NSH + GPUI spike.
 *
 * One TSX app that pairs with a RiftDesk host over HTTP, streams JPEG frames over
 * the native WebSocket module (`client.ts`), draws them with the native Image
 * view, and sends keyboard + relative-mouse input back to the host.
 *
 * Run:  nsh run App.tsx --target gpui    (GPUI dev host)
 *       nsh run App.tsx --target windows (Win32 / Direct2D build)
 */
import { cleanup, effect, Image, lifecycle, mount, signal, Text, View } from "nsh";
import type { JSX, KeyEvent, MouseEvent, PressEvent, ViewRef, WheelEvent } from "nsh";
import { Input } from "nsh/base";
import { RiftClient } from "./client";
import type { ClosedInfo } from "./client";
import {
  DEFAULT_HOST,
  apiUrl,
  describePairFailure,
  hostBaseLooksValid,
  keyCodeFromEvent,
  normalizeHostBase,
  normalizePointer,
  wheelDelta,
} from "./protocol";
import type { KeyAction, MouseButtonName, ParsedFrame, WelcomeMessage } from "./protocol";

/* ------------------------------------------------------------------ theme */

const C = {
  bg: "#0a0d12",
  panel: "#10151d",
  panelBorder: "#1f2935",
  field: "#0c1118",
  fieldBorder: "#27323f",
  text: "#e8eef6",
  muted: "#93a3b6",
  faint: "#64758a",
  accent: "#38bdf8",
  accentDim: "#1c3446",
  ok: "#34d399",
  warn: "#fbbf24",
  danger: "#f87171",
  dangerBg: "#241316",
  dangerBorder: "#5b2a31",
  bar: "#0d1219",
};

const labelStyle = { color: C.faint, fontSize: 10, fontWeight: 700, letterSpacing: 0.8 };
const inputStyle = {
  height: 40,
  paddingHorizontal: 12,
  paddingVertical: 0,
  borderRadius: 8,
  backgroundColor: C.field,
  borderWidth: 1,
  borderColor: C.fieldBorder,
  color: C.text,
  fontSize: 14,
};

/* -------------------------------------------------------------- types */

type Phase = "idle" | "pairing" | "connecting" | "live";

interface SessionInfo {
  hostName: string;
  version: string;
  width: number;
  height: number;
  fps: number;
  quality: number;
}

interface Stats {
  frames: number;
  fps: number;
  kbps: number;
  rttMs: number;
  sinceFrameMs: number;
  drawAvgMs: number;
  drawErrors: number;
}

const EMPTY_STATS: Stats = { frames: 0, fps: 0, kbps: 0, rttMs: -1, sinceFrameMs: -1, drawAvgMs: -1, drawErrors: 0 };

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* ---------------------------------------------------------- small views */

function ActionButton(props: {
  label: string;
  testID: string;
  onPress: () => void;
  tone?: "primary" | "ghost" | "danger" | "active";
  disabled?: boolean;
}) {
  const tone = props.tone ?? "ghost";
  const background = tone === "primary" ? C.accent : tone === "active" ? C.accentDim : tone === "danger" ? C.dangerBg : "#141b24";
  const color = tone === "primary" ? "#04121a" : tone === "active" ? "#7dd3fc" : tone === "danger" ? "#fca5a5" : "#cbd5e1";
  const border = tone === "primary" ? C.accent : tone === "active" ? C.accent : tone === "danger" ? C.dangerBorder : "#26313e";
  return (
    <View
      testID={props.testID}
      role="button"
      disabled={props.disabled}
      onPress={props.onPress}
      style={{
        paddingHorizontal: 13,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: background,
        borderWidth: 1,
        borderColor: border,
        opacity: props.disabled ? 0.45 : 1,
        cursor: "pointer",
      }}
    >
      <Text style={{ color, fontSize: 12, fontWeight: 700 }}>{props.label}</Text>
    </View>
  );
}

/* ---------------------------------------------------------------- app */

function App() {
  /* ---- connect screen state */
  const phase = signal<Phase>("idle");
  const hostBase = signal(DEFAULT_HOST);
  const pin = signal("");
  const deviceName = signal("RiftDesk Native");
  const notice = signal("");
  const logs = signal<string[]>([]);

  /* ---- session state */
  const session = signal<SessionInfo | null>(null);
  const frameSrc = signal<string | null>(null);
  const inputEnabled = signal(true);
  const capture = signal(true);
  const look = signal(false);
  const focused = signal(false);
  const stats = signal<Stats>(EMPTY_STATS);

  /* ---- non-reactive session bookkeeping */
  let client: RiftClient | null = null;
  let stageRef: ViewRef | null = null;
  let stageW = 0;
  let stageH = 0;
  let lastPointer: { x: number; y: number } | null = null;
  let urlPool: string[] = [];
  let frameCount = 0;
  let frameBytes = 0;
  let sampleFrames = 0;
  let sampleBytes = 0;
  let sampleAt = Date.now();
  let decodeAt = -1;
  let decodeSum = 0;
  let decodeCount = 0;
  let drawErrors = 0;
  let rttMs = -1;
  let firstFrameLogged = false;
  let firstDrawLogged = false;
  let userClosing = false;
  let statsTimer: ReturnType<typeof setInterval> | null = null;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;
  const heldKeys = new Set<string>();
  const heldButtons = new Set<MouseButtonName>();

  /* ------------------------------------------------------------ helpers */

  function log(line: string): void {
    const d = new Date();
    const p = (n: number) => (n < 10 ? `0${n}` : `${n}`);
    const entry = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${line}`;
    logs.update((prev) => [...prev.slice(-5), entry]);
    console.log(`[riftdesk] ${line}`);
  }

  function videoRect(): { x: number; y: number; w: number; h: number } | null {
    const s = session();
    if (!s || s.width <= 0 || s.height <= 0 || stageW <= 0 || stageH <= 0) return null;
    const scale = Math.min(stageW / s.width, stageH / s.height);
    const w = s.width * scale;
    const h = s.height * scale;
    return { x: (stageW - w) / 2, y: (stageH - h) / 2, w, h };
  }

  function focusStage(): void {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    // Let the live layout mount the stage before asking for focus.
    focusTimer = setTimeout(() => {
      focusTimer = null;
      stageRef?.focus();
    }, 80);
  }

  function releaseFrameUrls(): void {
    frameSrc.set(null);
    for (const url of urlPool) URL.revokeObjectURL(url);
    urlPool = [];
  }

  function resetCounters(): void {
    frameCount = 0;
    frameBytes = 0;
    sampleFrames = 0;
    sampleBytes = 0;
    sampleAt = Date.now();
    decodeAt = -1;
    decodeSum = 0;
    decodeCount = 0;
    drawErrors = 0;
    rttMs = -1;
    firstFrameLogged = false;
    firstDrawLogged = false;
    stats.set(EMPTY_STATS);
  }

  function tickStats(): void {
    const now = Date.now();
    const elapsed = Math.max(1, now - sampleAt);
    const fps = Math.round((sampleFrames * 1000) / elapsed);
    const kbps = Math.round((sampleBytes * 8) / elapsed);
    sampleAt = now;
    sampleFrames = 0;
    sampleBytes = 0;
    stats.set({
      frames: frameCount,
      fps,
      kbps,
      rttMs,
      sinceFrameMs: decodeAt >= 0 ? now - decodeAt : -1,
      drawAvgMs: decodeCount > 0 ? Math.round((decodeSum / decodeCount) * 10) / 10 : -1,
      drawErrors,
    });
  }

  function stopStatsTimer(): void {
    if (statsTimer !== null) {
      clearInterval(statsTimer);
      statsTimer = null;
    }
  }

  /* ------------------------------------------------------- session flow */

  function handleClosed(info: ClosedInfo): void {
    stopStatsTimer();
    client = null;
    heldKeys.clear();
    heldButtons.clear();
    lastPointer = null;
    resetCounters();
    releaseFrameUrls();
    phase.set("idle");
    const expected = userClosing;
    userClosing = false;
    if (info.clean || expected) {
      log(`session closed${expected ? " by the user" : " cleanly"}${info.reason ? ` (${info.reason})` : ""}`);
    } else {
      log(`session closed: ${info.message}${info.code !== null ? ` (code ${info.code})` : ""}`);
      notice.set(info.message);
    }
  }

  function applyWelcome(welcome: WelcomeMessage): void {
    const info: SessionInfo = {
      hostName: typeof welcome.hostName === "string" && welcome.hostName ? welcome.hostName : "RiftDesk host",
      version: typeof welcome.version === "string" ? welcome.version : "",
      width: positiveInt(welcome.display?.width, 1280),
      height: positiveInt(welcome.display?.height, 720),
      fps: positiveInt(welcome.stream?.fps, 30),
      quality: positiveInt(welcome.stream?.quality, 70),
    };
    session.set(info);
    inputEnabled.set(welcome.inputEnabled !== false);
    phase.set("live");
    log(`welcome from ${info.hostName} · ${info.width}×${info.height} @ ${info.fps} fps · quality ${info.quality}`);
    stopStatsTimer();
    statsTimer = setInterval(tickStats, 1000);
    focusStage();
  }

  function startSession(base: string, token: string): void {
    const c = new RiftClient(base, token, {
      onOpen: () => log("websocket open — waiting for welcome"),
      onWelcome: (welcome) => applyWelcome(welcome),
      onFrame: (frame, receivedAt) => onFrame(frame, receivedAt),
      onPong: (rtt) => {
        rttMs = rtt;
      },
      onInputEnabled: (enabled) => log(enabled ? "host input enabled" : "host paused input"),
      onHostError: (code, message) => {
        log(`host error ${code}: ${message}`);
        notice.set(`${message} (${code})`);
      },
      onClosed: (info) => handleClosed(info),
      onLog: (line) => log(line),
    });
    client = c;
    c.connect().catch((error) => {
      log(`connect failed: ${describe(error)}`);
      if (client === c) {
        handleClosed({ code: null, reason: "", clean: false, message: "Could not open the stream to the host. Is the host still running?" });
      }
    });
  }

  async function pair(): Promise<void> {
    if (phase() === "pairing") return;
    notice.set("");
    const rawHost = hostBase();
    if (!hostBaseLooksValid(rawHost)) {
      notice.set("Enter the host address, for example http://192.168.1.20:47800.");
      return;
    }
    const code = pin().trim();
    if (!/^\d{6}$/.test(code)) {
      notice.set("Enter the 6-digit PIN shown on the host PC.");
      return;
    }
    const base = normalizeHostBase(rawHost);
    hostBase.set(base);
    const name = deviceName().trim() || "RiftDesk Native";
    phase.set("pairing");
    log(`pairing with ${base} as "${name}"`);

    let status = 0;
    let body: unknown = null;
    try {
      const response = await fetch(apiUrl(base, "/api/pair"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pin: code, deviceName: name }),
      });
      status = response.status;
      const text = await response.text();
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }
    } catch (error) {
      log(`pair request failed: ${describe(error)}`);
    }
    if (phase() !== "pairing") return;

    if (status < 200 || status >= 300) {
      const failure = describePairFailure(status, body);
      notice.set(failure.message);
      log(`pairing failed: ${failure.code ?? "error"} (HTTP ${status})`);
      phase.set("idle");
      return;
    }

    const record = body !== null && typeof body === "object" ? (body as { token?: unknown }) : null;
    const token = record && typeof record.token === "string" ? record.token : "";
    if (!token) {
      notice.set("The host answered without a session token. Update the host and try again.");
      log("pairing failed: response has no token");
      phase.set("idle");
      return;
    }
    pin.set("");
    phase.set("connecting");
    startSession(base, token);
  }

  async function releaseInputs(why: string): Promise<void> {
    heldKeys.clear();
    heldButtons.clear();
    lastPointer = null;
    const c = client;
    if (!c || !c.isOpen) return;
    const sent = await c.releaseAll();
    log(sent ? `released all input (${why})` : `release-all failed (${why})`);
  }

  async function disconnect(why: string): Promise<void> {
    const c = client;
    heldKeys.clear();
    heldButtons.clear();
    lastPointer = null;
    stopStatsTimer();
    releaseFrameUrls();
    resetCounters();
    if (!c) {
      phase.set("idle");
      return;
    }
    userClosing = why === "user";
    log(`disconnecting (${why})`);
    await c.close(why === "user" ? "user disconnected" : why);
  }

  /* -------------------------------------------------------- frame path */

  function onFrame(frame: ParsedFrame, receivedAt: number): void {
    const c = client;
    if (!c) return;
    frameCount += 1;
    frameBytes += frame.jpeg.byteLength;
    sampleFrames += 1;
    sampleBytes += frame.jpeg.byteLength;
    const s = session();
    if (s && (frame.width !== s.width || frame.height !== s.height)) {
      session.set({ ...s, width: frame.width, height: frame.height });
    }
    decodeAt = receivedAt;
    if (!firstFrameLogged) {
      firstFrameLogged = true;
      log(`first frame seq ${frame.seq} · ${frame.width}×${frame.height} · ${Math.round(frame.jpeg.byteLength / 1024)} KB`);
    }
    // Ack the newest frame (the host keeps one frame in flight).
    void c.sendAck(frame.seq);
    // A fresh blob URL per frame; keep one older URL alive while the new image loads.
    const url = URL.createObjectURL(new Blob([frame.jpeg], { type: "image/jpeg" }));
    urlPool.push(url);
    if (urlPool.length > 2) {
      const old = urlPool.shift();
      if (old) URL.revokeObjectURL(old);
    }
    frameSrc.set(url);
  }

  function onFrameShown(size: { width: number; height: number }): void {
    if (decodeAt >= 0) {
      decodeSum += Date.now() - decodeAt;
      decodeCount += 1;
    }
    if (!firstDrawLogged) {
      firstDrawLogged = true;
      log(`first frame drawn at ${size.width}×${size.height} px`);
    }
  }

  function onFrameError(error: { message: string }): void {
    drawErrors += 1;
    if (drawErrors <= 3) log(`image error: ${error.message}`);
  }

  /* ------------------------------------------------------- input path */

  function sendKey(action: KeyAction, code: string): void {
    void client?.sendKey(action, code, "native");
  }

  function onStageKeyDown(e: KeyEvent): void {
    if (phase() !== "live" || !capture()) return;
    const code = keyCodeFromEvent(e.key, e.code);
    if (!code) {
      if (!e.repeat) log(`unmapped key ${JSON.stringify(e.key)} — skipped`);
      return;
    }
    if (e.repeat || heldKeys.has(code)) return;
    heldKeys.add(code);
    sendKey("down", code);
  }

  function onStageKeyUp(e: KeyEvent): void {
    if (phase() !== "live") return;
    const code = keyCodeFromEvent(e.key, e.code);
    if (!code || !heldKeys.has(code)) return;
    heldKeys.delete(code);
    sendKey("up", code);
  }

  function onStagePressDown(e: PressEvent): void {
    stageRef?.focus();
    if (phase() !== "live") return;
    if (!capture()) {
      // First click re-captures input without forwarding the click to the host.
      capture.set(true);
      log("input captured");
      return;
    }
    heldButtons.add("left");
    void client?.sendMouseButton("down", "left", "mouse");
  }

  function onStageMouseUp(e: MouseEvent): void {
    if (phase() !== "live" || !capture()) return;
    const button = e.button;
    if (!button) return;
    if (button === "back" || button === "forward") return;
    if (heldButtons.has(button)) {
      heldButtons.delete(button);
      void client?.sendMouseButton("up", button, "mouse");
      return;
    }
    if (button === "middle") {
      // Middle-button presses are not reported on their own: send a tap.
      void client?.sendMouseButton("down", "middle", "mouse");
      void client?.sendMouseButton("up", "middle", "mouse");
    }
  }

  function onStageContextMenu(): void {
    stageRef?.focus();
    if (phase() !== "live" || !capture()) return;
    if (heldButtons.has("right")) return;
    heldButtons.add("right");
    void client?.sendMouseButton("down", "right", "mouse");
  }

  function onStageMouseMove(e: MouseEvent): void {
    if (phase() !== "live" || !capture()) return;
    const s = session();
    const rect = videoRect();
    if (!s || !rect) return;
    if (look()) {
      // Relative (FPS) look: pointer deltas while the stage holds keyboard focus.
      const here = { x: e.position.x, y: e.position.y };
      const last = lastPointer;
      lastPointer = here;
      if (!focused() || !last) return;
      const dx = Math.round(((here.x - last.x) * s.width) / rect.w);
      const dy = Math.round(((here.y - last.y) * s.height) / rect.h);
      if (dx === 0 && dy === 0) return;
      void client?.sendMouseRel(dx, dy);
      return;
    }
    const px = ((e.position.x - rect.x) * s.width) / rect.w;
    const py = ((e.position.y - rect.y) * s.height) / rect.h;
    if (px < 0 || py < 0 || px > s.width || py > s.height) return;
    const point = normalizePointer(px, py, s.width, s.height);
    void client?.sendMouseMove(point.x, point.y);
  }

  function onStageWheel(e: WheelEvent): void {
    if (phase() !== "live" || !capture()) return;
    const delta = wheelDelta(e.delta.y, e.deltaMode);
    if (delta !== 0) void client?.sendWheel(delta);
  }

  function toggleCapture(): void {
    const next = !capture();
    capture.set(next);
    if (!next) void releaseInputs("capture off");
    else focusStage();
    log(next ? "input captured" : "input paused");
  }

  function toggleLook(): void {
    const next = !look();
    look.set(next);
    lastPointer = null;
    log(next ? "relative look on" : "absolute pointer on");
    if (next) focusStage();
  }

  /* ---------------------------------------------------------- lifecycle */

  effect(() => {
    const state = lifecycle();
    if (state !== "active" && client) {
      void releaseInputs(`window ${state}`);
    }
  });

  cleanup(() => {
    stopStatsTimer();
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    releaseFrameUrls();
    const c = client;
    client = null;
    if (c) {
      // The host releases every key/button on disconnect; send release-all first when we can.
      void c.releaseAll();
      c.dispose();
    }
  });

  /* -------------------------------------------------------------- views */

  function connectView(): JSX.Element {
    const busy = phase() === "pairing";
    return (
      <View style={{ flexGrow: 1, paddingHorizontal: 28, paddingVertical: 24, gap: 18 }}>
        {/* header */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: C.accent }} />
          <Text testID="app-title" style={{ color: C.text, fontSize: 20, fontWeight: 700 }}>
            RiftDesk
          </Text>
          <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 5, backgroundColor: C.accentDim, borderWidth: 1, borderColor: "#1d3a52" }}>
            <Text style={{ color: C.accent, fontSize: 10, fontWeight: 700, letterSpacing: 0.8 }}>NATIVE SHELL · NSH 0.10</Text>
          </View>
          <View style={{ flexGrow: 1 }} />
          <Text style={{ color: C.faint, fontSize: 11 }}>Windows · GPUI / Win32 spike</Text>
        </View>

        <View style={{ flexDirection: "row", gap: 20, flexGrow: 1 }}>
          {/* form card */}
          <View style={{ width: 520, gap: 16, padding: 22, borderRadius: 12, backgroundColor: C.panel, borderWidth: 1, borderColor: C.panelBorder }}>
            <Text style={{ color: C.text, fontSize: 16, fontWeight: 600 }}>Connect to a host</Text>
            <Text style={{ color: C.muted, fontSize: 12, lineHeight: 18 }}>
              Pair with the 6-digit PIN shown on the host PC. Frames arrive as JPEG over a native WebSocket and are drawn by the native image view.
            </Text>
            <View style={{ gap: 6 }}>
              <Text style={labelStyle}>HOST ADDRESS</Text>
              <Input
                testID="host"
                value={hostBase()}
                onChange={(e) => hostBase.set(e.value)}
                onSubmit={() => void pair()}
                placeholder="http://192.168.1.20:47800"
                style={inputStyle}
              />
            </View>
            <View style={{ flexDirection: "row", gap: 14 }}>
              <View style={{ flexGrow: 1, flexBasis: 0, gap: 6 }}>
                <Text style={labelStyle}>PIN</Text>
                <Input
                  testID="pin"
                  value={pin()}
                  onChange={(e) => {
                    pin.set(e.value);
                    if (notice()) notice.set("");
                  }}
                  onSubmit={() => void pair()}
                  placeholder="6 digits"
                  maxLength={6}
                  style={inputStyle}
                />
              </View>
              <View style={{ flexGrow: 1, flexBasis: 0, gap: 6 }}>
                <Text style={labelStyle}>DEVICE NAME</Text>
                <Input
                  testID="device"
                  value={deviceName()}
                  onChange={(e) => deviceName.set(e.value)}
                  onSubmit={() => void pair()}
                  placeholder="RiftDesk Native"
                  style={inputStyle}
                />
              </View>
            </View>
            <View style={{ flexDirection: "row", gap: 10, alignItems: "center" }}>
              <ActionButton testID="pair" label={busy ? "Pairing…" : "Pair & connect"} tone="primary" disabled={busy} onPress={() => void pair()} />
              <View style={{ flexGrow: 1 }} />
              {notice() ? (
                <Text testID="notice" style={{ color: C.danger, fontSize: 12, lineHeight: 17, flexGrow: 1, flexShrink: 1, textAlign: "right" }}>
                  {notice()}
                </Text>
              ) : null}
            </View>
            <Text style={{ color: C.faint, fontSize: 11, lineHeight: 16 }}>
              Transport test host: node native/tools/mock-host.mjs (PIN 246810, port 47800).
            </Text>
          </View>

          {/* diagnostics card */}
          <View style={{ flexGrow: 1, gap: 10, padding: 22, borderRadius: 12, backgroundColor: C.panel, borderWidth: 1, borderColor: C.panelBorder }}>
            <Text style={{ color: C.text, fontSize: 14, fontWeight: 600 }}>Diagnostics</Text>
            <Text style={{ color: C.muted, fontSize: 11, lineHeight: 17, userSelect: "text" }}>
              POST /api/pair → token · WS /ws?token= · welcome JSON · 9-byte header + JPEG · ack per frame · ping/pong RTT
            </Text>
            <View style={{ height: 1, backgroundColor: C.panelBorder }} />
            {logs().length === 0 ? (
              <Text style={{ color: C.faint, fontSize: 11 }}>No events yet.</Text>
            ) : (
              <Text testID="log" style={{ color: C.muted, fontSize: 11, lineHeight: 16, userSelect: "text" }}>
                {logs().join("\n")}
              </Text>
            )}
          </View>
        </View>
      </View>
    );
  }

  function liveView(): JSX.Element {
    const s = session();
    const st = stats();
    const live = phase() === "live";
    const paused = live && !capture();
    const statsLine = live
      ? `${st.frames} frames · ${st.fps} fps · ${st.kbps} kbps · draw ${st.drawAvgMs >= 0 ? `${st.drawAvgMs} ms` : "–"}${st.rttMs >= 0 ? ` · RTT ${st.rttMs} ms` : ""}`
      : "Connecting to the host…";
    return (
      <View style={{ flexGrow: 1 }}>
        {/* top bar */}
        <View
          style={{
            height: 52,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingHorizontal: 16,
            backgroundColor: C.bar,
            borderBottomWidth: 1,
            borderBottomColor: C.panelBorder,
          }}
        >
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: live ? C.ok : C.warn }} />
          <Text style={{ color: C.text, fontSize: 14, fontWeight: 700 }}>RiftDesk</Text>
          <Text testID="status" style={{ color: live ? C.ok : C.warn, fontSize: 11, fontWeight: 700, letterSpacing: 0.8 }}>
            {live ? "LIVE" : "CONNECTING"}
          </Text>
          <Text testID="session-host" style={{ color: C.muted, fontSize: 12, numberOfLines: 1 }}>
            {s ? `${s.hostName} · ${s.width}×${s.height} @ ${s.fps} fps` : "…"}
          </Text>
          <View style={{ flexGrow: 1 }} />
          <Text testID="stats" style={{ color: C.muted, fontSize: 11 }}>
            {statsLine}
          </Text>
          <ActionButton testID="disconnect" label="Disconnect" tone="danger" onPress={() => void disconnect("user")} />
        </View>

        {/* stage */}
        <View
          ref={(node) => {
            stageRef = node;
          }}
          testID="stage"
          focusable={true}
          captureKeys="all"
          onLayout={(e) => {
            stageW = e.bounds.size.width;
            stageH = e.bounds.size.height;
          }}
          onKeyDown={(e) => onStageKeyDown(e)}
          onKeyUp={(e) => onStageKeyUp(e)}
          // The stage acts on press-down / mouse-up; a no-op onPress keeps it a
          // pressable view (accessibility and test drivers need one).
          onPress={() => undefined}
          onPressDown={(e) => onStagePressDown(e)}
          onMouseUp={(e) => onStageMouseUp(e)}
          onMouseMove={(e) => onStageMouseMove(e)}
          onMouseEnter={(e) => {
            lastPointer = { x: e.position.x, y: e.position.y };
          }}
          onMouseLeave={() => {
            lastPointer = null;
          }}
          onContextMenu={() => onStageContextMenu()}
          onWheel={(e) => onStageWheel(e)}
          onFocus={() => {
            focused.set(true);
            log("stage focused — keys go to the host");
          }}
          onBlur={() => {
            focused.set(false);
            lastPointer = null;
            if (client) void releaseInputs("stage blur");
          }}
          style={{ flexGrow: 1, backgroundColor: "#000000" }}
        >
          <Image
            testID="frame"
            src={frameSrc() ?? undefined}
            fadeDuration={0}
            onLoad={(e) => onFrameShown(e.size)}
            onError={(e) => onFrameError(e)}
            style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 0, objectFit: "contain" }}
          />

          {/* overlays (never take the pointer) */}
          {!live ? (
            <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
              <Text style={{ color: C.muted, fontSize: 13 }}>Waiting for the host's welcome…</Text>
            </View>
          ) : null}
          {live && frameSrc() === null ? (
            <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
              <Text style={{ color: C.muted, fontSize: 13 }}>Connected — waiting for the first frame…</Text>
            </View>
          ) : null}
          {paused ? (
            <View
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: 0,
                paddingVertical: 8,
                alignItems: "center",
                backgroundColor: "#0a0d12cc",
                pointerEvents: "none",
              }}
            >
              <Text style={{ color: C.warn, fontSize: 12, fontWeight: 600 }}>Input paused — click the stage or press Capture input</Text>
            </View>
          ) : null}
          {live && capture() && !focused() ? (
            <View
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: 0,
                paddingVertical: 8,
                alignItems: "center",
                backgroundColor: "#0a0d12cc",
                pointerEvents: "none",
              }}
            >
              <Text style={{ color: C.warn, fontSize: 12, fontWeight: 600 }}>Click the stage so keys reach the host</Text>
            </View>
          ) : null}
          {live && capture() && focused() && look() ? (
            <View
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: 0,
                paddingVertical: 8,
                alignItems: "center",
                backgroundColor: "#0a0d12cc",
                pointerEvents: "none",
              }}
            >
              <Text style={{ color: C.accent, fontSize: 12, fontWeight: 600 }}>Relative look on — mouse deltas go to the host</Text>
            </View>
          ) : null}
        </View>

        {/* bottom bar */}
        <View
          style={{
            height: 50,
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingHorizontal: 16,
            backgroundColor: C.bar,
            borderTopWidth: 1,
            borderTopColor: C.panelBorder,
          }}
        >
          <ActionButton testID="capture" label={capture() ? "Input: captured" : "Input: paused"} tone={capture() ? "active" : "ghost"} onPress={toggleCapture} />
          <ActionButton testID="look" label={look() ? "Look: relative" : "Look: absolute"} tone={look() ? "active" : "ghost"} onPress={toggleLook} />
          <ActionButton testID="release" label="Release all input" tone="ghost" onPress={() => void releaseInputs("button")} />
          <View style={{ flexGrow: 1 }} />
          {!inputEnabled() ? (
            <Text style={{ color: C.warn, fontSize: 11, fontWeight: 600 }}>Host paused input</Text>
          ) : (
            <Text style={{ color: C.faint, fontSize: 11 }}>Window blur releases input.</Text>
          )}
        </View>
      </View>
    );
  }

  /* -------------------------------------------------------------- render */

  return <View style={{ flexGrow: 1, backgroundColor: C.bg }}>{phase() === "live" || phase() === "connecting" ? liveView() : connectView()}</View>;
}

mount(App);
