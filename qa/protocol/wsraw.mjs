// Minimal raw WebSocket client (RFC 6455) over node:net for QA.
// Why not the built-in WebSocket? QA needs to (a) abort the TCP connection without a
// close frame, (b) send arbitrary/malformed/oversized text frames, (c) see the HTTP
// status of a rejected upgrade, and (d) set an Authorization header on the upgrade.
import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload, { fin = true, mask = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '');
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
  header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (!mask) return Buffer.concat([header, data]);
  header[1] |= 0x80;
  const key = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ key[i & 3];
  return Buffer.concat([header, key, masked]);
}

export class RawWs extends EventEmitter {
  /**
   * @param {string} url  ws:// or wss:// URL
   * @param {{headers?: Record<string,string>, timeoutMs?: number, tls?: {rejectUnauthorized?: boolean}}} opts
   */
  constructor(url, opts = {}) {
    super();
    this.url = new URL(url);
    this.opts = opts;
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.upgraded = false;
    this.httpStatus = null;
    this.httpHeaders = null;
    this.httpBody = null;
    this.closeInfo = null;
    this.closed = false;
    this.frames = { text: 0, binary: 0, pong: 0, ping: 0 };
    this._frag = null;
  }

  connect() {
    const { headers = {}, timeoutMs = 8000 } = this.opts;
    return new Promise((resolve, reject) => {
      const port = Number(this.url.port || (this.url.protocol === 'wss:' ? 443 : 80));
      const host = this.url.hostname;
      const key = crypto.randomBytes(16).toString('base64');
      const socket = net.connect({ host, port });
      this.socket = socket;
      let head = Buffer.alloc(0);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { socket.destroy(); } catch {}
          reject(new Error(`connect timeout after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(arg);
      };
      socket.on('error', (e) => {
        this.lastError = e;
        if (!settled) finish(reject, e);
        // A stale socket from an earlier test can emit ECONNRESET after the host closed it.
        // Never let that become an unhandled 'error' event that crashes the whole harness;
        // only forward to listeners that actually asked for it.
        else if (this.listenerCount('error') > 0) this.emit('error', e);
      });
      socket.on('close', () => {
        this.closed = true;
        if (!settled) finish(reject, new Error('socket closed before upgrade'));
        if (this.upgraded) this.emit('close', this.closeInfo ?? { code: 1006, reason: 'tcp closed', aborted: true });
      });
      socket.on('connect', () => {
        const lines = [
          `GET ${this.url.pathname}${this.url.search} HTTP/1.1`,
          `Host: ${this.url.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          'User-Agent: RiftDesk-QA/1.0',
        ];
        for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
        socket.write(lines.join('\r\n') + '\r\n\r\n');
      });
      socket.on('data', (chunk) => {
        if (!this.upgraded) {
          head = Buffer.concat([head, chunk]);
          const idx = head.indexOf('\r\n\r\n');
          if (idx < 0) return;
          const headText = head.subarray(0, idx).toString('latin1');
          const rest = head.subarray(idx + 4);
          const [statusLine, ...headerLines] = headText.split('\r\n');
          const m = /^HTTP\/1\.1 (\d{3})/.exec(statusLine);
          this.httpStatus = m ? Number(m[1]) : 0;
          this.httpHeaders = {};
          for (const l of headerLines) {
            const i = l.indexOf(':');
            if (i > 0) this.httpHeaders[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
          }
          if (this.httpStatus !== 101) {
            // collect body for diagnostics, then resolve (not an error: caller decides)
            const cl = Number(this.httpHeaders['content-length'] ?? '0');
            const consume = (b) => {
              this.httpBody = b.toString('utf8');
              finish(resolve, { status: this.httpStatus, headers: this.httpHeaders, body: this.httpBody });
              try { socket.destroy(); } catch {}
            };
            if (cl > 0 && rest.length < cl) {
              let acc = rest;
              const onMore = (c) => {
                acc = Buffer.concat([acc, c]);
                if (acc.length >= cl) { socket.off('data', onMore); consume(acc.subarray(0, cl)); }
              };
              socket.on('data', onMore);
              // if the server closes first, resolve with what we have
              socket.once('close', () => { if (!settled) consume(acc); });
            } else {
              consume(rest);
            }
            return;
          }
          // validate accept
          const expect = crypto.createHash('sha1').update(key + GUID).digest('base64');
          if (this.httpHeaders['sec-websocket-accept'] !== expect) {
            finish(reject, new Error(`bad Sec-WebSocket-Accept: ${this.httpHeaders['sec-websocket-accept']}`));
            try { socket.destroy(); } catch {}
            return;
          }
          this.upgraded = true;
          finish(resolve, { status: 101, headers: this.httpHeaders });
          if (rest.length) this._feed(rest);
          return;
        }
        this._feed(chunk);
      });
    });
  }

  _feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      let maskKey = null;
      if (masked) {
        if (this.buf.length < off + 4) return;
        maskKey = this.buf.subarray(off, off + 4);
        off += 4;
      }
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        const p = Buffer.alloc(len);
        for (let i = 0; i < len; i++) p[i] = payload[i] ^ maskKey[i & 3];
        payload = p;
      }
      this.buf = this.buf.subarray(off + len);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : null;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      this.closeInfo = { code, reason, at: Date.now() };
      this.emit('closeFrame', this.closeInfo);
      try { this.socket.write(encodeFrame(0x8, payload.subarray(0, 2))); } catch {}
      try { this.socket.end(); } catch {}
      return;
    }
    if (opcode === 0x9) {
      this.frames.ping++;
      this.emit('ping', payload);
      try { this.socket.write(encodeFrame(0xA, payload)); } catch {}
      return;
    }
    if (opcode === 0xA) {
      this.frames.pong++;
      this.emit('pong', payload);
      return;
    }
    if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      if (opcode === 0x0) {
        this._frag.chunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._frag.chunks);
          const op = this._frag.opcode;
          this._frag = null;
          this._deliver(op, full);
        }
        return;
      }
      if (!fin) {
        this._frag = { opcode, chunks: [payload] };
        return;
      }
      this._deliver(opcode, payload);
    }
  }

  _deliver(opcode, payload) {
    if (opcode === 0x1) {
      this.frames.text++;
      this.emit('text', payload.toString('utf8'));
    } else {
      this.frames.binary++;
      this.emit('binary', payload);
    }
  }

  sendFrame(opcode, payload, opts) {
    if (!this.socket || this.closed) throw new Error('not connected');
    this.socket.write(encodeFrame(opcode, payload, opts));
  }
  sendText(str) { this.sendFrame(0x1, str); }
  sendJson(obj) { this.sendText(JSON.stringify(obj)); }
  sendBinary(buf) { this.sendFrame(0x2, buf); }
  /** Send a text message split into `n` fragments (tests continuation handling). */
  sendFragmentedText(str, n = 2) {
    const b = Buffer.from(str, 'utf8');
    const size = Math.ceil(b.length / n);
    for (let i = 0; i < n; i++) {
      const part = b.subarray(i * size, Math.min(b.length, (i + 1) * size));
      this.sendFrame(i === 0 ? 0x1 : 0x0, part, { fin: i === n - 1 });
    }
  }
  /** Graceful close: send a close frame and wait for the TCP close. */
  close(code = 1000, reason = '') {
    if (this.closed || !this.socket) return Promise.resolve(this.closeInfo);
    const rb = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + rb.length);
    payload.writeUInt16BE(code, 0);
    rb.copy(payload, 2);
    try { this.sendFrame(0x8, payload); } catch {}
    return new Promise((resolve) => {
      const t = setTimeout(() => { try { this.socket.destroy(); } catch {} resolve(this.closeInfo); }, 2000);
      this.once('close', () => { clearTimeout(t); resolve(this.closeInfo); });
    });
  }
  /** Abrupt abort: destroy the TCP socket with no close frame. */
  destroy() {
    this.closed = true;
    try { this.socket.destroy(); } catch {}
  }
  /** Wait for the next message (text or binary) after `since` ms. */
  nextMessage(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { cleanup(); reject(new Error(`timeout waiting for message (${timeoutMs}ms)`)); }, timeoutMs);
      const onText = (s) => { cleanup(); resolve({ kind: 'text', text: s, json: safeJson(s) }); };
      const onBinary = (b) => { cleanup(); resolve({ kind: 'binary', binary: b }); };
      const onClose = (c) => { cleanup(); resolve({ kind: 'close', close: c }); };
      const cleanup = () => { clearTimeout(t); this.off('text', onText); this.off('binary', onBinary); this.off('close', onClose); };
      this.once('text', onText);
      this.once('binary', onBinary);
      this.once('close', onClose);
    });
  }
}

export function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}
