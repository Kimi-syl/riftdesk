#!/usr/bin/env node
/**
 * Sanity check for native/tools/mock-host.mjs using Node's own WebSocket:
 * pair, receive welcome + 2 frames, ack, send input, releaseAll, read stats.
 *   node native/tools/smoke-mock.mjs [--port 47800] [--pin 246810]
 */
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const PORT = Number(flag("port", 47800));
const PIN = flag("pin", "246810");
const BASE = `http://127.0.0.1:${PORT}`;

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exit(1);
  }
  console.log("ok: " + msg);
};

const hello = await (await fetch(BASE + "/api/hello")).json();
assert(hello.service === "riftdesk" && hello.pinLength === 6, "GET /api/hello");

const bad = await fetch(BASE + "/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "000000", clientName: "smoke" }) });
assert(bad.status === 401, "POST /api/pair wrong PIN → 401");

const pair = await (await fetch(BASE + "/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: PIN, clientName: "smoke-mock" }) })).json();
assert(typeof pair.token === "string" && pair.token.length === 43, "POST /api/pair → 43-char token");

const status = await (await fetch(`${BASE}/api/status?token=${pair.token}`)).json();
assert(status.display.width === 1280, "GET /api/status");

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(pair.token)}`);
ws.binaryType = "arraybuffer";
const got = { welcome: null, frames: [], closed: null };
let acked = 0;
const done = new Promise((resolve) => {
  ws.onmessage = (ev) => {
    if (typeof ev.data === "string") {
      const m = JSON.parse(ev.data);
      if (m.type === "welcome") {
        got.welcome = m;
        ws.send(JSON.stringify({ type: "ping", t: Date.now() }));
        ws.send(JSON.stringify({ type: "key", action: "down", code: "KeyW", source: "smoke" }));
        ws.send(JSON.stringify({ type: "key", action: "up", code: "KeyW", source: "smoke" }));
        ws.send(JSON.stringify({ type: "mouse", action: "moveRel", dx: 10, dy: -5 }));
        ws.send(JSON.stringify({ type: "mouse", action: "down", button: "right", source: "smoke" }));
        ws.send(JSON.stringify({ type: "releaseAll" }));
      } else if (m.type === "pong") {
        got.pong = m;
      }
    } else {
      const bytes = new Uint8Array(ev.data);
      const view = new DataView(ev.data);
      const seq = view.getUint32(1, false);
      const w = view.getUint16(5, false);
      const h = view.getUint16(7, false);
      got.frames.push({ seq, w, h, len: bytes.length, soi: bytes[9] === 0xff && bytes[10] === 0xd8 });
      ws.send(JSON.stringify({ type: "ack", seq }));
      acked++;
      if (acked === 2) resolve();
    }
  };
  ws.onclose = (ev) => {
    got.closed = ev.code;
    resolve();
  };
});
await Promise.race([done, new Promise((r) => setTimeout(r, 6000))]);
assert(got.welcome && got.welcome.type === "welcome" && got.welcome.clientId, "welcome received");
assert(got.frames.length >= 2, `received ${got.frames.length} frames`);
assert(got.frames.every((f) => f.w === 1280 && f.h === 720 && f.soi && f.seq >= 1), "frame headers valid, JPEG SOI present");
assert(got.pong && typeof got.pong.t === "number", "pong echoes t");
ws.close();
await new Promise((r) => setTimeout(r, 200));
const stats = await (await fetch(BASE + "/mock/stats")).json();
assert(stats.acks >= 2, `acks=${stats.acks}`);
assert(stats.keyDown === 1 && stats.keyUp === 1 && stats.mouseMoveRel === 1 && stats.mouseDown === 1 && stats.releaseAll === 1, "input messages recorded");
console.log("mock host smoke test passed");
process.exit(0);
