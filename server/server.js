// Steadybeat web server: boots QNX in QEMU, bridges gatewayd (TCP) and the QNX serial
// console (read-only) to browsers with Server-Sent Events, and forwards crash commands.
// No dependencies beyond Node itself.
'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PORT = +process.env.PORT || 8080;
const GW_PORT = +process.env.GW_PORT || 7070;
const SERIAL = process.env.SERIAL_SOCK || '/tmp/steadybeat-serial.sock';
const QEMU = process.env.QEMU_CMD || path.join(__dirname, '../image/run-qemu.sh');
const WEB = path.join(__dirname, '../web');
const REPLAY = path.join(WEB, 'replay.jsonl');

const clients = new Set();
const st = {
  live: false, bootStartedAt: 0, liveSince: 0, qemuStarts: 0,
  hello: null, status: null, info: {}, snap: {}, probe: null,
  ecg: { 1: [], 2: [], 3: [], 4: [] },   // recent ecg messages per bed
  beats: { 1: [], 2: [], 3: [], 4: [] }, // recent beats per bed
  events: [],                             // alarm events (all beds)
  cmds: [],                               // recent commands from browsers (for the feed after a reload)
  console: [],                            // recent QNX console lines
};
const ECG_KEEP = 60, BEATS_KEEP = 80, EVENTS_KEEP = 60, CONSOLE_KEEP = 120;

function send(c, type, data) { c.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); }
function broadcast(type, data) { for (const c of clients) send(c, type, data); }

// ---------- QNX in QEMU ----------
let qemu = null;
function startQemu() {
  st.bootStartedAt = Date.now();
  st.qemuStarts++;
  st.console = [];
  st.events = [];
  broadcast('boot', { at: st.bootStartedAt });
  try { fs.unlinkSync(SERIAL); } catch {}
  // nice: the emulated QNX gets whatever CPU the web server does not need
  qemu = spawn('nice', ['-n', '10', QEMU, SERIAL, String(GW_PORT)], { stdio: ['ignore', 'inherit', 'inherit'] });
  qemu.on('exit', (code) => {
    console.log('qemu exited', code);
    qemu = null;
    setLive(false);
    setTimeout(startQemu, 2000);
  });
  setTimeout(connectSerial, 300);
  // run-qemu.sh resumes the snapshot image/snapshot.sh saved right after boot, when there is one
  const disk = path.join(process.env.IMAGE_DIR || path.join(__dirname, '../image/vm/output'), 'disk-qemu.qcow2');
  const snap = spawnSync('qemu-img', ['snapshot', '-l', disk], { encoding: 'utf8' });
  if (process.env.QEMU_RESTORE !== '0' && /\bbooted\b/.test(snap.stdout || ''))
    pushConsole('host: QEMU resumes QNX from a snapshot saved right after boot (no boot messages)');
}

// ---------- serial console (read only: nothing is ever written to it) ----------
const CONSOLE_RE = /^(slm: Component 'sb-|slm: Error|ecgd|qrsd|alarmd|beatnet|faultd|gatewayd|Startup complete|QNX steadybeat)/;   // our components and SLM's reports on them
function pushConsole(line) {
  const entry = { t: Date.now(), line };
  st.console.push(entry);
  if (st.console.length > CONSOLE_KEEP) st.console.shift();
  broadcast('console', entry);
}
function connectSerial() {
  const s = net.connect(SERIAL);
  let buf = '';
  // SLM's death report can land in the middle of a line another process is still sending
  // ("faultd: watchdog qrsd3 pslm: Component ...", then "id 118809" on its own line).
  // Put the two lines back together, in the order they started; no byte is added or dropped.
  let cut = null, cutTimer = null;
  const flushCut = () => { if (!cut) return; clearTimeout(cutTimer); pushConsole(cut.head); pushConsole(cut.slm); cut = null; };
  s.on('data', (d) => {
    buf += d.toString('latin1');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/[\x00-\x1f]/g, '').trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      if (cut && !CONSOLE_RE.test(line) && !/^slm:/.test(line)) { cut.head += line; flushCut(); continue; }
      flushCut();
      const k = line.indexOf("slm: Component '");
      if (k > 0 && CONSOLE_RE.test(line.slice(0, k))) {
        cut = { head: line.slice(0, k), slm: line.slice(k) };
        cutTimer = setTimeout(flushCut, 1000);
        continue;
      }
      if (!CONSOLE_RE.test(line) || / Mark active$/.test(line)) continue;
      pushConsole(line);
    }
  });
  // 'close' always follows 'error': reconnect from one place only, or every failure doubles the retries
  s.on('error', () => {});
  s.on('close', () => { if (qemu) setTimeout(connectSerial, 500); });
}

// ---------- gatewayd ----------
let gw = null;
function setLive(v) {
  if (st.live === v) return;
  st.live = v;
  st.liveSince = v ? Date.now() : 0;
  broadcast('live', { live: v, since: st.liveSince, bootMs: v ? st.liveSince - st.bootStartedAt : 0 });
}
const recBase = {};
function handleGw(m) {
  switch (m.t) {
    case 'hello': st.hello = m; break;
    case 'status': st.status = m; break;
    case 'info': {
      // a new patient on a bed starts its beat counts from zero (alarmd keeps counting across records)
      const rb = recBase[m.b];
      if (!rb || rb.record !== m.record) recBase[m.b] = { record: m.record, pending: !!rb, beats: rb ? rb.beats : 0, v: rb ? rb.v : 0 };
      st.info[m.b] = m; break;
    }
    case 'probe': st.probe = { ...m, at: Date.now() }; m = st.probe; break;
    case 'ecg': { const a = st.ecg[m.b]; if (a) { a.push(m); if (a.length > ECG_KEEP) a.shift(); } break; }
    case 'snap': {
      m.at = Date.now();   // the feed orders everything by server time
      if (!m.ok) break;
      const rb = recBase[m.b];
      if (rb && rb.pending) { rb.beats = m.beats_total; rb.v = m.v_total; rb.pending = false; }
      if (rb) { m.beats_total = Math.max(0, m.beats_total - rb.beats); m.v_total = Math.max(0, m.v_total - rb.v); }
      const a = st.beats[m.b];
      for (const b of m.beats) { a.push(b); if (a.length > BEATS_KEEP) a.shift(); }
      for (const e of m.events) {
        st.events.push({ ...e, b: m.b, at: m.at });
        if (st.events.length > EVENTS_KEEP) st.events.shift();
      }
      const { beats, events, ...rest } = m;
      st.snap[m.b] = rest;
      break;
    }
  }
  broadcast(m.t, m);
}
function connectGw() {
  const s = net.connect(GW_PORT, '127.0.0.1');
  let buf = '';
  // QEMU's port forward accepts the TCP connection before QNX is up: go live on gatewayd's first message
  s.on('connect', () => { gw = s; });
  s.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch (e) { console.log('bad line', line.slice(0, 120)); continue; }
      setLive(true);
      handleGw(m);
    }
  });
  const retry = () => { if (gw === s) gw = null; setLive(false); setTimeout(connectGw, 500); };
  s.on('error', () => {});
  s.on('close', retry);
}

// ---------- replay while QNX boots ----------
let replay = [];
try {
  replay = fs.readFileSync(REPLAY, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
} catch {}

// ---------- commands ----------
const COMPONENTS = new Set(['ecgd', 'qrsd', 'beatnet', 'alarmd']);
const MODES = new Set(['segv', 'kill', 'hang']);
const RECORDS = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, '../web/records.json'), 'utf8')).map((r) => r.name));
const LEAD_OFF_MS = 8000;           // a pulled lead goes back on by itself
const leadTimers = {};
let lastCmd = 0, cmdId = 0;
function sendCmd(cmd, extra = {}) {
  if (!cmd.id) cmd.id = ++cmdId;
  gw.write(JSON.stringify(cmd) + '\n');
  const entry = { ...cmd, ...extra, at: Date.now() };
  st.cmds.push(entry);
  if (st.cmds.length > 40) st.cmds.shift();
  broadcast('cmd', entry);
  return cmd.id;
}
// commands go to QNX one at a time, at most one every CMD_GAP_MS; a burst waits in a short queue
const CMD_GAP_MS = 200, QUEUE_PER_IP = 8, QUEUE_MAX = 24;
const queue = [];
let pumpTimer = null;
function pump() {
  if (pumpTimer || !queue.length) return;
  pumpTimer = setTimeout(() => {
    pumpTimer = null;
    const q = queue.shift();
    if (q && gw && st.live) { sendCmd(q.cmd); lastCmd = Date.now(); }
    pump();
  }, Math.max(0, lastCmd + CMD_GAP_MS - Date.now()));
}
function command(body, ip) {
  if (!gw || !st.live) return { ok: false, status: 503, error: 'QNX is still booting' };
  const now = Date.now();
  let cmd;
  if (body.cmd === 'crash') {
    if (!COMPONENTS.has(body.name) || !MODES.has(body.mode)) return { ok: false, error: 'bad request' };
    if (body.mode === 'hang' && body.name !== 'qrsd' && body.name !== 'alarmd') return { ok: false, error: 'bad request' };
    const bed = body.name === 'qrsd' ? Math.trunc(+body.bed) : 0;
    if (body.name === 'qrsd' && !(bed >= 1 && bed <= 4)) return { ok: false, error: 'bad request' };
    cmd = { cmd: 'crash', name: body.name, mode: body.mode, bed };
  } else if (body.cmd === 'probe') {
    cmd = { cmd: 'probe' };
  } else if (body.cmd === 'lead' || body.cmd === 'record') {
    const bed = Math.trunc(+body.bed);
    if (!(bed >= 1 && bed <= 4)) return { ok: false, error: 'bad request' };
    if (body.cmd === 'record') {
      if (!RECORDS.has(String(body.name))) return { ok: false, error: 'bad request' };
      cmd = { cmd: 'record', bed, name: String(body.name) };
    } else {
      if (leadTimers[bed]) return { ok: false, status: 409, error: 'that lead is already off; it goes back on by itself' };
      cmd = { cmd: 'noise', bed, mode: 2 };   // lead off
    }
  } else return { ok: false, error: 'bad request' };
  if (queue.length >= QUEUE_MAX || queue.filter((q) => q.ip === ip).length >= QUEUE_PER_IP) return { ok: false, status: 429, error: 'busy' };
  if (cmd.cmd === 'noise') {
    const bed = cmd.bed;
    leadTimers[bed] = setTimeout(() => { leadTimers[bed] = null; if (gw && st.live) sendCmd({ cmd: 'noise', bed, mode: 0 }, { auto: true }); }, LEAD_OFF_MS);
  }
  cmd.id = ++cmdId;
  queue.push({ cmd, ip });
  pump();
  return { ok: true, id: cmd.id, queued: queue.length - (pumpTimer ? 1 : 0) };
}

// ---------- http ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 1000\n\n');
    send(res, 'init', {
      live: st.live, liveSince: st.liveSince, bootStartedAt: st.bootStartedAt, now: Date.now(),
      hello: st.hello, status: st.status, info: st.info, snap: st.snap, probe: st.probe,
      ecg: st.ecg, beats: st.beats, events: st.events, console: st.console, cmds: st.cmds,
      replay: st.live ? null : replay, viewers: clients.size + 1,
    });
    clients.add(res);
    broadcast('viewers', { n: clients.size });
    const ka = setInterval(() => res.write(': ka\n\n'), 15000);
    req.on('close', () => { clearInterval(ka); clients.delete(res); broadcast('viewers', { n: clients.size }); });
    return;
  }
  if (url.pathname === '/api/cmd' && req.method === 'POST') {
    let body = '';
    let tooBig = false;
    req.on('data', (d) => {
      if (tooBig) return;
      body += d;
      if (body.length > 1000) { tooBig = true; res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); res.end('{"ok":false,"error":"too large"}'); }
    });
    req.on('end', () => {
      if (tooBig) return;
      let r;
      try { r = command(JSON.parse(body), req.headers['fly-client-ip'] || req.socket.remoteAddress); }
      catch { r = { ok: false, error: 'bad request' }; }
      res.writeHead(r.ok ? 200 : r.status || 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r));
    });
    return;
  }
  if (url.pathname === '/healthz') { res.writeHead(200); res.end(st.live ? 'live' : 'booting'); return; }
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  p = path.normalize(p).replace(/^(\.\.[/\\])+/, '');
  const f = path.join(WEB, p);
  if (!f.startsWith(WEB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': p.endsWith('.html') ? 'no-cache' : 'public, max-age=300' });
  fs.createReadStream(f).pipe(res);
});
server.listen(PORT, () => console.log('steadybeat web on', PORT));
if (process.env.NO_QEMU !== '1') startQemu();
connectGw();
process.on('SIGTERM', () => { if (qemu) qemu.kill('SIGTERM'); process.exit(0); });
