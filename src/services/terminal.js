// Web terminal: a WebSocket endpoint that runs a real shell in a pseudo-terminal.
// Admin only, Origin-checked, session-bound. No npm dependencies: the WebSocket
// framing is implemented here and the pty comes from `script` (util-linux, in
// Termux) or python's pty module.
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { parseCookies } from '../http.js';
import { validateSession } from '../auth.js';
import { logActivity } from '../activity.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_SESSIONS = 3;
const IDLE_MS = 30 * 60 * 1000;
let active = 0;

function frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len])
    : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 255])
      : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | opcode; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2); return b; })();
  return Buffer.concat([head, payload]);
}

// Incremental parser for client frames (always masked).
function makeParser(onMessage, onClose) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 15;
      let len = buf[1] & 127, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > 1024 * 1024) return onClose();
      if (!(buf[1] & 128)) return onClose(); // clients must mask
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buf = buf.subarray(off + 4 + len);
      if (op === 8) return onClose();
      if (op === 9) onMessage({ ping: data }); else if (op === 1) onMessage({ text: data.toString('utf8') });
    }
  };
}

function ptyCommand() {
  const shell = process.env.PANEL_TERMINAL_SHELL || process.env.SHELL || '/bin/sh';
  try { execFileSync('script', ['--version'], { stdio: 'ignore' }); return ['script', ['-qfc', shell, '/dev/null']]; } catch { /* try python */ }
  return ['python3', ['-c', 'import pty,sys;pty.spawn(sys.argv[1])', shell]];
}

export async function handleUpgrade(req, socket) {
  const deny = (code, msg) => { socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  try {
    if (new URL(req.url, 'http://x').pathname !== '/api/terminal') return deny(404, 'Not Found');
    const origin = req.headers.origin;
    if (!origin || new URL(origin).host !== req.headers.host) return deny(403, 'Forbidden');
    const auth = await validateSession(req, parseCookies(req).pp_session);
    if (!auth || auth.user.role !== 'admin') return deny(403, 'Forbidden');
    if (active >= MAX_SESSIONS) return deny(429, 'Too Many Requests');
    const key = req.headers['sec-websocket-key'];
    if (!key) return deny(400, 'Bad Request');
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    active++;
    await logActivity({ type: 'terminal_opened', name: auth.user.username });
    const [cmd, args] = ptyCommand();
    const child = spawn(cmd, args, { env: { ...process.env, TERM: 'xterm-256color' }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let closed = false;
    let idle;
    const end = () => {
      if (closed) return; closed = true; active--; clearTimeout(idle);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      try { socket.end(frame(8, Buffer.alloc(0))); } catch { /* gone */ }
    };
    const bump = () => { clearTimeout(idle); idle = setTimeout(end, IDLE_MS); };
    bump();
    const send = (d) => { if (!closed) socket.write(frame(1, Buffer.from(JSON.stringify({ t: 'o', d: d.toString('utf8') })))); };
    child.stdout.on('data', send); child.stderr.on('data', send);
    child.on('exit', end);
    child.on('error', () => { send('Could not start a shell.\r\n'); end(); });
    socket.on('data', makeParser((m) => {
      bump();
      if (m.ping) return socket.write(frame(10, m.ping));
      try { const msg = JSON.parse(m.text); if (msg.t === 'i' && typeof msg.d === 'string' && msg.d.length < 65536) child.stdin.write(msg.d); } catch { /* ignore junk */ }
    }, end));
    socket.on('close', end); socket.on('error', end);
  } catch { deny(400, 'Bad Request'); }
}
