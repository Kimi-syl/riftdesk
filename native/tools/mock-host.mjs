#!/usr/bin/env node
/**
 * RiftDesk mock host for the native (NSH) spike.
 *
 * Speaks the same wire protocol as the real host (docs/PROTOCOL.md): HTTP
 * /api/hello, /api/pair, /api/status, and a WebSocket at /ws?token= that sends
 * `welcome`, test-pattern JPEG frames (9-byte header + JPEG) and honours the
 * ack flow. Input messages are recorded (JSONL log + /mock/stats) so a test can
 * assert that the native client actually sent key down/up, relative mouse and
 * releaseAll.
 *
 * Zero dependencies: raw Node http + a minimal RFC 6455 server implementation.
 *
 *   node native/tools/mock-host.mjs [--port 47800] [--pin 246810] [--fps 12]
 *                                   [--frames native/tools/frames] [--log path]
 *
 * Mock-only control endpoints (not part of the protocol):
 *   POST /mock/input  {"enabled": false}   push {type:"input"} to every socket
 *   POST /mock/drop   {"code": 1011}       close every socket (reconnect tests)
 *   GET  /mock/stats                        counters + last 40 received messages
 *   POST /mock/reset                        zero the counters and the log
 */
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}
const PORT = Number(flag("port", 47800));
const PIN = String(flag("pin", "246810"));
const FPS = Number(flag("fps", 12));
const FRAME_DIR = resolve(flag("frames", join(HERE, "frames")));
const LOG_PATH = resolve(flag("log", join(HERE, "mock-host.log.jsonl")));
const ACK_TIMEOUT_MS = 1000;
const HOST_NAME = "RIFTDESK-MOCK";

const tokens = new Set();
const sockets = new Set();
const log = [];
const stats = {
  connections: 0,
  pairs: 0,
  pairFailures: 0,
  framesSent: 0,
  acks: 0,
  acksLate: 0,
  ackTimeouts: 0,
  keyDown: 0,
  keyUp: 0,
  mouseMove: 0,
  mouseMoveRel: 0,
  mouseDown: 0,
  mouseUp: 0,
  wheel: 0,
  releaseAll: 0,
  pings: 0,
  errors: 0,
  keys: {},
  sources: {},
};

function record(connId, msg) {
  const entry = { t: new Date().toISOString(), conn: connId, ...msg };
  log.push(entry);
  if (log.length > 400) log.shift();
  try {
    writeFileSync(LOG_PATH, JSON.stringify(entry) + "\n", { flag: "a" });
  } catch {
    // logging must never break the mock
  }
}

// --- frames ---------------------------------------------------------------
let frames = [];
function loadFrames() {
  if (!existsSync(FRAME_DIR)) {
    console.error(`frames dir not found: ${FRAME_DIR} (run native/tools/gen-frames.ps1)`);
    process.exit(1);
  }
  frames = readdirSync(FRAME_DIR)
    .filter((f) => /\.jpe?g$/i.test(f))
    .sort()
    .map((f) => readFileSync(join(FRAME_DIR, f)));
  if (frames.length === 0) {
    console.error(`no JPEG frames in ${FRAME_DIR}`);
    process.exit(1);
  }
}

function buildFrame(seq) {
  const jpeg = frames[(seq - 1) % frames.length];
  // Test patterns are 1280x720; the header is the display size, which the
  // host sets to the captured display. Keep it 1280x720 for the mock.
  const header = Buffer.alloc(9);
  header[0] = 0x01;
  header.writeUInt32BE(seq >>> 0, 1);
  header.writeUInt16BE(1280, 5);
  header.writeUInt16BE(720, 7);
  return Buffer.concat([header, jpeg]);
}

// --- minimal WebSocket server ---------------------------------------------
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function wsAccept(key) {
  return createHash("sha1").update(key + GUID).digest("base64");
}

function wsEncode(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, data]);
}

let nextConnId = 1;

function handleUpgrade(req, socket, head) {
  const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  if (url.pathname !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const token = url.searchParams.get("token") || (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token || !tokens.has(token)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
  );
  socket.setNoDelay(true);

  const conn = {
    id: `c-${nextConnId++}`,
    socket,
    buffer: Buffer.alloc(0),
    closed: false,
    seq: 0,
    waitingSeq: 0,
    ackTimer: null,
    nextTimer: null,
    frameIntervalMs: 1000 / FPS,
    inputEnabled: true,
    keysDown: new Map(), // code -> Set(source)
    buttonsDown: new Map(), // button -> Set(source)
    fragOpcode: 0,
    fragParts: [],
  };
  sockets.add(conn);
  stats.connections++;
  record(conn.id, { dir: "in", kind: "connect", peer: `${socket.remoteAddress}:${socket.remotePort}` });

  socket.on("data", (chunk) => {
    conn.buffer = Buffer.concat([conn.buffer, chunk]);
    try {
      drainFrames(conn);
    } catch (err) {
      stats.errors++;
      record(conn.id, { dir: "sys", kind: "parse-error", message: String(err) });
      destroyConn(conn);
    }
  });
  socket.on("close", () => {
    conn.closed = true;
    clearTimers(conn);
    sockets.delete(conn);
    record(conn.id, { dir: "sys", kind: "disconnect", keysDown: [...conn.keysDown.keys()], buttonsDown: [...conn.buttonsDown.keys()] });
  });
  socket.on("error", () => {
    conn.closed = true;
    clearTimers(conn);
    sockets.delete(conn);
  });

  sendText(conn, {
    type: "welcome",
    hostName: HOST_NAME,
    version: "0.1.0",
    display: { width: 1280, height: 720 },
    stream: { fps: FPS, quality: 60 },
    inputEnabled: true,
    clientId: conn.id,
  });
  sendNextFrame(conn);
  if (head && head.length) socket.emit("data", head);
}

function clearTimers(conn) {
  if (conn.ackTimer) clearTimeout(conn.ackTimer);
  if (conn.nextTimer) clearTimeout(conn.nextTimer);
  conn.ackTimer = null;
  conn.nextTimer = null;
}

function destroyConn(conn) {
  if (conn.closed) return;
  conn.closed = true;
  clearTimers(conn);
  sockets.delete(conn);
  try {
    conn.socket.destroy();
  } catch {
    // gone
  }
}

function sendRaw(conn, opcode, payload) {
  if (conn.closed) return;
  try {
    conn.socket.write(wsEncode(opcode, payload));
  } catch {
    destroyConn(conn);
  }
}

function sendText(conn, obj) {
  sendRaw(conn, 0x1, JSON.stringify(obj));
}

function sendNextFrame(conn) {
  if (conn.closed || conn.waitingSeq !== 0) return;
  conn.seq += 1;
  const seq = conn.seq;
  const frame = buildFrame(seq);
  conn.waitingSeq = seq;
  stats.framesSent++;
  sendRaw(conn, 0x2, frame);
  // The host waits for the ack, then sends the next frame anyway after 1 s.
  conn.ackTimer = setTimeout(() => {
    conn.ackTimer = null;
    if (conn.closed || conn.waitingSeq !== seq) return;
    conn.waitingSeq = 0;
    stats.ackTimeouts++;
    record(conn.id, { dir: "sys", kind: "ack-timeout", seq });
    conn.nextTimer = setTimeout(() => sendNextFrame(conn), conn.frameIntervalMs);
  }, ACK_TIMEOUT_MS);
}

function handleAck(conn, seq) {
  stats.acks++;
  if (conn.waitingSeq === seq) {
    if (conn.ackTimer) clearTimeout(conn.ackTimer);
    conn.ackTimer = null;
    conn.waitingSeq = 0;
    conn.nextTimer = setTimeout(() => sendNextFrame(conn), conn.frameIntervalMs);
  } else if (seq < conn.waitingSeq) {
    stats.acksLate++;
  }
  record(conn.id, { dir: "in", kind: "ack", seq });
}

function handleText(conn, text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    stats.errors++;
    sendText(conn, { type: "error", code: "bad_message", message: "Malformed JSON." });
    return;
  }
  if (!msg || typeof msg !== "object") {
    stats.errors++;
    return;
  }
  switch (msg.type) {
    case "ack":
      handleAck(conn, Number(msg.seq));
      return;
    case "ping":
      stats.pings++;
      sendText(conn, { type: "pong", t: msg.t });
      record(conn.id, { dir: "in", kind: "ping", t: msg.t });
      return;
    case "key": {
      const code = String(msg.code ?? "");
      const source = String(msg.source ?? "");
      if (!code || !source) {
        stats.errors++;
        sendText(conn, { type: "error", code: "bad_message", message: "key needs code and source." });
        return;
      }
      stats.keys[code] = (stats.keys[code] || 0) + 1;
      stats.sources[source] = (stats.sources[source] || 0) + 1;
      let set = conn.keysDown.get(code);
      if (msg.action === "down") {
        stats.keyDown++;
        if (!set) conn.keysDown.set(code, (set = new Set()));
        if (set.has(source)) {
          record(conn.id, { dir: "in", kind: "key-duplicate-down", code, source });
        } else {
          set.add(source);
          record(conn.id, { dir: "in", kind: "key-down", code, source });
        }
      } else if (msg.action === "up") {
        stats.keyUp++;
        if (set) {
          set.delete(source);
          if (set.size === 0) conn.keysDown.delete(code);
        }
        record(conn.id, { dir: "in", kind: "key-up", code, source });
      } else {
        stats.errors++;
      }
      return;
    }
    case "mouse": {
      switch (msg.action) {
        case "move":
          stats.mouseMove++;
          record(conn.id, { dir: "in", kind: "mouse-move", x: msg.x, y: msg.y });
          return;
        case "moveRel":
          stats.mouseMoveRel++;
          record(conn.id, { dir: "in", kind: "mouse-rel", dx: msg.dx, dy: msg.dy });
          return;
        case "down":
        case "up": {
          const button = String(msg.button ?? "");
          const source = String(msg.source ?? "");
          if (!button || !source) {
            stats.errors++;
            sendText(conn, { type: "error", code: "bad_message", message: "mouse button needs button and source." });
            return;
          }
          let set = conn.buttonsDown.get(button);
          if (msg.action === "down") {
            stats.mouseDown++;
            if (!set) conn.buttonsDown.set(button, (set = new Set()));
            set.add(source);
          } else {
            stats.mouseUp++;
            if (set) {
              set.delete(source);
              if (set.size === 0) conn.buttonsDown.delete(button);
            }
          }
          record(conn.id, { dir: "in", kind: "mouse-" + msg.action, button, source });
          return;
        }
        case "wheel":
          stats.wheel++;
          record(conn.id, { dir: "in", kind: "wheel", deltaY: msg.deltaY });
          return;
        default:
          stats.errors++;
          return;
      }
    }
    case "releaseAll": {
      stats.releaseAll++;
      conn.keysDown.clear();
      conn.buttonsDown.clear();
      record(conn.id, { dir: "in", kind: "releaseAll" });
      return;
    }
    default:
      record(conn.id, { dir: "in", kind: "unknown", type: msg.type });
      return;
  }
}

function drainFrames(conn) {
  for (;;) {
    const buf = conn.buffer;
    if (buf.length < 2) return;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return;
      len = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    let maskKey = null;
    if (masked) {
      if (buf.length < offset + 4) return;
      maskKey = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + len) return;
    let payload = buf.subarray(offset, offset + len);
    if (masked) {
      const copy = Buffer.alloc(len);
      for (let i = 0; i < len; i++) copy[i] = payload[i] ^ maskKey[i & 3];
      payload = copy;
    } else {
      payload = Buffer.from(payload);
    }
    conn.buffer = buf.subarray(offset + len);

    if (opcode === 0x8) {
      // close: echo and end
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      record(conn.id, { dir: "in", kind: "close", code, reason });
      if (!conn.closed) {
        sendRaw(conn, 0x8, payload.subarray(0, 2));
        conn.socket.end();
        destroyConn(conn);
      }
      return;
    }
    if (opcode === 0x9) {
      sendRaw(conn, 0xa, payload);
      continue;
    }
    if (opcode === 0xa) continue;

    if (opcode === 0x0) {
      conn.fragParts.push(payload);
      if (fin) {
        const full = Buffer.concat(conn.fragParts);
        const op = conn.fragOpcode;
        conn.fragParts = [];
        conn.fragOpcode = 0;
        if (op === 0x1) handleText(conn, full.toString("utf8"));
      }
      continue;
    }
    if (!fin) {
      conn.fragOpcode = opcode;
      conn.fragParts = [payload];
      continue;
    }
    if (opcode === 0x1) handleText(conn, payload.toString("utf8"));
    // binary from the client is not part of the protocol; ignore
  }
}

// --- HTTP ------------------------------------------------------------------
function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolveBody) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(parts).toString("utf8") || "{}"));
      } catch {
        resolveBody(null);
      }
    });
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
    res.end();
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/hello") {
    json(res, 200, { service: "riftdesk", version: "0.1.0", hostName: HOST_NAME, pairing: true, pinLength: 6 });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/pair") {
    const body = await readBody(req);
    if (!body || typeof body.pin !== "string" || !/^\d{6}$/.test(body.pin)) {
      json(res, 400, { error: "invalid_request", message: "pin must be 6 digits." });
      return;
    }
    if (body.pin !== PIN) {
      stats.pairFailures++;
      json(res, 401, { error: "invalid_pin", message: "Wrong or expired PIN." });
      return;
    }
    const token = randomBytes(32).toString("base64url");
    tokens.add(token);
    stats.pairs++;
    record("http", { dir: "http", kind: "pair", clientName: String(body.clientName ?? "") });
    json(res, 200, { token, hostName: HOST_NAME, version: "0.1.0" });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/status") {
    const token = url.searchParams.get("token") || (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token || !tokens.has(token)) {
      json(res, 401, { error: "unauthorized" });
      return;
    }
    json(res, 200, { hostName: HOST_NAME, version: "0.1.0", display: { width: 1280, height: 720 }, inputEnabled: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/mock/stats") {
    json(res, 200, {
      ...stats,
      activeSockets: sockets.size,
      openKeys: [...sockets].map((c) => ({ conn: c.id, keys: [...c.keysDown.keys()], buttons: [...c.buttonsDown.keys()] })),
      recent: log.slice(-40),
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/mock/reset") {
    for (const k of Object.keys(stats)) {
      if (typeof stats[k] === "number") stats[k] = 0;
    }
    stats.keys = {};
    stats.sources = {};
    log.length = 0;
    try {
      writeFileSync(LOG_PATH, "");
    } catch {
      // ignore
    }
    json(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/mock/input") {
    const body = (await readBody(req)) || {};
    const enabled = body.enabled !== false;
    for (const conn of sockets) {
      conn.inputEnabled = enabled;
      if (!enabled) {
        conn.keysDown.clear();
        conn.buttonsDown.clear();
      }
      sendText(conn, { type: "input", enabled });
    }
    json(res, 200, { ok: true, enabled });
    return;
  }
  if (req.method === "POST" && url.pathname === "/mock/drop") {
    const body = (await readBody(req)) || {};
    const code = Number(body.code ?? 1011);
    for (const conn of [...sockets]) {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      sendRaw(conn, 0x8, payload);
      destroyConn(conn);
    }
    json(res, 200, { ok: true, code });
    return;
  }
  json(res, 404, { error: "not_found" });
});

loadFrames();
try {
  mkdirSync(dirname(LOG_PATH), { recursive: true });
  writeFileSync(LOG_PATH, "");
} catch {
  // ignore
}
server.on("upgrade", handleUpgrade);
server.listen(PORT, "127.0.0.1", () => {
  console.log(`[mock-host] http://127.0.0.1:${PORT}  pin=${PIN}  fps=${FPS}  frames=${frames.length}  log=${LOG_PATH}`);
});
process.on("SIGINT", () => {
  server.close();
  process.exit(0);
});
