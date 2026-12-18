// RiftDesk protocol / security conformance harness (independent QA).
// Derived from docs/PROTOCOL.md and docs/SECURITY.md, not from host internals.
// Usage:
//   node qa/protocol/e2e-protocol.mjs --url http://127.0.0.1:47801 --pin 246810 \
//        --probe-log qa/tmp/probe-watch.log --out qa/tmp/protocol-results.json
// Options: --slow (run 60s lockout-expiry + 25s heartbeat tests), --only <substr>,
//          --phase main|restart, --state qa/tmp/protocol-state.json,
//          --expect-rotation (rotating PIN host: old PIN must fail after a successful pair),
//          --data-dir <dir> --log-file <path> (security checks), --skip-input.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { RawWs, safeJson } from './wsraw.mjs';

// ---------------------------------------------------------------- args
const argv = process.argv.slice(2);
const arg = (name, def = undefined) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const has = (name) => argv.includes(`--${name}`);
const BASE = String(arg('url', 'http://127.0.0.1:47801')).replace(/\/$/, '');
const WS_BASE = BASE.replace(/^http/, 'ws');
let PIN = String(arg('pin', '246810'));
const OUT = arg('out', 'qa/tmp/protocol-results.json');
const STATE_PATH = arg('state', 'qa/tmp/protocol-state.json');
const PROBE_LOG = arg('probe-log', null);
const DATA_DIR = arg('data-dir', null);
const LOG_FILE = arg('log-file', null);
const PHASE = arg('phase', 'main');
const ONLY = arg('only', null);
const SLOW = has('slow');
const SKIP_INPUT = has('skip-input') || !PROBE_LOG;
const EXPECT_ROTATION = has('expect-rotation');
const PIN_SOURCE = arg('pin-source', 'arg'); // 'ready-file' means PIN may rotate after pairing
// Host process management (QA starts its own dedicated test host, never anyone else's).
const MANAGE_HOST = arg('manage-host', null); // exe, or .dll to run via `dotnet`
// RIFTDESK_HOST_ARGS lets a runner pass quoted paths without Windows PowerShell 5.1
// mangling quotes inside a single argv value (it turned `--host-args "--webroot ..."` into `true`).
const HOST_ARGS = String(process.env.RIFTDESK_HOST_ARGS || arg('host-args', '--headless --port 47801 --bind 127.0.0.1 --pin 246810 --webroot client/dist --data-dir qa/tmp/data --ready-file qa/tmp/ready.json --log-file qa/tmp/host.log'));
const READY_FILE = arg('ready-file', 'qa/tmp/ready.json');
const CMD = {
  pause: String(arg('cmd-pause', 'pause')),
  resume: String(arg('cmd-resume', 'resume')),
  disconnectAll: String(arg('cmd-disconnect-all', 'disconnect-all')),
  quit: String(arg('cmd-quit', 'quit')),
};
let hostProc = null;
let hostLog = [];
// Split a Windows command line into argv, honouring "quoted paths" (the runner
// passes quoted --webroot/--data-dir/--ready-file values). Without this, the
// quotes stay attached to the paths and the host exits immediately.
function splitArgs(s) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (/\s/.test(c)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += c;
    }
  }
  if (cur) out.push(cur);
  return out;
}
function startHost() {
  return new Promise((resolve, reject) => {
    const parts = splitArgs(HOST_ARGS).filter(Boolean);
    const isDll = MANAGE_HOST.toLowerCase().endsWith('.dll');
    const cmd = isDll ? 'dotnet' : MANAGE_HOST;
    const args = isDll ? [MANAGE_HOST, ...parts] : parts;
    try { if (fs.existsSync(READY_FILE)) fs.unlinkSync(READY_FILE); } catch {}
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    hostProc = p;
    p.stdout.on('data', (d) => hostLog.push(`[out] ${d}`));
    p.stderr.on('data', (d) => hostLog.push(`[err] ${d}`));
    p.on('exit', (code, sig) => { hostLog.push(`[exit] code=${code} sig=${sig}`); if (hostProc === p) p.exited = true; });
    p.on('error', reject);
    const t0 = now();
    const poll = setInterval(() => {
      if (fs.existsSync(READY_FILE)) {
        try {
          const r = JSON.parse(fs.readFileSync(READY_FILE, 'utf8'));
          if (r && r.url) { clearInterval(poll); resolve({ proc: p, ready: r }); }
        } catch {}
      }
      if (p.exited) { clearInterval(poll); reject(new Error(`host exited before ready file. log:\n${hostLog.join('')}`)); }
      if (now() - t0 > 40000) { clearInterval(poll); reject(new Error(`host ready file not written within 40s. log:\n${hostLog.join('')}`)); }
    }, 100);
  });
}
async function stopHost(graceful = true) {
  const p = hostProc;
  if (!p || p.exited) return;
  if (graceful) { try { p.stdin.write(`${CMD.quit}\n`); } catch {} }
  const t0 = now();
  while (!p.exited && now() - t0 < 5000) await sleep(100);
  if (!p.exited) { try { p.kill(); } catch {} await sleep(300); }
  try { fs.writeFileSync(arg('host-log', 'qa/tmp/host-stdout.log'), hostLog.join('')); } catch {}
}
const hostCmd = (line) => { if (!hostProc) throw new AssertError('no managed host'); hostProc.stdin.write(`${line}\n`); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : {};

// ---------------------------------------------------------------- http helper
function httpReq(urlStr, { method = 'GET', body, headers = {}, localAddress, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method,
        localAddress,
        timeout: timeoutMs,
        headers: { ...(payload ? { 'Content-Length': payload.length } : {}), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`http timeout ${method} ${urlStr}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const pair = (pin, clientName = 'QA Harness', opts = {}) =>
  httpReq(`${BASE}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: { pin, clientName },
    ...opts,
  });
const statusOf = (token, opts = {}) => httpReq(`${BASE}/api/status?token=${encodeURIComponent(token)}`, opts);

// ---------------------------------------------------------------- assertions / registry
class AssertError extends Error {}
function assert(cond, msg) { if (!cond) throw new AssertError(msg); }
function eq(actual, expected, msg) {
  if (actual !== expected) throw new AssertError(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const tests = [];
function test(group, name, fn, opts = {}) { tests.push({ group, name, fn, ...opts }); }
const results = [];
let ctx = { tokens: state.tokens ?? [], freshTokens: [], base: BASE };

// ---------------------------------------------------------------- probe helper
class Probe {
  constructor(file) { this.file = file; this.cache = null; }
  events() {
    if (!fs.existsSync(this.file)) return [];
    const text = fs.readFileSync(this.file, 'utf8');
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^(?<ts>\S+[ T]\S+)\s+(?<kind>DOWN|UP|MOUSE_MOVE)\s+(?<rest>.*)$/.exec(line.trim());
      if (!m) continue;
      if (m.groups.kind === 'MOUSE_MOVE') {
        const dx = /dx=(-?\d+)/.exec(m.groups.rest);
        const dy = /dy=(-?\d+)/.exec(m.groups.rest);
        out.push({ ts: m.groups.ts, kind: 'MOUSE_MOVE', dx: dx ? Number(dx[1]) : 0, dy: dy ? Number(dy[1]) : 0 });
      } else {
        out.push({ ts: m.groups.ts, kind: m.groups.kind, raw: m.groups.rest.trim(), name: canon(m.groups.rest.trim()) });
      }
    }
    return out;
  }
  mark() { return this.events().length; }
  since(mark) { return this.events().slice(mark); }
  async waitFor(pred, timeoutMs = 4000, { settle = 300 } = {}) {
    const t0 = now();
    let ev = [];
    for (;;) {
      ev = this.events();
      if (pred(ev)) break;
      if (now() - t0 > timeoutMs) throw new AssertError(`probe timeout (${timeoutMs}ms): ${JSON.stringify(ev.slice(-12))}`);
      await sleep(80);
    }
    if (settle) await sleep(settle);
    return this.events();
  }
}
function canon(name) {
  const map = {
    ShiftLeft: 'Shift', ShiftRight: 'Shift', Shift: 'Shift', LShift: 'Shift',
    ControlLeft: 'Ctrl', ControlRight: 'Ctrl', Control: 'Ctrl', Ctrl: 'Ctrl', LCtrl: 'Ctrl',
    Escape: 'Esc', Esc: 'Esc',
    LMB: 'LMB', MouseLeft: 'LMB', LeftButton: 'LMB', left: 'LMB',
    RMB: 'RMB', MouseRight: 'RMB', RightButton: 'RMB', right: 'RMB',
    MMB: 'MMB', MouseMiddle: 'MMB', MiddleButton: 'MMB', middle: 'MMB',
  };
  if (map[name]) return map[name];
  return name.replace(/^Key(?=[A-Z]$)/, '').replace(/^Digit(?=\d)$/, '');
}
const probe = PROBE_LOG ? new Probe(PROBE_LOG) : null;
const evLine = (e) => (e.kind === 'MOUSE_MOVE' ? `MOUSE_MOVE(${e.dx},${e.dy})` : `${e.kind} ${e.name}`);
const fmt = (evs) => evs.map(evLine).join(', ') || '(none)';
function expectKeySeq(evs, expected, label) {
  // expected: array like ['DOWN W','DOWN Shift','DOWN Space']; ignores MOUSE_MOVE noise
  const got = evs.filter((e) => e.kind !== 'MOUSE_MOVE').map((e) => `${e.kind} ${e.name}`);
  if (JSON.stringify(got) !== JSON.stringify(expected)) {
    throw new AssertError(`${label}: probe key events expected [${expected.join(', ')}], got [${got.join(', ')}] (raw: ${fmt(evs)})`);
  }
}
// Downs must appear in the given order, followed by exactly the given UP events (any order).
function expectKeys(evs, downs, ups, label) {
  const got = evs.filter((e) => e.kind !== 'MOUSE_MOVE').map((e) => `${e.kind} ${e.name}`);
  const wantDown = downs.map((d) => `DOWN ${d}`);
  const gotDown = got.slice(0, wantDown.length);
  if (JSON.stringify(gotDown) !== JSON.stringify(wantDown)) {
    throw new AssertError(`${label}: expected DOWNs [${wantDown.join(', ')}], got [${got.join(', ')}] (raw: ${fmt(evs)})`);
  }
  const gotUps = got.slice(wantDown.length);
  const wantUps = ups.map((u) => `UP ${u}`).sort();
  if (JSON.stringify([...gotUps].sort()) !== JSON.stringify(wantUps)) {
    throw new AssertError(`${label}: expected UPs [${wantUps.join(', ')}] (any order), got [${gotUps.join(', ') || 'none'}] (raw: ${fmt(evs)})`);
  }
}
async function probeKeyStep(fn, expected, { waitMs = 500, label } = {}) {
  const m = probe.mark();
  await fn();
  await probe.waitFor((all) => all.slice(m).some((e) => e.kind !== 'MOUSE_MOVE'), 3000, { settle: 0 });
  await sleep(waitMs);
  const evs = probe.since(m);
  expectKeySeq(evs, expected, label);
  return evs;
}

// ---------------------------------------------------------------- session helpers
function attach(ws) {
  const s = { ws, msgs: [], binaries: [], texts: [], close: null };
  ws.on('text', (t) => { const o = { kind: 'text', at: now(), text: t, json: safeJson(t) }; s.msgs.push(o); s.texts.push(o); });
  ws.on('binary', (b) => { const o = { kind: 'binary', at: now(), binary: b }; s.msgs.push(o); s.binaries.push(o); });
  ws.on('close', (c) => { s.close = c; });
  ws.on('closeFrame', (c) => { s.closeFrame = c; });
  return s;
}
async function openWs(token, { headers = {}, query = true } = {}) {
  const q = query ? `/ws?token=${encodeURIComponent(token)}` : '/ws';
  const ws = new RawWs(`${WS_BASE}${q}`, { headers });
  const r = await ws.connect();
  return { ws, status: r.status, headers: r.headers, body: r.body, s: attach(ws) };
}
async function waitText(s, pred, timeoutMs = 5000, from = 0) {
  const t0 = now();
  for (;;) {
    const hit = s.texts.slice(from).find((m) => pred(m.json ?? m.text));
    if (hit) return hit;
    if (now() - t0 > timeoutMs) throw new AssertError(`timeout waiting for text message (${timeoutMs}ms); got: ${s.texts.slice(from).map((m) => m.text.slice(0, 120)).join(' | ')}`);
    await sleep(30);
  }
}
async function waitBinaries(s, n, timeoutMs = 8000) {
  const t0 = now();
  while (s.binaries.length < n) {
    if (now() - t0 > timeoutMs) throw new AssertError(`timeout waiting for ${n} binary frames (${timeoutMs}ms); got ${s.binaries.length}`);
    await sleep(25);
  }
  return s.binaries.slice(0, n);
}
async function waitClose(s, timeoutMs = 5000) {
  const t0 = now();
  while (!s.close && !s.closeFrame) {
    if (now() - t0 > timeoutMs) return null;
    await sleep(40);
  }
  return s.closeFrame ?? s.close;
}
async function handshakeAndWelcome(token, opts) {
  const r = await openWs(token, opts);
  assert(r.status === 101, `expected 101 upgrade, got HTTP ${r.status} ${r.body ?? ''}`);
  const w = await waitText(r.s, (j) => j && j.type === 'welcome', 4000);
  return { ...r, welcome: w.json };
}

// ---------------------------------------------------------------- frame parsing
function parseFrame(buf) {
  const f = { len: buf.length };
  assert(buf.length >= 10, `binary frame too short: ${buf.length}`);
  f.kind = buf[0];
  f.seq = buf.readUInt32BE(1);
  f.width = buf.readUInt16BE(5);
  f.height = buf.readUInt16BE(7);
  f.jpeg = buf.subarray(9);
  f.soi = f.jpeg[0] === 0xff && f.jpeg[1] === 0xd8;
  f.eoi = f.jpeg[f.jpeg.length - 2] === 0xff && f.jpeg[f.jpeg.length - 1] === 0xd9;
  // parse SOF for real JPEG dimensions
  let i = 2, dims = null;
  while (i + 9 < f.jpeg.length) {
    if (f.jpeg[i] !== 0xff) { i++; continue; }
    const marker = f.jpeg[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const segLen = f.jpeg.readUInt16BE(i + 2);
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      dims = { height: f.jpeg.readUInt16BE(i + 5), width: f.jpeg.readUInt16BE(i + 7), marker: marker.toString(16) };
      break;
    }
    if (marker === 0xda) break; // SOS before SOF: give up
    i += 2 + segLen;
  }
  f.jpegDims = dims;
  return f;
}
function checkFrame(f, label) {
  assert(f.kind === 0x01, `${label}: frame kind expected 0x01, got 0x${f.kind.toString(16)}`);
  assert(f.soi, `${label}: JPEG missing SOI (FF D8)`);
  assert(f.eoi, `${label}: JPEG missing EOI (FF D9)`);
  assert(f.jpegDims, `${label}: no SOF marker found in JPEG`);
  eq(f.width, f.jpegDims.width, `${label}: header width vs JPEG SOF width`);
  eq(f.height, f.jpegDims.height, `${label}: header height vs JPEG SOF height`);
  assert(f.width > 0 && f.height > 0, `${label}: zero dimensions`);
  assert(f.jpeg.length > 500, `${label}: JPEG suspiciously small (${f.jpeg.length} bytes)`);
}
function frameHeaderOk(buf, label) { return checkFrame(parseFrame(buf), label); }

// ================================================================ TESTS
// ---- Group A: hello / CORS / static
test('A', 'hello: GET /api/hello shape', async () => {
  const r = await httpReq(`${BASE}/api/hello`);
  eq(r.status, 200, 'status');
  assert((r.headers['content-type'] ?? '').includes('application/json'), `content-type: ${r.headers['content-type']}`);
  const j = r.json;
  assert(j && typeof j === 'object', `body not JSON object: ${r.text.slice(0, 200)}`);
  eq(j.service, 'riftdesk', 'service');
  assert(typeof j.version === 'string' && /^\d+\.\d+\.\d+/.test(j.version), `version: ${j.version}`);
  assert(typeof j.hostName === 'string' && j.hostName.length > 0, `hostName: ${j.hostName}`);
  eq(j.pairing, true, 'pairing');
  eq(j.pinLength, 6, 'pinLength');
  ctx.hello = j;
  return `version=${j.version} hostName=${j.hostName} pairing=${j.pairing} pinLength=${j.pinLength}`;
});

test('A', 'hello: CORS GET + OPTIONS preflight', async () => {
  const g = await httpReq(`${BASE}/api/hello`, { headers: { Origin: 'http://localhost' } });
  eq(g.headers['access-control-allow-origin'], '*', 'GET ACAO');
  for (const p of ['/api/hello', '/api/pair', '/api/status']) {
    const o = await httpReq(`${BASE}${p}`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,authorization' },
    });
    assert(o.status === 204 || o.status === 200, `OPTIONS ${p}: status ${o.status}`);
    eq(o.headers['access-control-allow-origin'], '*', `OPTIONS ${p} ACAO`);
    const methods = (o.headers['access-control-allow-methods'] ?? '').toUpperCase();
    for (const m of ['GET', 'POST', 'OPTIONS']) assert(methods.includes(m), `OPTIONS ${p}: allow-methods '${methods}' missing ${m}`);
    const allowHeaders = (o.headers['access-control-allow-headers'] ?? '').toLowerCase();
    for (const h of ['content-type', 'authorization']) assert(allowHeaders.includes(h), `OPTIONS ${p}: allow-headers '${allowHeaders}' missing ${h}`);
  }
  return 'GET ACAO=* ; OPTIONS preflight on hello/pair/status OK';
});

test('A', 'static webroot: index, SPA fallback, unknown /api is 404', async () => {
  const root = await httpReq(`${BASE}/`);
  eq(root.status, 200, 'GET / status');
  assert((root.headers['content-type'] ?? '').includes('text/html'), `GET / content-type: ${root.headers['content-type']}`);
  assert(/<html/i.test(root.text) && /<div id="root"|id="root"/.test(root.text), 'GET / does not look like the client index.html');
  const spa = await httpReq(`${BASE}/some/client/route`);
  eq(spa.status, 200, 'SPA fallback status');
  assert(spa.text === root.text, 'SPA fallback body differs from index.html');
  const api404 = await httpReq(`${BASE}/api/definitely-not-a-route`);
  assert(api404.status === 404, `unknown /api status expected 404, got ${api404.status}`);
  assert(!/<!doctype html/i.test(api404.text), 'unknown /api returned HTML (SPA fallback leaked into API)');
  // manifest + sw should be served when present
  const manifest = await httpReq(`${BASE}/manifest.webmanifest`);
  const sw = await httpReq(`${BASE}/sw.js`);
  return `index=${root.text.length}B, SPA fallback OK, /api/unknown=404, manifest=${manifest.status}, sw.js=${sw.status}`;
});

// ---- Group B: pairing
test('B', 'pair: malformed JSON -> 400 invalid_request', async () => {
  const r = await httpReq(`${BASE}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' });
  eq(r.status, 400, 'status');
  eq(r.json?.error, 'invalid_request', 'error code');
  return `400 ${r.json?.error}`;
});

test('B', 'pair: bad field shapes -> 400 (missing pin, wrong types, non-6-digit, long clientName)', async () => {
  const cases = [
    ['missing pin', { clientName: 'x' }],
    ['numeric pin', { pin: 246810, clientName: 'x' }],
    ['short pin', { pin: '12345', clientName: 'x' }],
    ['non-digit pin', { pin: '12ab56', clientName: 'x' }],
    ['clientName too long', { pin: PIN, clientName: 'x'.repeat(65) }],
    ['clientName wrong type', { pin: PIN, clientName: 42 }],
  ];
  // Isolated source IP so failures here cannot lock out the default 127.0.0.1 used by later tests.
  const ip = '127.0.0.11';
  const out = [];
  const mismatches = [];
  for (const [label, body] of cases) {
    const r = await httpReq(`${BASE}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, localAddress: ip });
    if (r.status !== 400 || r.json?.error !== 'invalid_request') {
      mismatches.push(`${label}: expected 400 invalid_request, got ${r.status} ${r.text.slice(0, 160)}`);
    } else {
      out.push(`${label}=400`);
    }
  }
  if (mismatches.length) throw new AssertError(mismatches.join('; '));
  return out.join(', ');
});

test('B', 'pair: empty clientName falls back, 1-64 chars accepted (no 400)', async () => {
  // Do not pair successfully here (would consume/rotate PIN); just check validation boundaries via wrong PIN.
  const wrong = PIN === '000000' ? '000001' : '000000';
  // Isolated source IP: these are deliberate 401 failures and must not consume the default 127.0.0.1 failure budget.
  const ip = '127.0.0.12';
  const r1 = await pair(wrong, '', { localAddress: ip });
  assert(r1.status === 401, `empty clientName + wrong pin: expected 401 invalid_pin, got ${r1.status} ${r1.text.slice(0, 120)}`);
  const r2 = await pair(wrong, 'x'.repeat(64), { localAddress: ip });
  assert(r2.status === 401, `64-char clientName + wrong pin: expected 401, got ${r2.status} ${r2.text.slice(0, 120)}`);
  assert(r1.json?.error === 'invalid_pin', `empty clientName error code: ${r1.json?.error}`);
  return 'empty & 64-char clientName pass validation (401 invalid_pin, not 400)';
});

test('B', 'pair: wrong PIN -> 401 invalid_pin (2 failures)', async () => {
  const wrong = PIN === '000000' ? '000001' : '000000';
  // Isolated source IP: 2 deliberate failures must not count against the default 127.0.0.1 used by later tests.
  const ip = '127.0.0.13';
  const r = await pair(wrong, 'QA wrong-pin', { localAddress: ip });
  eq(r.status, 401, 'status');
  eq(r.json?.error, 'invalid_pin', 'error');
  assert(typeof r.json?.message === 'string' && r.json.message.length > 0, 'missing message');
  const r2 = await pair(wrong, 'QA wrong-pin', { localAddress: ip });
  eq(r2.status, 401, 'status (2nd)');
  return '401 invalid_pin x2';
});

test('B', 'pair: success -> 200 token (43-char base64url), hostName, version', async () => {
  const r = await pair(PIN, 'QA Harness');
  eq(r.status, 200, `status (body: ${r.text.slice(0, 200)})`);
  const j = r.json;
  assert(/^[A-Za-z0-9_-]{43}$/.test(j.token ?? ''), `token not 43-char base64url: ${String(j.token).slice(0, 12)}... len=${j.token?.length}`);
  assert(j.hostName === ctx.hello.hostName, `hostName mismatch: ${j.hostName}`);
  assert(j.version === ctx.hello.version, `version mismatch: ${j.version}`);
  assert(j.token !== ctx.hello.hostName && j.token.length === 43, 'token shape');
  ctx.tokens.push(j.token);
  ctx.freshTokens.push(j.token);
  return `token len=43, hostName=${j.hostName}, version=${j.version}`;
});

test('B', 'pair: wrong PIN right after success -> old PIN rejected when rotating', async () => {
  if (!EXPECT_ROTATION) return { skip: 'fixed PIN host (--expect-rotation not set)' };
  // The successful pairing above must have rotated the PIN. Old PIN must now be rejected.
  // Note: this consumes 1 failed attempt from 127.0.0.1, which the harness keeps under 5.
  const r = await pair(PIN, 'QA old-pin');
  eq(r.status, 401, `old PIN after successful pair: status (body ${r.text.slice(0, 120)})`);
  eq(r.json?.error, 'invalid_pin', 'error');
  return 'old PIN rejected after successful pair (rotation on success confirmed)';
});

test('B', 'pair: per-IP lockout after 5 failures -> 429 rate_limited + retryAfterSeconds', async () => {
  const ip = '127.0.0.3';
  const wrong = PIN === '000000' ? '000001' : '000000';
  const statuses = [];
  for (let i = 0; i < 5; i++) {
    const r = await pair(wrong, 'QA lockout', { localAddress: ip });
    statuses.push(r.status);
    if (r.status !== 401) throw new AssertError(`failure #${i + 1} from ${ip}: expected 401, got ${r.status} ${r.text.slice(0, 120)}`);
  }
  const blocked = await pair(PIN, 'QA lockout-correct', { localAddress: ip });
  eq(blocked.status, 429, `6th attempt (correct PIN) from locked IP: status (body ${blocked.text.slice(0, 160)})`);
  eq(blocked.json?.error, 'rate_limited', 'error code');
  const ras = blocked.json?.retryAfterSeconds;
  assert(typeof ras === 'number' && ras > 0 && ras <= 60, `retryAfterSeconds: ${JSON.stringify(ras)}`);
  assert(typeof blocked.json?.message === 'string' && blocked.json.message.length > 0, 'missing message');
  ctx.lockoutIp = ip;
  ctx.lockoutUntil = now() + ras * 1000;
  return `5x401 then 429 rate_limited, retryAfterSeconds=${ras}`;
});

test('B', 'pair: lockout is per-IP (another IP can still pair)', async () => {
  const r = await pair(PIN, 'QA other-ip', { localAddress: '127.0.0.5' });
  eq(r.status, 200, `pair from 127.0.0.5 while 127.0.0.3 locked: status ${r.status} ${r.text.slice(0, 120)}`);
  assert(/^[A-Za-z0-9_-]{43}$/.test(r.json.token), 'token shape');
  ctx.tokens.push(r.json.token);
  ctx.freshTokens.push(r.json.token);
  return '127.0.0.5 paired while 127.0.0.3 is locked out';
});

test('B', 'pair: successful pair clears the per-IP failure counter', async () => {
  const ip = '127.0.0.4';
  const wrong = PIN === '000000' ? '000001' : '000000';
  // 4 failures, then success (clears), then 4 more failures must still be 401, not 429.
  for (let i = 0; i < 4; i++) {
    const r = await pair(wrong, 'QA clear-counter', { localAddress: ip });
    eq(r.status, 401, `pre-success failure #${i + 1}: status`);
  }
  const ok = await pair(PIN, 'QA clear-counter', { localAddress: ip });
  eq(ok.status, 200, `success after 4 failures: status ${ok.status} ${ok.text.slice(0, 120)}`);
  ctx.tokens.push(ok.json.token);
  ctx.freshTokens.push(ok.json.token);
  for (let i = 0; i < 4; i++) {
    const r = await pair(wrong, 'QA clear-counter', { localAddress: ip });
    eq(r.status, 401, `post-success failure #${i + 1}: expected 401 (counter cleared), got ${r.status}`);
  }
  const ok2 = await pair(PIN, 'QA clear-counter', { localAddress: ip });
  eq(ok2.status, 200, `second success after 4 more failures: status ${ok2.status} ${ok2.text.slice(0, 120)}`);
  ctx.tokens.push(ok2.json.token);
  ctx.freshTokens.push(ok2.json.token);
  return '4 fails -> success -> 4 fails (401, not 429) -> success: counter cleared';
});

test('B', 'pair: lockout expires after retryAfterSeconds', async () => {
  if (!SLOW || !ctx.lockoutIp) return { skip: 'needs --slow (waits ~60s)' };
  const wait = Math.max(0, ctx.lockoutUntil - now()) + 1500;
  await sleep(wait);
  const r = await pair(PIN, 'QA lockout-expired', { localAddress: ctx.lockoutIp });
  eq(r.status, 200, `pair from ${ctx.lockoutIp} after lockout expiry: status ${r.status} ${r.text.slice(0, 120)}`);
  ctx.tokens.push(r.json.token);
  ctx.freshTokens.push(r.json.token);
  return `lockout expired after ~${Math.round(wait / 1000)}s wait -> 200`;
});

test('B', 'pair: 10-token cap, 11th evicts oldest', async () => {
  const issued = [];
  for (let i = 0; i < 11; i++) {
    const r = await pair(PIN, `QA cap-${i}`);
    eq(r.status, 200, `pair #${i + 1} for cap test: status ${r.status} ${r.text.slice(0, 120)}`);
    issued.push(r.json.token);
  }
  assert(new Set(issued).size === 11, 'tokens are not unique');
  const st = [];
  for (let i = 0; i < 11; i++) st.push((await statusOf(issued[i])).status);
  eq(st[0], 401, `oldest of 11 tokens should be evicted (statuses: ${st.join(',')})`);
  for (let i = 1; i < 11; i++) eq(st[i], 200, `token #${i + 1} of 11 should be valid (statuses: ${st.join(',')})`);
  // tokens issued before this test must all be evicted now
  let oldValid = 0;
  for (const t of ctx.tokens.slice(0, -11)) if ((await statusOf(t)).status === 200) oldValid++;
  eq(oldValid, 0, 'pre-cap tokens still valid after 11 new pairings');
  ctx.tokens = issued.slice(1); // the 10 live tokens
  ctx.freshTokens = ctx.tokens.slice();
  ctx.capTokens = issued;
  return '11 pairings -> oldest evicted (401), tokens #2..#11 valid (200), pre-cap tokens evicted';
});

// ---- Group C: auth on status / ws
test('C', 'status: valid token -> 200 with display + inputEnabled', async () => {
  const token = ctx.tokens[ctx.tokens.length - 1];
  assert(token, 'no token available');
  const r = await statusOf(token);
  eq(r.status, 200, `status (body ${r.text.slice(0, 160)})`);
  const j = r.json;
  assert(j.hostName === ctx.hello.hostName, `hostName: ${j.hostName}`);
  assert(j.version === ctx.hello.version, `version: ${j.version}`);
  assert(j.display && Number.isInteger(j.display.width) && j.display.width > 0 && Number.isInteger(j.display.height) && j.display.height > 0, `display: ${JSON.stringify(j.display)}`);
  eq(typeof j.inputEnabled, 'boolean', 'inputEnabled type');
  ctx.display = j.display;
  return `display=${j.display.width}x${j.display.height} inputEnabled=${j.inputEnabled}`;
});

test('C', 'status: invalid / missing token -> 401 unauthorized', async () => {
  const bad = await statusOf('A'.repeat(43));
  eq(bad.status, 401, `invalid token status (body ${bad.text.slice(0, 120)})`);
  eq(bad.json?.error, 'unauthorized', 'invalid token error');
  const missing = await httpReq(`${BASE}/api/status`);
  eq(missing.status, 401, `missing token status`);
  eq(missing.json?.error, 'unauthorized', 'missing token error');
  const malformed = await httpReq(`${BASE}/api/status?token=${encodeURIComponent('not a token!!')}`);
  eq(malformed.status, 401, 'malformed token status');
  return 'garbage token=401, missing=401, malformed=401';
});

test('C', 'ws: invalid / missing / malformed token -> HTTP 401 at upgrade', async () => {
  for (const [label, q] of [['garbage', '/ws?token=' + 'B'.repeat(43)], ['missing', '/ws'], ['malformed', '/ws?token=' + encodeURIComponent('x y!')]]) {
    const ws = new RawWs(`${WS_BASE}${q}`);
    const r = await ws.connect();
    eq(r.status, 401, `${label} token upgrade status`);
    try { ws.destroy(); } catch {}
  }
  return '3 rejected upgrades -> HTTP 401';
});

test('C', 'ws: valid query token -> 101 + welcome shape', async () => {
  const token = ctx.tokens[ctx.tokens.length - 1];
  const { ws, s, welcome } = await handshakeAndWelcome(token);
  ctx.mainSession = { ws, s };
  eq(welcome.type, 'welcome', 'first message type');
  assert(s.msgs[0]?.kind === 'text', 'first message is not text');
  assert(welcome.hostName === ctx.hello.hostName, `welcome.hostName: ${welcome.hostName}`);
  assert(welcome.version === ctx.hello.version, `welcome.version: ${welcome.version}`);
  assert(welcome.display && welcome.display.width > 0 && welcome.display.height > 0, `welcome.display: ${JSON.stringify(welcome.display)}`);
  eq(welcome.display.width, ctx.display.width, 'welcome display width vs status');
  eq(welcome.display.height, ctx.display.height, 'welcome display height vs status');
  assert(welcome.stream && Number.isInteger(welcome.stream.fps) && welcome.stream.fps >= 2 && welcome.stream.fps <= 30, `welcome.stream.fps: ${JSON.stringify(welcome.stream)}`);
  assert(welcome.stream && Number.isInteger(welcome.stream.quality) && welcome.stream.quality >= 20 && welcome.stream.quality <= 95, `welcome.stream.quality: ${JSON.stringify(welcome.stream)}`);
  eq(typeof welcome.inputEnabled, 'boolean', 'welcome.inputEnabled type');
  assert(typeof welcome.clientId === 'string' && welcome.clientId.length > 0, `welcome.clientId: ${welcome.clientId}`);
  ctx.welcome = welcome;
  return `display=${welcome.display.width}x${welcome.display.height} stream=${welcome.stream.fps}fps/q${welcome.stream.quality} inputEnabled=${welcome.inputEnabled} clientId=${welcome.clientId}`;
});

test('C', 'ws: Authorization: Bearer token accepted (no query token)', async () => {
  const token = ctx.tokens[ctx.tokens.length - 1];
  const { ws, s, welcome } = await handshakeAndWelcome(token, { query: false, headers: { Authorization: `Bearer ${token}` } });
  eq(welcome.type, 'welcome', 'welcome type');
  await ws.close(1000, 'qa done');
  return `101 + welcome via Authorization header`;
});

// ---- Group D: frames + ack + messaging
test('D', 'frames: first frame header/JPEG valid (kind 0x01, seq 1, dims match SOF)', async () => {
  const { ws, s } = ctx.mainSession;
  const [entry] = await waitBinaries(s, 1, 8000);
  const f = parseFrame(entry.binary);
  checkFrame(f, 'frame #1');
  eq(f.seq, 1, 'first frame seq');
  ctx.frame1 = { f, at: entry.at };
  return `seq=1 kind=0x01 ${f.width}x${f.height} jpeg=${f.jpeg.length}B SOI+EOI, SOF dims match`;
});

test('D', 'frames: ack flow — no second frame before ack, next frame after ack, seq increases', async () => {
  const { ws, s } = ctx.mainSession;
  if (!ctx.frame1) return { skip: 'no initial frame (frames test #1 failed)' };
  const n0 = s.binaries.length; // 1
  await sleep(750);
  eq(s.binaries.length, n0, `host sent a frame before ack (unacked frames: ${s.binaries.length - n0})`);
  const tAck = now();
  ws.sendJson({ type: 'ack', seq: ctx.frame1.f.seq });
  const all2 = await waitBinaries(s, n0 + 1, 4000);
  const entry2 = all2[n0];
  const f2 = parseFrame(entry2.binary);
  checkFrame(f2, 'frame #2');
  assert(f2.seq > ctx.frame1.f.seq, `seq not increasing: ${ctx.frame1.f.seq} -> ${f2.seq}`);
  const dt = s.binaries[n0].at - tAck;
  ctx.frame2 = { f: f2, at: s.binaries[n0].at };
  return `no frame in 750ms without ack; ack -> frame seq=${f2.seq} in ${dt}ms`;
});

test('D', 'frames: ack every frame, 8 more frames, seq strictly increasing', async () => {
  const { ws, s } = ctx.mainSession;
  if (!ctx.frame1) return { skip: 'no initial frame (frames test #1 failed)' };
  const intervals = [];
  for (let i = 0; i < 8; i++) {
    const idx = s.binaries.length - 1;
    const cur = parseFrame(s.binaries[idx].binary);
    ws.sendJson({ type: 'ack', seq: cur.seq });
    const before = s.binaries.length;
    await waitBinaries(s, before + 1, 4000);
    intervals.push(s.binaries[before].at - s.binaries[before - 1].at);
    const next = parseFrame(s.binaries[before].binary);
    assert(next.seq > cur.seq, `seq not strictly increasing: ${cur.seq} -> ${next.seq}`);
    checkFrame(next, `frame after ack ${cur.seq}`);
  }
  ctx.ackIntervals = intervals;
  const avg = Math.round(intervals.reduce((a, b) => a + b, 0) / intervals.length);
  return `8 frames acked; inter-frame avg=${avg}ms (min=${Math.min(...intervals)}, max=${Math.max(...intervals)})`;
});

test('D', 'frames: without ack, host still sends next frame after ~1000ms (1 fps fallback)', async () => {
  const { ws, s } = ctx.mainSession;
  if (!ctx.frame1) return { skip: 'no initial frame (frames test #1 failed)' };
  const before = s.binaries.length;
  const last = s.binaries.length > 0 ? parseFrame(s.binaries[before - 1].binary) : ctx.frame1.f;
  const t0 = now();
  try {
    await waitBinaries(s, before + 1, 3500);
  } catch (e) {
    return { warn: `no fallback frame within 3.5s after seq=${last.seq} without ack (spec says "may"; client must ack anyway)` };
  }
  const dt = s.binaries[before].at - t0;
  const next = parseFrame(s.binaries[before].binary);
  // ack it so the stream continues cleanly
  ws.sendJson({ type: 'ack', seq: next.seq });
  return { warn: null, info: `unacked fallback frame seq=${next.seq} after ${dt}ms (expected ~1000ms)` };
});

test('D', 'messages: ping -> pong echoes t', async () => {
  const { ws, s } = ctx.mainSession;
  const t = 1730000000123 + 7;
  const from = s.texts.length;
  ws.sendJson({ type: 'ping', t });
  const p = await waitText(s, (j) => j && j.type === 'pong', 3000, from);
  eq(p.json.t, t, 'pong.t');
  return `pong echoes t=${p.json.t} (${p.at - Date.now() + 3000}ms window)`;
});

test('D', 'messages: unknown type ignored, connection stays open', async () => {
  const { ws, s } = ctx.mainSession;
  const before = s.texts.length;
  ws.sendJson({ type: 'qa-unknown-type-xyz', foo: 1 });
  await sleep(300);
  const errs = s.texts.slice(before).filter((m) => m.json?.type === 'error');
  eq(errs.length, 0, `unknown type produced error messages: ${errs.map((m) => m.text).join(' | ')}`);
  ws.sendJson({ type: 'ping', t: 42 });
  await waitText(s, (j) => j && j.type === 'pong' && j.t === 42, 3000, before);
  return 'no error, still responsive';
});

test('D', 'messages: malformed JSON -> error(bad_message), connection stays open', async () => {
  const { ws, s } = ctx.mainSession;
  const before = s.texts.length;
  ws.sendText('{this is not json');
  const e = await waitText(s, (j) => j && j.type === 'error', 3000, before).catch(() => null);
  assert(e, `no error message for malformed JSON; got: ${s.texts.slice(before).map((m) => m.text).join(' | ')}`);
  assert(e.json.code === 'bad_message', `error code: ${e.json.code} (${e.text})`);
  ws.sendJson({ type: 'ping', t: 43 });
  await waitText(s, (j) => j && j.type === 'pong' && j.t === 43, 3000, before);
  return `error code=${e.json.code}, still open`;
});

test('D', 'messages: oversized text (>16KiB) -> error, connection stays open', async () => {
  const { ws, s } = ctx.mainSession;
  const before = s.texts.length;
  const big = JSON.stringify({ type: 'ping', t: 44, pad: 'x'.repeat(17 * 1024) });
  ws.sendText(big);
  const e = await waitText(s, (j) => j && j.type === 'error', 3000, before).catch(() => null);
  assert(e, `no error message for oversized text; got: ${s.texts.slice(before).map((m) => m.text.slice(0, 80)).join(' | ')}`);
  ws.sendJson({ type: 'ping', t: 45 });
  await waitText(s, (j) => j && j.type === 'pong' && j.t === 45, 3000, before);
  return `error=${e.json.code ?? e.json.message}, still open`;
});

test('D', 'messages: fragmented text frame (2 fragments) is reassembled', async () => {
  const { ws, s } = ctx.mainSession;
  const before = s.texts.length;
  ws.sendFragmentedText(JSON.stringify({ type: 'ping', t: 46 }), 3);
  await waitText(s, (j) => j && j.type === 'pong' && j.t === 46, 3000, before);
  return 'fragmented ping reassembled -> pong t=46';
});

test('D', 'messages: unknown fields ignored (ping with extra fields still pongs)', async () => {
  const { ws, s } = ctx.mainSession;
  const before = s.texts.length;
  ws.sendJson({ type: 'ping', t: 47, extra: { nested: true }, source: 'x'.repeat(200) });
  await waitText(s, (j) => j && j.type === 'pong' && j.t === 47, 3000, before);
  return 'pong t=47';
});

// ---- Group E: input semantics (observed through InputProbe --watch)
if (!SKIP_INPUT) {
  test('E', 'input: key down/up KeyW', async () => {
    const { ws } = ctx.mainSession;
    await probeKeyStep(async () => {
      ws.sendJson({ type: 'key', action: 'down', code: 'KeyW', source: 'kbd' });
      await sleep(350);
      ws.sendJson({ type: 'key', action: 'up', code: 'KeyW', source: 'kbd' });
    }, ['DOWN W', 'UP W'], { label: 'KeyW down/up' });
    return 'probe: DOWN W, UP W';
  });

  test('E', 'input: simultaneous holds W+ShiftLeft+Space (3 downs, no early up, 3 ups)', async () => {
    const { ws } = ctx.mainSession;
    const m = probe.mark();
    ws.sendJson({ type: 'key', action: 'down', code: 'KeyW', source: 'kbd' });
    await sleep(250);
    ws.sendJson({ type: 'key', action: 'down', code: 'ShiftLeft', source: 'kbd' });
    await sleep(250);
    ws.sendJson({ type: 'key', action: 'down', code: 'Space', source: 'kbd' });
    await sleep(500);
    const held = probe.since(m);
    expectKeySeq(held, ['DOWN W', 'DOWN Shift', 'DOWN Space'], 'while held');
    ws.sendJson({ type: 'key', action: 'up', code: 'Space', source: 'kbd' });
    await sleep(200);
    ws.sendJson({ type: 'key', action: 'up', code: 'KeyW', source: 'kbd' });
    await sleep(200);
    ws.sendJson({ type: 'key', action: 'up', code: 'ShiftLeft', source: 'kbd' });
    await sleep(400);
    expectKeys(probe.since(m), ['W', 'Shift', 'Space'], ['Space', 'W', 'Shift'], 'held + released');
    return 'probe: DOWN W, DOWN Shift, DOWN Space held together; UP Space, UP W, UP Shift';
  });

  test('E', 'input: duplicate down is a no-op (no auto-repeat, single physical down)', async () => {
    const { ws } = ctx.mainSession;
    await probeKeyStep(async () => {
      ws.sendJson({ type: 'key', action: 'down', code: 'KeyA', source: 'kbd' });
      await sleep(120);
      ws.sendJson({ type: 'key', action: 'down', code: 'KeyA', source: 'kbd' });
      await sleep(120);
      ws.sendJson({ type: 'key', action: 'down', code: 'KeyA', source: 'kbd' });
      await sleep(250);
      ws.sendJson({ type: 'key', action: 'up', code: 'KeyA', source: 'kbd' });
    }, ['DOWN A', 'UP A'], { label: 'duplicate down' });
    return 'probe: exactly one DOWN A and one UP A for 3 downs + 1 up';
  });

  test('E', 'input: multi-source refcount (two sources hold KeyA; up from one keeps it held)', async () => {
    const { ws } = ctx.mainSession;
    const m = probe.mark();
    ws.sendJson({ type: 'key', action: 'down', code: 'KeyA', source: 'pad:a:1' });
    await sleep(200);
    ws.sendJson({ type: 'key', action: 'down', code: 'KeyA', source: 'kbd' });
    await sleep(350);
    expectKeySeq(probe.since(m), ['DOWN A'], 'after 2 sources down');
    ws.sendJson({ type: 'key', action: 'up', code: 'KeyA', source: 'pad:a:1' });
    await sleep(350);
    expectKeySeq(probe.since(m), ['DOWN A'], 'after first source up (must stay held)');
    ws.sendJson({ type: 'key', action: 'up', code: 'KeyA', source: 'kbd' });
    await sleep(350);
    expectKeySeq(probe.since(m), ['DOWN A', 'UP A'], 'after last source up');
    // up for a source that never held the key is a no-op
    ws.sendJson({ type: 'key', action: 'up', code: 'KeyA', source: 'ghost' });
    await sleep(250);
    expectKeySeq(probe.since(m), ['DOWN A', 'UP A'], 'stray up no-op');
    return 'probe: 1 DOWN for 2 sources; no UP on first release; 1 UP on last; stray up no-op';
  });

  test('E', 'input: releaseAll releases every held key and keeps connection open', async () => {
    const { ws } = ctx.mainSession;
    const m = probe.mark();
    ws.sendJson({ type: 'key', action: 'down', code: 'KeyW', source: 'pad:w:1' });
    ws.sendJson({ type: 'key', action: 'down', code: 'ShiftLeft', source: 'pad:shift:2' });
    ws.sendJson({ type: 'key', action: 'down', code: 'Space', source: 'pad:space:3' });
    await sleep(450);
    expectKeySeq(probe.since(m), ['DOWN W', 'DOWN Shift', 'DOWN Space'], 'held');
    ws.sendJson({ type: 'releaseAll' });
    await sleep(450);
    const evs = probe.since(m);
    expectKeys(evs, ['W', 'Shift', 'Space'], ['W', 'Shift', 'Space'], 'after releaseAll');
    ws.sendJson({ type: 'ping', t: 1001 });
    await waitText(ctx.mainSession.s, (j) => j && j.type === 'pong' && j.t === 1001, 2500);
    return 'probe: 3 DOWN -> releaseAll -> 3 UP; ping/pong still works (socket open)';
  });

  test('E', 'input: mouse relative moveRel dx=-14 dy=3 observed as cursor motion', async () => {
    const { ws } = ctx.mainSession;
    const m = probe.mark();
    ws.sendJson({ type: 'mouse', action: 'moveRel', dx: -14, dy: 3 });
    await sleep(700);
    const evs = probe.since(m).filter((e) => e.kind === 'MOUSE_MOVE');
    const total = evs.reduce((a, e) => ({ dx: a.dx + e.dx, dy: a.dy + e.dy }), { dx: 0, dy: 0 });
    if (evs.length === 0) throw new AssertError('probe logged no MOUSE_MOVE events after moveRel (probe may only log while a mouse button is held)');
    assert(Math.abs(total.dx - -14) <= 3 && Math.abs(total.dy - 3) <= 3, `probe total cursor delta expected ~(-14,+3), got (${total.dx},${total.dy}) over ${evs.length} MOUSE_MOVE events`);
    return `probe total delta (${total.dx},${total.dy}) over ${evs.length} events for dx=-14 dy=3`;
  });

  test('E', 'input: moveRel clamp ±2048 per message', async () => {
    const { ws } = ctx.mainSession;
    const m = probe.mark();
    ws.sendJson({ type: 'mouse', action: 'moveRel', dx: 99999, dy: -99999 });
    await sleep(800);
    const evs = probe.since(m).filter((e) => e.kind === 'MOUSE_MOVE');
    const total = evs.reduce((a, e) => ({ dx: a.dx + e.dx, dy: a.dy + e.dy }), { dx: 0, dy: 0 });
    if (evs.length === 0) throw new AssertError('probe logged no MOUSE_MOVE events after clamped moveRel');
    assert(Math.abs(total.dx) <= 2100 && Math.abs(total.dy) <= 2100, `cursor delta not clamped to ±2048: (${total.dx},${total.dy})`);
    assert(Math.abs(total.dx) > 1500 || Math.abs(total.dy) > 1500, `cursor delta far below clamp; expected ~2048: (${total.dx},${total.dy})`);
    return `probe total delta (${total.dx},${total.dy}) for dx=dy=±99999 (clamped to ±2048)`;
  });

  test('E', 'input: mouse buttons left/right/middle down/up', async () => {
    const { ws } = ctx.mainSession;
    for (const [button, name] of [['left', 'LMB'], ['right', 'RMB'], ['middle', 'MMB']]) {
      await probeKeyStep(async () => {
        ws.sendJson({ type: 'mouse', action: 'down', button, source: 'pad:fire:9' });
        await sleep(250);
        ws.sendJson({ type: 'mouse', action: 'up', button, source: 'pad:fire:9' });
      }, [`DOWN ${name}`, `UP ${name}`], { label: `mouse ${button}` });
    }
    return 'probe: DOWN/UP LMB, RMB, MMB';
  });

  test('E', 'input: unknown key code ignored, connection stays healthy', async () => {
    const { ws, s } = ctx.mainSession;
    const m = probe.mark();
    const before = s.texts.length;
    ws.sendJson({ type: 'key', action: 'down', code: 'KeyDefinitelyNotReal', source: 'kbd' });
    ws.sendJson({ type: 'key', action: 'up', code: 'KeyDefinitelyNotReal', source: 'kbd' });
    await sleep(450);
    const evs = probe.since(m).filter((e) => e.kind !== 'MOUSE_MOVE');
    eq(evs.length, 0, `unknown key produced physical events: ${fmt(evs)}`);
    const errs = s.texts.slice(before).filter((x) => x.json?.type === 'error');
    // optional error allowed; must not close
    ws.sendJson({ type: 'ping', t: 1002 });
    await waitText(s, (j) => j && j.type === 'pong' && j.t === 1002, 2500, before);
    return `no physical events; ${errs.length} optional error message(s); socket alive`;
  });

  test('E', 'input: graceful socket close releases held W+Shift+Space', async () => {
    const token = ctx.tokens[ctx.tokens.length - 1];
    const { ws } = await handshakeAndWelcome(token);
    const m = probe.mark();
    ws.sendJson({ type: 'key', action: 'down', code: 'KeyW', source: 'kbd' });
    ws.sendJson({ type: 'key', action: 'down', code: 'ShiftLeft', source: 'kbd' });
    ws.sendJson({ type: 'key', action: 'down', code: 'Space', source: 'kbd' });
    await sleep(450);
    expectKeySeq(probe.since(m), ['DOWN W', 'DOWN Shift', 'DOWN Space'], 'held before close');
    await ws.close(1000, 'qa closing');
    await probe.waitFor((all) => all.slice(m).filter((e) => e.kind === 'UP').length >= 3, 3000, { settle: 350 });
    expectKeys(probe.since(m), ['W', 'Shift', 'Space'], ['W', 'Shift', 'Space'], 'after close');
    return 'probe: 3 DOWN, then 3 UP on graceful WS close (1000)';
  });

  test('E', 'input: abrupt TCP abort releases held W+Shift+Space (no close frame)', async () => {
    const token = ctx.tokens[ctx.tokens.length - 1];
    const { ws } = await handshakeAndWelcome(token);
    const m = probe.mark();
    ws.sendJson({ type: 'key', action: 'down', code: 'KeyW', source: 'kbd' });
    ws.sendJson({ type: 'key', action: 'down', code: 'ShiftLeft', source: 'kbd' });
    ws.sendJson({ type: 'key', action: 'down', code: 'Space', source: 'kbd' });
    await sleep(450);
    expectKeySeq(probe.since(m), ['DOWN W', 'DOWN Shift', 'DOWN Space'], 'held before abort');
    const t0 = now();
    ws.destroy();
    await probe.waitFor((all) => all.slice(m).filter((e) => e.kind === 'UP').length >= 3, 3000, { settle: 350 });
    expectKeys(probe.since(m), ['W', 'Shift', 'Space'], ['W', 'Shift', 'Space'], 'after abort');
    return 'probe: 3 DOWN, then 3 UP within ~1s after raw TCP destroy';
  });

  test('E', 'input: closing one client does not release a key another client still holds', async () => {
    const token = ctx.tokens[ctx.tokens.length - 1];
    const a = await handshakeAndWelcome(token);
    const b = await handshakeAndWelcome(token);
    const m = probe.mark();
    a.ws.sendJson({ type: 'key', action: 'down', code: 'KeyA', source: 'kbd' });
    await sleep(250);
    b.ws.sendJson({ type: 'key', action: 'down', code: 'KeyA', source: 'kbd' });
    await sleep(350);
    expectKeySeq(probe.since(m), ['DOWN A'], 'both clients hold A');
    await a.ws.close(1000, 'qa A closes');
    await sleep(500);
    expectKeySeq(probe.since(m), ['DOWN A'], 'A closed; B still holds KeyA (must not release)');
    b.ws.sendJson({ type: 'releaseAll' });
    await sleep(450);
    expectKeys(probe.since(m), ['A'], ['A'], 'B releaseAll');
    await b.ws.close(1000, 'qa B closes');
    return 'probe: A closed -> no UP (B still owns KeyA); B releaseAll -> single UP A';
  });
}

// ---- Group F: heartbeat / watchdog (slow)
test('F', 'heartbeat: silent socket gets closed with 4408 after ~25s', async () => {
  if (!SLOW) return { skip: 'needs --slow (waits ~25s)' };
  const token = ctx.tokens[ctx.tokens.length - 1];
  const { ws, s } = await handshakeAndWelcome(token);
  const t0 = now();
  const c = await waitClose(s, 32000);
  assert(c, 'socket was not closed within 32s of silence (expected 4408 after ~25s)');
  const dt = now() - t0;
  eq(c.code, 4408, `close code (reason: ${c.reason})`);
  assert(dt >= 20000 && dt <= 31000, `close timing ${dt}ms outside expected ~25s window`);
  return `closed with ${c.code} after ${Math.round(dt / 1000)}s of silence`;
});

test('F', 'heartbeat: ping every 4s keeps socket alive >28s and pongs echo t', async () => {
  if (!SLOW) return { skip: 'needs --slow (waits ~28s)' };
  const token = ctx.tokens[ctx.tokens.length - 1];
  const { ws, s } = await handshakeAndWelcome(token);
  const t0 = now();
  let n = 0;
  while (now() - t0 < 28000) {
    const t = 5000 + n;
    ws.sendJson({ type: 'ping', t });
    await waitText(s, (j) => j && j.type === 'pong' && j.t === t, 2500);
    n++;
    await sleep(4000);
  }
  assert(!s.close && !s.closeFrame, `socket closed despite pings: ${JSON.stringify(s.close ?? s.closeFrame)}`);
  const rtts = [];
  ws.sendJson({ type: 'ping', t: 9999 });
  const before = now();
  await waitText(s, (j) => j && j.type === 'pong' && j.t === 9999, 2500);
  rtts.push(now() - before);
  await ws.close(1000, 'qa done');
  return `${n} pings over 28s, all ponged, socket stayed open; last RTT ~${rtts[0]}ms`;
});

// ---- Group G: security / persistence / logs
test('G', 'security: state.json stores only SHA-256 token hashes, never raw tokens or PIN', async () => {
  if (!DATA_DIR) return { skip: 'needs --data-dir' };
  const p = path.join(DATA_DIR, 'state.json');
  assert(fs.existsSync(p), `state.json not found at ${p}`);
  const raw = fs.readFileSync(p, 'utf8');
  const j = JSON.parse(raw);
  const token = ctx.tokens[ctx.tokens.length - 1];
  assert(token && !raw.includes(token), 'raw token found in state.json');
  assert(!raw.includes(PIN), 'PIN found in state.json');
  const sha = (s) => crypto.createHash('sha256').update(s).digest();
  const b64 = sha(token).toString('base64');
  const b64url = sha(token).toString('base64url');
  const hex = sha(token).toString('hex');
  // Compare against parsed JSON string values, not the raw text: System.Text.Json escapes characters
  // such as '+' as '\u002B', so a raw substring check gives false negatives for base64 hashes.
  const parsedStrings = [];
  (function walk(v) {
    if (typeof v === 'string') parsedStrings.push(v);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x);
  })(j);
  assert(parsedStrings.includes(b64) || parsedStrings.includes(b64url) || parsedStrings.includes(hex),
    'SHA-256(token) not found in parsed state.json (expected a hash of the live token)');
  return `state.json: ${raw.length}B, no raw token, no PIN, SHA-256 hash of live token present`;
});

test('G', 'security: host log contains no raw token, no PIN, no "token=" query', async () => {
  if (!LOG_FILE) return { skip: 'needs --log-file' };
  if (!fs.existsSync(LOG_FILE)) return { skip: `log file not present: ${LOG_FILE}` };
  const log = fs.readFileSync(LOG_FILE, 'utf8');
  for (const t of [...ctx.tokens, ...(ctx.freshTokens ?? [])]) {
    if (t && log.includes(t)) throw new AssertError(`raw token leaked into host log (token prefix ${t.slice(0, 6)}...)`);
  }
  if (log.includes('token=')) throw new AssertError('log contains "token=" (token-bearing URL logged)');
  assert(!new RegExp(`pin["'\\s:=]+${PIN}`).test(log), 'PIN value found in host log');
  assert(!/\b(pin)\b\s*[:=]\s*["']?\d{6}/i.test(log), 'log line assigns a 6-digit pin');
  return `log ${log.length}B scanned: no raw token, no "token=", no PIN`;
});

// ---- Phase 2 (after host restart): token persistence
test('G', 'persistence: tokens issued before host restart still work (status + ws)', async () => {
  if (PHASE !== 'restart') return { skip: 'phase main (run with --phase restart after restarting the host on the same data dir)' };
  const token = arg('token', null) ?? state.tokens?.[state.tokens.length - 1] ?? null;
  assert(token, 'no token to test (--token <token> or state file with tokens)');
  const st = await statusOf(token);
  eq(st.status, 200, `status after restart: ${st.status} ${st.text.slice(0, 120)}`);
  const { ws, welcome } = await handshakeAndWelcome(token);
  eq(welcome.type, 'welcome', 'welcome after restart');
  await ws.close(1000, 'qa done');
  return 'token valid on /api/status and /ws after host restart';
});

// ---- Group H: host operator controls via the headless stdin console (requires --manage-host)
const HOSTCONTROL = !!MANAGE_HOST;
test('H', 'host pause: releases held keys, broadcasts input{enabled:false}, ignores new input, /api/status reflects it; resume restores input', async () => {
  if (!HOSTCONTROL) return { skip: 'needs --manage-host (headless stdin console)' };
  const token = ctx.tokens[ctx.tokens.length - 1];
  const a = await handshakeAndWelcome(token);
  const b = await handshakeAndWelcome(token);
  assert(a.welcome.inputEnabled === true, `precondition: welcome.inputEnabled should be true, got ${a.welcome.inputEnabled}`);
  const m = probe ? probe.mark() : 0;
  a.ws.sendJson({ type: 'key', action: 'down', code: 'KeyW', source: 'kbd' });
  a.ws.sendJson({ type: 'key', action: 'down', code: 'ShiftLeft', source: 'kbd' });
  a.ws.sendJson({ type: 'key', action: 'down', code: 'Space', source: 'kbd' });
  await sleep(450);
  if (probe) expectKeys(probe.since(m), ['W', 'Shift', 'Space'], [], 'held before pause');
  const fromA = a.s.texts.length, fromB = b.s.texts.length;
  hostCmd(CMD.pause);
  const msgA = await waitText(a.s, (j) => j && j.type === 'input', 4000, fromA).catch(() => null);
  assert(msgA, `session A received no {type:"input"} broadcast after "${CMD.pause}"`);
  eq(msgA.json.enabled, false, 'input.enabled');
  const msgB = await waitText(b.s, (j) => j && j.type === 'input', 4000, fromB).catch(() => null);
  assert(msgB && msgB.json.enabled === false, `session B did not receive input{enabled:false} (${msgB?.text})`);
  if (probe) {
    await probe.waitFor((all) => all.slice(m).filter((e) => e.kind === 'UP').length >= 3, 3000, { settle: 300 });
    expectKeys(probe.since(m), ['W', 'Shift', 'Space'], ['W', 'Shift', 'Space'], 'release on pause');
  }
  const st = await statusOf(token);
  eq(st.json?.inputEnabled, false, 'GET /api/status inputEnabled while paused');
  // further input ignored while paused
  const m2 = probe ? probe.mark() : 0;
  a.ws.sendJson({ type: 'key', action: 'down', code: 'KeyE', source: 'kbd' });
  a.ws.sendJson({ type: 'key', action: 'down', code: 'KeyR', source: 'kbd' });
  a.ws.sendJson({ type: 'mouse', action: 'moveRel', dx: 50, dy: 50 });
  a.ws.sendJson({ type: 'mouse', action: 'down', button: 'left', source: 'pad:x:1' });
  await sleep(500);
  if (probe) {
    const evs = probe.since(m2);
    eq(evs.length, 0, `input while paused produced physical events: ${fmt(evs)}`);
  }
  // releaseAll + ping still work while paused
  a.ws.sendJson({ type: 'releaseAll' });
  a.ws.sendJson({ type: 'ping', t: 7001 });
  await waitText(a.s, (j) => j && j.type === 'pong' && j.t === 7001, 2500);
  // resume
  const fromA2 = a.s.texts.length;
  hostCmd(CMD.resume);
  const msg2 = await waitText(a.s, (j) => j && j.type === 'input' && j.enabled === true, 4000, fromA2).catch(() => null);
  assert(msg2, `no input{enabled:true} broadcast after "${CMD.resume}"`);
  const st2 = await statusOf(token);
  eq(st2.json?.inputEnabled, true, 'GET /api/status inputEnabled after resume');
  const m3 = probe ? probe.mark() : 0;
  a.ws.sendJson({ type: 'key', action: 'down', code: 'KeyW', source: 'kbd' });
  await sleep(350);
  a.ws.sendJson({ type: 'key', action: 'up', code: 'KeyW', source: 'kbd' });
  await sleep(350);
  if (probe) expectKeys(probe.since(m3), ['W'], ['W'], 'input after resume');
  await a.ws.close(1000, 'done'); await b.ws.close(1000, 'done');
  return `pause: 3 held keys released, both sessions got input{enabled:false}, status inputEnabled=false, 4 input msgs ignored, releaseAll+ping OK; resume: enabled=true, KeyW works`;
});

test('H', 'host disconnect-all: closes every client, releases held keys, tokens stay valid, new connections work', async () => {
  if (!HOSTCONTROL) return { skip: 'needs --manage-host (headless stdin console)' };
  const token = ctx.tokens[ctx.tokens.length - 1];
  const a = await handshakeAndWelcome(token);
  const b = await handshakeAndWelcome(token);
  const m = probe ? probe.mark() : 0;
  a.ws.sendJson({ type: 'key', action: 'down', code: 'KeyA', source: 'kbd' });
  a.ws.sendJson({ type: 'key', action: 'down', code: 'ShiftLeft', source: 'kbd' });
  await sleep(450);
  if (probe) expectKeys(probe.since(m), ['A', 'Shift'], [], 'held before disconnect-all');
  hostCmd(CMD.disconnectAll);
  const ca = await waitClose(a.s, 5000);
  const cb = await waitClose(b.s, 5000);
  assert(ca && cb, `disconnect-all did not close both sockets (a=${JSON.stringify(ca)}, b=${JSON.stringify(cb)})`);
  for (const c of [ca, cb]) assert([1000, 1012].includes(c.code), `unexpected close code on disconnect-all: ${JSON.stringify(c)}`);
  if (probe) {
    await probe.waitFor((all) => all.slice(m).filter((e) => e.kind === 'UP').length >= 2, 3000, { settle: 300 });
    expectKeys(probe.since(m), ['A', 'Shift'], ['A', 'Shift'], 'release on disconnect-all');
  }
  const st = await statusOf(token);
  eq(st.status, 200, 'token valid after disconnect-all');
  const c = await handshakeAndWelcome(token);
  await c.ws.close(1000, 'done');
  return `both sockets closed (codes ${ca.code}/${cb.code}), held A+Shift released, token still valid, reconnect OK`;
});

test('H', 'host graceful shutdown: serverShutdown + close 1012, held keys released, process exits', async () => {
  if (!HOSTCONTROL) return { skip: 'needs --manage-host (headless stdin console)' };
  const token = ctx.tokens[ctx.tokens.length - 1];
  const a = await handshakeAndWelcome(token);
  const m = probe ? probe.mark() : 0;
  a.ws.sendJson({ type: 'key', action: 'down', code: 'KeyW', source: 'kbd' });
  a.ws.sendJson({ type: 'key', action: 'down', code: 'Space', source: 'kbd' });
  await sleep(450);
  if (probe) expectKeys(probe.since(m), ['W', 'Space'], [], 'held before shutdown');
  const t0 = now();
  hostCmd(CMD.quit);
  const c = await waitClose(a.s, 8000);
  assert(c, 'socket not closed on host quit');
  eq(c.code, 1012, `close code on shutdown (reason: ${c.reason})`);
  const sd = a.s.texts.find((x) => x.json?.type === 'serverShutdown');
  assert(sd, `no serverShutdown message before close; got: ${a.s.texts.map((x) => x.text).join(' | ')}`);
  assert(sd.at <= (c.at ?? sd.at + 1000), 'serverShutdown arrived after close');
  if (probe) {
    await probe.waitFor((all) => all.slice(m).filter((e) => e.kind === 'UP').length >= 2, 3000, { settle: 300 });
    expectKeys(probe.since(m), ['W', 'Space'], ['W', 'Space'], 'release on shutdown');
  }
  let exited = false;
  for (let i = 0; i < 60; i++) { if (hostProc.exited) { exited = true; break; } await sleep(100); }
  assert(exited, 'host process did not exit within 6s of quit');
  return `serverShutdown then close 1012, held W+Space released, host exited in ${now() - t0}ms`;
});

// ================================================================ runner
function shouldRun(t) {
  if (ONLY && !(`${t.group} ${t.name}`.toLowerCase().includes(ONLY.toLowerCase()))) return false;
  return true;
}
async function main() {
  let ready = null;
  if (MANAGE_HOST) {
    const started = await startHost();
    ready = started.ready;
    if (!has('pin')) PIN = String(ready.pin ?? PIN);
    console.log(`started QA test host pid=${started.proc.pid} url=${ready.url} pin=${PIN}${ready.fixedPin ? ' (fixed)' : ''}`);
  }
  ctx.base = BASE;
  console.log(`RiftDesk QA protocol harness -> ${BASE} (pin ${PIN}, phase=${PHASE}${SLOW ? ', slow' : ''}${SKIP_INPUT ? ', input tests skipped' : ', probe=' + PROBE_LOG})`);
  for (const t of tests) {
    if (!shouldRun(t)) continue;
    if (t.group === 'H' && hostProc?.exited && t.name.includes('shutdown')) { /* already exited */ }
    const t0 = now();
    let res;
    try {
      const r = await t.fn();
      if (r && typeof r === 'object' && r.skip) res = { group: t.group, name: t.name, status: 'SKIP', detail: r.skip, ms: now() - t0 };
      else if (r && typeof r === 'object' && r.warn) res = { group: t.group, name: t.name, status: 'WARN', detail: r.warn + (r.info ? ` | ${r.info}` : ''), ms: now() - t0 };
      else if (r && typeof r === 'object' && r.info) res = { group: t.group, name: t.name, status: 'PASS', detail: r.info, ms: now() - t0 };
      else res = { group: t.group, name: t.name, status: 'PASS', detail: typeof r === 'string' ? r : '', ms: now() - t0 };
    } catch (e) {
      res = { group: t.group, name: t.name, status: 'FAIL', detail: e instanceof AssertError ? e.message : `${e.message}${e.stack ? ' :: ' + e.stack.split('\n')[1]?.trim() : ''}`, ms: now() - t0 };
    }
    results.push(res);
    const tag = res.status.padEnd(4);
    console.log(`[${tag}] ${res.group} ${t.name} (${res.ms}ms)\n        ${res.detail}`);
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify({ base: BASE, startedAt: new Date().toISOString(), phase: PHASE, slow: SLOW, results }, null, 2));
  }
  // persist tokens for the restart phase
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify({ ...state, tokens: ctx.tokens, freshTokens: ctx.freshTokens, updatedAt: new Date().toISOString() }, null, 2));
  try { ctx.mainSession?.ws?.close(1000, 'harness done'); } catch {}
  await sleep(150);
  if (MANAGE_HOST && hostProc && !hostProc.exited) await stopHost(true);
  const count = (s) => results.filter((r) => r.status === s).length;
  console.log(`\nSUMMARY: ${count('PASS')} PASS, ${count('FAIL')} FAIL, ${count('WARN')} WARN, ${count('SKIP')} SKIP (${results.length} tests)`);
  process.exitCode = count('FAIL') > 0 ? 1 : 0;
}
main().catch((e) => { console.error('HARNESS CRASH:', e); process.exitCode = 2; });
