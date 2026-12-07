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
// the same event, made for each client (what is "mine" differs per visitor)
function broadcastEach(type, fn) { for (const c of clients) send(c, type, fn(c)); }

// ---------- visitors ----------
// Each page sends its visitor id (kept per browser tab) on /events and with every command. Viewers are the
// distinct ids among sockets that are still open: a reload or an EventSource reconnect whose old socket has
// not closed yet is still one visitor.
const VID_RE = /^[A-Za-z0-9_-]{8,40}$/;
const alive = (c) => !c.destroyed && c.writable && c.socket && !c.socket.destroyed;
function liveVids() {
  const s = new Set();
  for (const c of clients) { if (alive(c)) s.add(c.vid); else clients.delete(c); }
  return s;
}
let viewersSent = -1;
setInterval(() => viewersNow(), 5000);   // sockets that died without a close event leave the count too
function viewersNow(force) {
  const n = liveVids().size;
  if (n !== viewersSent || force) { viewersSent = n; broadcast('viewers', { n }); }
  return n;
}

// ---------- QNX in QEMU ----------
let qemu = null;
function startQemu() {
  st.bootStartedAt = Date.now();
  st.qemuStarts++;
  st.console = [];
  st.events = [];
  for (const b in st.beats) st.beats[b] = [];   // a new QNX numbers beats from 0 again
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
  // the recall replay counts restarts from SLM's own reports (a process can die again before it checks in)
  const d = recall && !recall.result && line.match(/Component 'sb-([a-z]+)(\d?)' \(pid \d+\) terminated/);
  if (d) recall.deaths[d[1] + (d[2] || '')] = (recall.deaths[d[1] + (d[2] || '')] || 0) + 1;
  if (d && d[1] === 'gatewayd' && recall.frozen) recall.frozen = false;
  const q = line.match(/Component 'sb-([a-z]+)(\d?)' \(pid \d+\) terminated/);
  if (q) { const k = q[1] + ':' + (q[2] || 0); deaths[k] = (deaths[k] || 0) + 1; }
  const w = line.match(/^alarmd: bed (\d): detector asked to resume from sample (\d+) .*checkpoint withheld/);
  if (w) withheldAt[w[1]] = +w[2];
  const f = line.match(/^qrsd bed (\d): fresh start at sample (\d+)/);
  if (f && withheldAt[f[1]] != null) {
    const n = Math.max(0, +f[2] - withheldAt[f[1]]);
    skipped[f[1]] += n;
    delete withheldAt[f[1]];
    broadcast('note', { cls: 'bad', text: 'qrsd ' + f[1] + ' starts fresh at sample ' + (+f[2]).toLocaleString('en-US') + ': the ' + n.toLocaleString('en-US') +
      ' samples (' + (n / 360).toFixed(1) + ' s) after its last checkpoint are never examined, and any beat in them is missed. Bed ' + f[1] + "'s Samples lost counts them." });
  }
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
  if (!v && gwDown) { clearTimeout(gwDownTimer); gwDown = null; }
  if (st.live === v) return;
  st.live = v;
  if (v) { for (const k in deaths) delete deaths[k]; for (const k in ecgLast) delete ecgLast[k]; gwLastGood = 0;
    for (let b = 1; b <= 4; b++) { skipped[b] = 0; delete withheldAt[b]; } for (let b = 1; b <= 4; b++) { beatSeen[b].last = null; beatSeen[b].acc = 0; } }
  st.liveSince = v ? Date.now() : 0;
  broadcast('live', { live: v, since: st.liveSince, bootMs: v ? st.liveSince - st.bootStartedAt : 0 });
}
const recBase = {};
const hist = { 1: [], 2: [], 3: [], 4: [] };   // [time, beats seen, detector restarts] per bed, last 70 s
// beats seen: alarmd's beats_total restarts at 0 when a bed's recording changes; add up the increments instead.
// detector restarts: counted from SLM's own death reports (a fresh start after the crash-loop breaker resets qrsd's own count).
const beatSeen = { 1: { last: null, acc: 0 }, 2: { last: null, acc: 0 }, 3: { last: null, acc: 0 }, 4: { last: null, acc: 0 } };
const deaths = {};   // 'qrsd:1', 'ecgd:0', ...: restarts since QNX came up, from SLM's death reports
// samples a detector never examined: when alarmd's crash-loop breaker withholds a checkpoint at sample C and the
// detector starts fresh at sample X, the X - C samples in between are skipped (from the two console lines)
const skipped = { 1: 0, 2: 0, 3: 0, 4: 0 }, withheldAt = {};

// The page server checks everything gatewayd sends before it reaches a browser. A corrupted gatewayd (the
// scribble recall) can keep running and send nonsense; nonsense must not reach the display.
const ecgLast = {};
let gwBad = 0, gwBadNoted = 0, gwLastGood = 0;
const fin = (x, lo, hi) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
function sane(v, depth = 0) {
  if (typeof v === 'number') return fin(v, -1e15, 1e15);
  if (typeof v === 'string') return v.length <= 4096;
  if (v === null || typeof v === 'boolean') return true;
  if (depth > 4) return false;
  if (Array.isArray(v)) return v.length <= 4096 && v.every((x) => sane(x, depth + 1));
  if (typeof v === 'object') return Object.keys(v).length <= 256 && Object.values(v).every((x) => sane(x, depth + 1));
  return false;
}
function validGw(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return false;
  if ('b' in m && !(Number.isInteger(m.b) && m.b >= 1 && m.b <= 4)) return false;
  if (m.t === 'ecg') {
    if (!fin(m.i, 0, 2 ** 40) || !Array.isArray(m.s) || m.s.length > 4096 || !m.s.every((v) => Number.isInteger(v) && v >= -32768 && v <= 32767)) return false;
    // sample numbers only move forward a little at a time; a jump of minutes is corruption (a new baseline
    // is taken only after 10 s of nothing else)
    const L = ecgLast[m.b], now = Date.now();
    if (L && Math.abs(m.i - L.i) > 2 * 360 * 120 && now - L.at < 10000) return false;
    ecgLast[m.b] = { i: m.i, at: now };
    return true;
  }
  return sane(m);
}
function handleGw(m) {
  switch (m.t) {
    case 'hello': st.hello = m; break;
    case 'status': if (Array.isArray(m.comp)) for (const c of m.comp) c.restarts = deaths[c.name + ':' + c.bed] || 0;
      st.status = m; break;
    case 'info': {
      // a new patient on a bed starts its beat counts from zero (alarmd keeps counting across records)
      const rb = recBase[m.b];
      if (!rb || rb.record !== m.record) recBase[m.b] = { record: m.record, pending: !!rb, beats: rb ? rb.beats : 0, v: rb ? rb.v : 0, gaps: rb ? rb.gaps : 0,
        res: rb ? deaths['qrsd:' + m.b] || 0 : 0, skip: rb ? skipped[m.b] || 0 : 0 };   // restarts and skipped samples too: they belong to the previous patient
      st.info[m.b] = m; break;
    }
    case 'probe': st.probe = { ...m, at: Date.now() }; m = st.probe; break;
    case 'ecg': { const a = st.ecg[m.b]; if (a) { a.push(m); if (a.length > ECG_KEEP) a.shift(); } break; }
    case 'snap': {
      m.at = Date.now();   // the feed orders everything by server time
      if (!m.ok) break;
      const rb = recBase[m.b];
      if (rb && rb.pending) { rb.beats = m.beats_total; rb.v = m.v_total; rb.gaps = m.gaps || 0; rb.pending = false; }
      if (rb) { m.beats_total = Math.max(0, m.beats_total - rb.beats); m.v_total = Math.max(0, m.v_total - rb.v); m.gaps = Math.max(0, (m.gaps || 0) - (rb.gaps || 0)); }
      const a = st.beats[m.b];
      // a gatewayd that lost its place sends the latest beats and alarms again: keep each id once
      const lb = a.length ? a[a.length - 1][0] : -1;
      m.beats = (m.beats || []).filter((b) => b[0] > lb);
      const le = st.events.reduce((x, e) => (e.b === m.b && e.id > x ? e.id : x), -1);
      m.events = (m.events || []).filter((e) => e.id > le);
      for (const b of m.beats) { a.push(b); if (a.length > BEATS_KEEP) a.shift(); }
      for (const e of m.events) {
        st.events.push({ ...e, b: m.b, at: m.at });
        if (st.events.length > EVENTS_KEEP) st.events.shift();
      }
      const bs = beatSeen[m.b];
      if (bs) {
        const t = m.beats_total || 0;
        bs.acc += bs.last == null ? 0 : t >= bs.last ? t - bs.last : t;
        bs.last = t;
        m.beats_seen = bs.acc; m.restarts = deaths['qrsd:' + m.b] || 0; m.skipped = skipped[m.b];
        m.res0 = rb ? rb.res || 0 : 0; m.skip0 = rb ? rb.skip || 0 : 0;   // the tile counts this patient only
      }
      const { beats, events, ...rest } = m;
      st.snap[m.b] = rest;
      const h = hist[m.b];
      if (h) { h.push([m.at, m.beats_seen, m.restarts]); while (h.length && h[0][0] < m.at - 70000) h.shift(); }
      break;
    }
  }
  broadcast(m.t, m);
}
// gatewayd is the only way out of QNX. When it dies (the recall replay crashes it on purpose)
// the beds go on inside QNX: say so, keep the page live, and pick up where the stream stopped.
const GW_GRACE_MS = 20000, GW_SILENT_MS = 60000;
let gwDown = null, gwDownTimer = null, gwLastMsg = 0, gwDropped = false;
function gwLost() {
  const stalled = gwDropped; gwDropped = false;
  if (!st.live || !qemu || gwDown) return;
  gwDown = { at: Date.now(), stalled };
  broadcast('gw', { up: false, at: gwDown.at, stalled });   // stalled: we dropped a silent connection; gatewayd may still be running
  gwDownTimer = setTimeout(() => { gwDown = null; setLive(false); }, GW_GRACE_MS);
}
function gwBack(s) {
  // a new gatewayd: continue each bed's beats and alarm events after the last ones we have
  for (let b = 1; b <= 4; b++) {
    const lb = st.beats[b].length ? st.beats[b][st.beats[b].length - 1][0] : -1;
    const le = st.events.filter((e) => e.b === b).reduce((m, e) => Math.max(m, e.id), -1);
    if (lb >= 0 || le >= 0) s.write(JSON.stringify({ cmd: 'since', bed: b, beat: lb, event: le, id: 0 }) + '\n');
  }
  if (!gwDown) return;
  clearTimeout(gwDownTimer);
  const ms = Date.now() - gwDown.at;
  gwDown = null;
  if (recall && !recall.result) recall.gapMs = Math.max(recall.gapMs, ms);
  broadcast('gw', { up: true, ms, stalled: !!(gwDown && gwDown.stalled) });
}
// a gatewayd that is alive but sends nothing (memory scribbled into a state nobody planned for).
// First, like any display client: no data for 3 s, drop the connection and connect again (a fresh
// accept in gatewayd, and its own stall check then gets a clean start). Last resort after 60 s:
// restart QNX, the same as a power cycle.
const GW_RECONNECT_MS = 3000;
let gwReconnectAt = 0;
setInterval(() => {
  const now = Date.now();
  if (gw && st.live && qemu && gwLastGood && now - gwLastGood > GW_RECONNECT_MS && now - gwReconnectAt > GW_RECONNECT_MS) {
    gwReconnectAt = now;
    pushConsole('host: no data from gatewayd for ' + ((now - gwLastGood) / 1000).toFixed(1) + ' s, reconnecting');
    gwDropped = true;
    gw.destroy();
  }
  const last = Math.max(gwLastGood, gwLastMsg && !gwLastGood ? gwLastMsg : 0);
  if (st.live && qemu && last && Date.now() - last > GW_SILENT_MS) {
    console.log('gatewayd silent, restarting QEMU');
    pushConsole('host: no data from gatewayd for 60 s, restarting QNX');
    gwLastMsg = 0; gwLastGood = 0;
    qemu.kill('SIGKILL');
  }
}, 1000);
function connectGw() {
  const s = net.connect(GW_PORT, '127.0.0.1');
  let buf = '', first = true;
  // QEMU's port forward accepts the TCP connection before QNX is up: go live on gatewayd's first message
  s.on('connect', () => { gw = s; });
  s.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch (e) { console.log('bad line', line.slice(0, 120)); continue; }
      gwLastMsg = Date.now();
      if (!validGw(m)) {
        gwBad++;
        if (recall && !recall.result) recall.badMsgs = (recall.badMsgs || 0) + 1;
        if (gwLastMsg - gwBadNoted > 5000) {
          gwBadNoted = gwLastMsg;
          broadcast('note', { cls: 'bad', text: 'The page server dropped ' + gwBad + ' message' + (gwBad === 1 ? '' : 's') + ' from gatewayd that failed its checks (impossible sample numbers or values). The beds inside QNX are not affected.' });
          gwBad = 0;
        }
        continue;
      }
      if (m.t === 'ecg' || (m.t === 'snap' && m.ok)) {
        // the longest pause in data reaching this page during a replay (a frozen or restarting gatewayd)
        if (recall && !recall.result && gwLastGood) recall.gapMs = Math.max(recall.gapMs, gwLastMsg - gwLastGood);
        gwLastGood = gwLastMsg;
      }
      if (first) { first = false; if (st.live) gwBack(s); }
      setLive(true);
      handleGw(m);
    }
  });
  const retry = () => { if (gw === s) gw = null; if (st.live && qemu) gwLost(); else setLive(false); setTimeout(connectGw, 300); };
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
    // a frozen or restarting gatewayd reads nothing: hold the queue until it is back (at most 25 s)
    if (queue[0] && (gwDown || (recall && recall.frozen && !recall.result)) && Date.now() - queue[0].at < 25000) {
      pumpTimer = setTimeout(() => { pumpTimer = null; pump(); }, 500);
      return;
    }
    const q = queue.shift();
    if (q && gw && st.live && !gwDown) { sendCmd(q.cmd); lastCmd = Date.now(); }
    else if (q) broadcast('note', { cls: 'bad', text: 'Not sent: a command waited 25 s for gatewayd and was dropped.' });
    pump();
  }, Math.max(0, lastCmd + CMD_GAP_MS - Date.now()));
}
// ---------- recall replay ----------
// Each class replays the failure behind real FDA device recalls (web/recalls.json) against the
// live station, with the defect planted in gatewayd or qrsd. The result is read from alarmd's
// own per-bed accounting 30 s later. One replay at a time for everyone.
const RECALL_CLASSES = new Set(['flood', 'rollover', 'freeze', 'scribble', 'loop']);
const RECALL_MS = { flood: 30000, rollover: 30000, freeze: 30000, scribble: 30000, loop: 40000 };
const RECALL_COOLDOWN_MS = 10000;
let recall = null, recallSeq = 0;
// Replays wait in a queue, first in first out, one entry per visitor. A visitor's entry starts by itself
// when the replay before it and the 10 s after it are over, and is dropped when that visitor's page has been
// gone for RQ_GRACE_MS (an EventSource reconnect is not leaving).
const RQ_MAX = 20, RQ_GRACE_MS = 5000;
const rq = [], rqLeave = {};
let rqTimer = null;
const recallFreeAt = () => (recall ? recall.at + recall.ms + RECALL_COOLDOWN_MS : 0);
function rqStarts() {   // when each queued replay should start (server clock)
  let t = Math.max(Date.now(), recallFreeAt());
  return rq.map((q) => { const s = t; t += RECALL_MS[q.cls] + RECALL_COOLDOWN_MS; return s; });
}
function queueView(c) {
  const st_ = rqStarts(), k = rq.findIndex((q) => q.vid === c.vid);
  return { n: rq.length, now: Date.now(), pos: k + 1, cls: k >= 0 ? rq[k].cls : null, startsAt: k >= 0 ? st_[k] : null,
    nextAt: Math.max(Date.now(), recallFreeAt()), lastAt: rq.length ? st_[rq.length - 1] + RECALL_MS[rq[rq.length - 1].cls] + RECALL_COOLDOWN_MS : Math.max(Date.now(), recallFreeAt()) };
}
function queueChanged() { broadcastEach('queue', queueView); }
function runQueue() {
  clearTimeout(rqTimer); rqTimer = null;
  if (!rq.length) return;
  const wait = recallFreeAt() - Date.now();
  if (wait > 0) { rqTimer = setTimeout(runQueue, wait + 20); return; }
  // QNX or its gateway is not reachable right now: try again shortly, the entry keeps its place
  if (!gw || !st.live || gwDown) { rqTimer = setTimeout(runQueue, 1000); return; }
  const q = rq.shift();
  startRecall(q.cls, q.vid);
  queueChanged();
}
function dropQueued(vid) {
  const k = rq.findIndex((q) => q.vid === vid);
  if (k < 0) return;
  rq.splice(k, 1);
  queueChanged();
  runQueue();
}
function bedNow() {
  const o = {};
  for (let b = 1; b <= 4; b++) {
    const s = st.snap[b] || {};
    o[b] = { blind_ms: s.blind_ms || 0, beats: s.beats_seen || 0, qrsd_starts: s.qrsd_starts || 0,
      breaker_trips: s.breaker_trips || 0, skipped: s.skipped || 0, alarmd_starts: s.alarmd_starts || 0, max_gap_ms: s.max_gap_ms || 0 };
  }
  return o;
}
function startRecall(cls, vid) {
  const seed = 1 + Math.floor(Math.random() * 1e6);
  const lines = [];
  if (cls === 'flood') {
    for (let k = 0; k < 400; k++) lines.push(JSON.stringify({ cmd: 'x' + Math.floor(Math.random() * 2 ** 30).toString(16).padStart(8, '0'), pad: 'A'.repeat(64) }));
  } else if (cls === 'rollover') lines.push(JSON.stringify({ cmd: 'warp', name: 'gatewayd', ms: 3000, id: ++cmdId }));
  else if (cls === 'freeze') lines.push('{"cmd":"crash","name":"\\u0071rsd","bed":1,"mode":"segv","id":' + (++cmdId) + '}');
  else if (cls === 'scribble') lines.push(JSON.stringify({ cmd: 'scribble', n: 1000, seed, id: ++cmdId }));
  const bed = cls === 'loop' ? 1 + Math.floor(Math.random() * 4) : 0;
  if (cls === 'loop') lines.push(JSON.stringify({ cmd: 'warp', name: 'qrsd', bed, ms: 3000, id: ++cmdId }));
  // control: the same length of time just before the replay, from the snapshots we already have
  const now = Date.now(), ms = RECALL_MS[cls], pre = {};
  for (let b = 1; b <= 4; b++) {
    const h = hist[b], s0 = h.find((x) => x[0] >= now - ms), s1 = h[h.length - 1];
    pre[b] = s0 && s1 && s1[0] - s0[0] > ms * 0.8 ? { beats: s1[1] - s0[1], qrsd_restarts: s1[2] - s0[2], s: (s1[0] - s0[0]) / 1000 } : null;
  }
  recall = { id: ++recallSeq, cls, bed, seed, at: now, ms, before: bedNow(), pre, vid: vid || null,
    deaths: {}, gapMs: 0, result: null, frozen: cls === 'freeze' };
  gw.write(lines.join('\n') + '\n');
  lastCmd = Date.now();
  const entry = { cmd: 'recall', cls, bed, id: recall.id, at: recall.at, ms: recall.ms };
  st.cmds.push(entry);
  if (st.cmds.length > 40) st.cmds.shift();
  broadcastEach('cmd', (c) => ({ ...entry, mine: !!vid && c.vid === vid }));
  const r = recall;
  setTimeout(() => finishRecall(r), r.ms);
  // the next queued replay waits for this one and the 10 s after it
  rqTimer = rqTimer || setTimeout(runQueue, r.ms + RECALL_COOLDOWN_MS + 20);
}
function finishRecall(r) {
  if (recall !== r) return;
  const after = bedNow(), beds = {};
  for (let b = 1; b <= 4; b++) {
    const a = after[b], z = r.before[b];
    beds[b] = { blind_s: Math.max(0, a.blind_ms - z.blind_ms) / 1000, beats: Math.max(0, a.beats - z.beats),
      qrsd_restarts: r.deaths['qrsd' + b] || 0, breaker_trips: Math.max(0, a.breaker_trips - z.breaker_trips), skipped: Math.max(0, a.skipped - z.skipped) };
  }
  const dd = r.deaths, n = (k) => dd[k] || 0;
  r.result = { live: st.live, beds, pre: r.pre, clinical_restarts: n('ecgd') + n('alarmd') + n('beatnet') + n('qrsd1') + n('qrsd2') + n('qrsd3') + n('qrsd4'),
    alarmd_restarts: n('alarmd'), gatewayd_restarts: n('gatewayd'), display_gap_s: r.gapMs / 1000, dropped_msgs: r.badMsgs || 0 };
  broadcastEach('recall', recallView);
  queueChanged();
}
// what a visitor is told about the current replay: whether it is theirs, never whose it is
function recallView(c) {
  if (!recall) return null;
  const { before, deaths, vid, ...v } = recall;
  return { ...v, mine: !!vid && !!c && c.vid === vid };
}

const DEFAULT_RECORDS = ['208', '203', '119', '100'], RECORD_RESET_MS = 5 * 60 * 1000, recordTimers = {};
function command(body, ip) {
  const vid = typeof body.v === 'string' && VID_RE.test(body.v) ? body.v : null;
  if (body.cmd === 'recall') {
    // checked first: while someone's replay runs (and crashes gatewayd on purpose) the next visitor can still queue
    if (!RECALL_CLASSES.has(body.cls)) return { ok: false, error: 'unknown recall class' };
    const busy = recallFreeAt() - Date.now() > 0 || rq.length > 0;
    if (busy) {
      if (recall && !recall.result && vid && recall.vid === vid) return { ok: false, status: 409, error: 'your replay is still running' };
      if (!vid || !liveVids().has(vid)) return { ok: false, status: 409, error: 'a replay is running; open the page to queue yours' };
      const k = rq.findIndex((q) => q.vid === vid);
      if (k >= 0) rq[k].cls = body.cls;   // one entry per visitor: a second press changes which fault, not the place
      else if (rq.length >= RQ_MAX) return { ok: false, status: 429, error: 'too many replays are waiting; try again in a minute' };
      else rq.push({ vid, cls: body.cls, at: Date.now() });
      queueChanged();
      runQueue();
      const pos = rq.findIndex((q) => q.vid === vid);
      return { ok: true, queued: true, pos: pos + 1, startsAt: rqStarts()[pos], now: Date.now() };
    }
  }
  if (gwDown) return { ok: false, status: 503, error: 'the network gateway is restarting; the beds are still monitored inside QNX' };
  if (!gw || !st.live) return { ok: false, status: 503, error: 'QNX is still booting' };
  if (recall && recall.frozen && !recall.result) return { ok: false, status: 503, error: "gatewayd is frozen by the replay, so nothing reaches QNX until faultd's watchdog replaces it, about 2 s after it froze" };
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
  } else if (body.cmd === 'recall') {
    startRecall(body.cls, vid);
    queueChanged();
    return { ok: true, id: recall.id };
  } else return { ok: false, error: 'bad request' };
  if (queue.length >= QUEUE_MAX || queue.filter((q) => q.ip === ip).length >= QUEUE_PER_IP) return { ok: false, status: 429, error: 'busy' };
  if (cmd.cmd === 'record') {
    // a visitor's patient change is shared by everyone; put the default patient back after 5 quiet minutes,
    // so the next visitor (and the live side of a recall replay) sees the beds the recorded runs used
    const bed = cmd.bed, def = DEFAULT_RECORDS[bed - 1];
    clearTimeout(recordTimers[bed]);
    recordTimers[bed] = cmd.name === def ? null : setTimeout(() => { recordTimers[bed] = null; if (gw && st.live) sendCmd({ cmd: 'record', bed, name: def }, { auto: true }); }, RECORD_RESET_MS);
  }
  if (cmd.cmd === 'noise') {
    const bed = cmd.bed;
    leadTimers[bed] = setTimeout(() => { leadTimers[bed] = null; if (gw && st.live) sendCmd({ cmd: 'noise', bed, mode: 0 }, { auto: true }); }, LEAD_OFF_MS);
  }
  cmd.id = ++cmdId;
  queue.push({ cmd, ip, at: Date.now() });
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
    if (req.socket.setKeepAlive) req.socket.setKeepAlive(true, 10000);   // a browser that vanished without closing is noticed
    const v = url.searchParams.get('v');
    res.vid = v && VID_RE.test(v) ? v : 'anon-' + Math.random().toString(36).slice(2);
    clients.add(res);
    clearTimeout(rqLeave[res.vid]); delete rqLeave[res.vid];
    send(res, 'init', {
      live: st.live, liveSince: st.liveSince, bootStartedAt: st.bootStartedAt, now: Date.now(),
      hello: st.hello, status: st.status, info: st.info, snap: st.snap, probe: st.probe,
      ecg: st.ecg, beats: st.beats, events: st.events, console: st.console, cmds: st.cmds, recall: recallView(res), gwDown: gwDown && gwDown.at,
      replay: st.live ? null : replay, viewers: liveVids().size, queue: queueView(res),
    });
    viewersNow(true);
    const ka = setInterval(() => { if (alive(res)) res.write(': ka\n\n'); else bye(); }, 15000);
    let gone = false;
    const bye = () => {
      if (gone) return; gone = true;
      clearInterval(ka); clients.delete(res); viewersNow();
      // this visitor's queued replay goes when the visitor does (after a short grace for a reconnect)
      const id = res.vid;
      if (rq.some((q) => q.vid === id) && !liveVids().has(id)) {
        clearTimeout(rqLeave[id]);
        rqLeave[id] = setTimeout(() => { delete rqLeave[id]; if (!liveVids().has(id)) dropQueued(id); }, RQ_GRACE_MS);
      }
    };
    req.on('close', bye); res.on('close', bye); res.on('error', bye);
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
      try { r = command(JSON.parse(body) || {}, req.headers['fly-client-ip'] || req.socket.remoteAddress); }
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
