'use strict';
// Steadybeat station: renders what gatewayd (on QNX) streams through the web server.
const FS = 360, LAG = 1.5 * FS, WIN = 6 * FS, RING = 8192;
const ALARMS = ['ASYSTOLE', 'V-TACH', 'BRADY', 'TACHY', 'DETECTOR DOWN', 'CLASSIFIER DOWN', 'SIGNAL DOWN', 'LEAD OFF'];
const TECH = new Set(['DETECTOR DOWN', 'CLASSIFIER DOWN', 'SIGNAL DOWN', 'LEAD OFF']);
const PROCS = [
  ['ecgd', 0, 'ECG driver, /dev/ecg/1-4'],
  ['qrsd', 1, 'beat detector'], ['qrsd', 2, 'beat detector'],
  ['qrsd', 3, 'beat detector'], ['qrsd', 4, 'beat detector'],
  ['beatnet', 0, 'beat classifier'],
  ['alarmd', 0, 'alarm engine'],
  ['faultd', 0, 'fault injector'],
  ['gatewayd', 0, 'network gateway'],
];
const TARGETS = new Set(['ecgd', 'qrsd', 'beatnet', 'alarmd']);
const SIGNAME = { 11: 'SIGSEGV', 9: 'SIGKILL', 6: 'SIGABRT' };
const $ = (s, el = document) => el.querySelector(s);

// ---------- state ----------
let mode = 'connecting';         // connecting | replay | live
let fsrv = FS;
const beds = {};
function newBed(b) {
  return { b, ring: new Int16Array(RING), have: new Int32Array(RING).fill(-1), latest: -1, gain: 200,
    beats: [], lastBeatId: -1, clockI: null, clockT: 0, info: null, snap: null, el: null, lo: undefined, hi: undefined };
}
let procs = {};                  // key name:bed -> comp
let downSince = {};              // key -> time it was seen dying

// ---------- DOM: beds ----------
const tpl = $('#bed-tpl');
for (let b = 1; b <= 4; b++) {
  beds[b] = newBed(b);
  const el = tpl.content.firstElementChild.cloneNode(true);
  $('.bed-n', el).textContent = 'Bed ' + b;
  $('.beds').appendChild(el);
  beds[b].el = el;
  beds[b].cv = $('canvas', el);
}
function resetBeds() {
  for (let b = 1; b <= 4; b++) { const o = beds[b]; Object.assign(beds[b], newBed(b), { el: o.el, cv: o.cv }); }
}

// ---------- DOM: process table ----------
const tbody = $('#procs');
for (const [name, bed, desc] of PROCS) {
  const key = name + ':' + bed;
  const tr = document.createElement('tr');
  tr.dataset.key = key;
  const label = bed ? name + ' ' + bed : name;
  let acts = '';
  if (TARGETS.has(name)) {
    acts = '<button class="kill" data-mode="segv" title="Send SIGSEGV: a crash">SIGSEGV</button>' +
      '<button class="kill" data-mode="kill" title="Send SIGKILL">SIGKILL</button>' +
      (name === 'qrsd' ? '<button class="kill" data-mode="hang" title="Freeze it without killing it">Hang</button>' : '');
  }
  tr.innerHTML = '<td><span class="pn">' + label + '</span><span class="pd">' + desc + '</span></td>' +
    '<td class="n pid">-</td><td class="n rs">-</td><td><div class="acts">' + acts + '</div></td>';
  tr.querySelectorAll('button').forEach((btn) => btn.addEventListener('click', () => {
    post({ cmd: 'crash', name, bed, mode: btn.dataset.mode }, btn);
  }));
  tbody.appendChild(tr);
}
function setButtons() {
  const off = mode !== 'live';
  document.querySelectorAll('.kill, #probe-btn').forEach((b) => {
    b.disabled = off;
    if (off) b.title = 'Available once QNX has booted';
  });
}

async function post(body, btn) {
  if (btn) { btn.disabled = true; setTimeout(() => { if (mode === 'live') btn.disabled = false; }, 800); }
  try {
    const r = await fetch('/api/cmd', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!j.ok) log(j.error === 'one at a time' ? 'Too fast: one command at a time, please.' : 'Not sent: ' + j.error, 'bad');
  } catch { log('Not sent: the server did not answer.', 'bad'); }
}
$('#probe-btn').addEventListener('click', (e) => post({ cmd: 'probe' }, e.currentTarget));

// ---------- event log ----------
const logEl = $('#log');
function hhmmss(t) { return new Date(t).toTimeString().slice(0, 8); }
function log(text, cls = '', t = Date.now()) {
  const empty = $('.empty', logEl); if (empty) empty.remove();
  const li = document.createElement('li');
  if (cls) li.className = cls;
  li.innerHTML = '<time>' + hhmmss(t) + '</time><span></span>';
  li.lastChild.textContent = text;
  logEl.prepend(li);
  while (logEl.children.length > 80) logEl.lastChild.remove();
}
function logEmpty() { logEl.innerHTML = '<li class="empty">Nothing yet. Press a button above.</li>'; }
logEmpty();

// ---------- console ----------
const conEl = $('#console');
function consoleLine(e) {
  const atBottom = conEl.scrollHeight - conEl.scrollTop - conEl.clientHeight < 30;
  const div = document.createElement('div');
  if (/terminated|Error|DOWN|watchdog/i.test(e.line)) div.className = 'bad';
  div.innerHTML = '<span class="t"></span>';
  div.firstChild.textContent = hhmmss(e.t) + ' ';
  div.append(e.line);
  conEl.appendChild(div);
  while (conEl.children.length > 200) conEl.firstChild.remove();
  if (atBottom) conEl.scrollTop = conEl.scrollHeight;
  const m = e.line.match(/Component 'sb-([a-z]+)(\d?)' \(pid (\d+)\) terminated by uncaught signal (\d+)/);
  if (m && !e.old) {
    const key = m[1] + ':' + (m[2] || 0);
    downSince[key] = Date.now();
    const sig = SIGNAME[m[4]] || 'signal ' + m[4];
    log(label(key) + ' (pid ' + m[3] + ') died of ' + sig + '. SLM is restarting it.', 'bad', e.t);
    markDown(key, true);
  }
}
function label(key) { const [n, b] = key.split(':'); return +b ? n + ' ' + b : n; }

// ---------- message handlers ----------
function onEcg(m) {
  const o = beds[m.b]; if (!o) return;
  o.gain = m.g || o.gain;
  for (let k = 0; k < m.s.length; k++) {
    const i = m.i + 2 * k, slot = (i >> 1) % RING;
    o.ring[slot] = m.s[k]; o.have[slot] = i;
  }
  const last = m.i + 2 * (m.s.length - 1);
  if (last > o.latest) o.latest = last;
  // playback clock, kept LAG samples behind the newest sample
  const now = performance.now(), target = o.latest - LAG;
  if (o.clockI === null) { o.clockI = target; o.clockT = now; return; }
  const pos = o.clockI + (now - o.clockT) * FS / 1000;
  if (Math.abs(target - pos) > 2 * FS) { o.clockI = target; o.clockT = now; }
  else { o.clockI = pos + (target - pos) * 0.08; o.clockT = now; }
}
function onSnap(m) {
  const o = beds[m.b]; if (!o) return;
  if (!m.ok) { o.snapDown = true; renderBed(o); return; }
  o.snapDown = false;
  for (const [id, r, cls] of m.beats || []) if (id > o.lastBeatId) { o.beats.push({ id, r, cls }); o.lastBeatId = id; }
  if (o.beats.length > 120) o.beats.splice(0, o.beats.length - 120);
  const prev = o.snap;
  o.snap = m;
  if (prev && m.resumed > prev.resumed && mode === 'live')
    log('qrsd ' + m.b + ' resumed from its checkpoint in alarmd; no beats skipped.', 'good');
  for (const e of m.events || []) onEvent(m.b, e);
  renderBed(o);
}
function onEvent(b, e, t) {
  if (mode !== 'live' && !t) return;
  if (e.on) {
    const extra = e.latency_ms >= 0 ? ', ' + e.latency_ms + ' ms after the beat that triggered it' : '';
    const val = /TACH|BRADY/.test(e.type) && e.value > 0 ? ' (' + e.value + ' bpm)' : '';
    log('Bed ' + b + ': ' + e.type + val + ' raised' + extra + '.', 'bad', t);
  } else log('Bed ' + b + ': ' + e.type + ' cleared.', 'good', t);
}
function onInfo(m) {
  const o = beds[m.b]; if (!o) return;
  o.info = m;
  $('.rec', o.el).textContent = 'MIT-BIH ' + m.record;
}
function onStatus(m) {
  if (!m.ok) return;
  for (const c of m.comp) {
    const key = c.name + ':' + c.bed, prev = procs[key];
    procs[key] = c;
    const tr = tbody.querySelector('tr[data-key="' + key + '"]');
    if (!tr) continue;
    tr.querySelector('.pid').textContent = c.pid;
    tr.querySelector('.rs').textContent = Math.max(0, c.starts - 1);
    if (prev && prev.pid !== c.pid && mode === 'live') {
      log(label(key) + ' is back as pid ' + c.pid + '.', 'good');
      delete downSince[key];
    }
    if (prev && c.watchdog > prev.watchdog && mode === 'live')
      log('Watchdog: ' + label(key) + ' stopped reporting, so faultd killed it.', 'bad');
    if (!downSince[key]) markDown(key, false);
  }
}
function markDown(key, down) {
  const tr = tbody.querySelector('tr[data-key="' + key + '"]');
  if (tr) tr.classList.toggle('down', down);
}
function onProbe(m) {
  const k = $('#probe-kill'), o = $('#probe-open');
  k.textContent = 'refused, ' + m.kill.result; k.classList.toggle('bad', m.kill.result === 'EOK');
  o.textContent = 'refused, ' + m.open.result; o.classList.toggle('bad', m.open.result === 'EOK');
  if (m.kill.result === 'EOK') k.textContent = 'ALLOWED';
  if (m.open.result === 'EOK') o.textContent = 'ALLOWED';
}
function onCmd(m) {
  if (m.cmd === 'crash') {
    const sig = { segv: 'SIGSEGV', kill: 'SIGKILL', hang: 'a hang' }[m.mode];
    log('Someone sent ' + sig + ' to ' + (m.name === 'qrsd' ? 'qrsd ' + m.bed : m.name) + '.', 'cmd');
  } else if (m.cmd === 'probe') log('Someone re-ran the security probe.', 'cmd');
}
function onAck(m) { if (m.result !== 'OK' && m.result !== 'EOK') log('faultd answered ' + m.result + ' to command ' + m.id + '.', 'bad'); }
function handle(type, m) {
  switch (type) {
    case 'ecg': onEcg(m); break;
    case 'snap': onSnap(m); break;
    case 'info': onInfo(m); break;
    case 'status': onStatus(m); break;
    case 'probe': onProbe(m); break;
    case 'hello': fsrv = m.fs; break;
    case 'cmd': onCmd(m); break;
    case 'ack': onAck(m); break;
    case 'console': consoleLine(m); break;
  }
}

// ---------- bed rendering ----------
function renderBed(o) {
  const s = o.snap, el = o.el;
  const hr = s && s.hr > 0 ? s.hr : null;
  $('.hr-v', el).textContent = hr ?? '--';
  const ul = $('.alarms', el);
  const names = [];
  if (o.snapDown) names.push('ALARM ENGINE RESTARTING');
  else if (s) for (let i = 0; i < ALARMS.length; i++) if (s.active & (1 << i)) names.push(ALARMS[i]);
  const sig = names.join('|');
  if (ul.dataset.sig !== sig) {
    ul.dataset.sig = sig;
    ul.innerHTML = '';
    for (const n of names) {
      const li = document.createElement('li');
      li.textContent = n;
      if (TECH.has(n) || n.startsWith('ALARM ENGINE')) li.className = 'tech';
      ul.appendChild(li);
    }
    if (!names.length && s) { const li = document.createElement('li'); li.className = 'ok'; li.textContent = 'No alarms'; ul.appendChild(li); }
  }
  el.classList.toggle('alarm', names.some((n) => !TECH.has(n) && !n.startsWith('ALARM')));
  if (s) {
    $('.c-beats', el).textContent = s.beats_total.toLocaleString('en-US');
    $('.c-v', el).textContent = s.v_total.toLocaleString('en-US');
    $('.c-res', el).textContent = Math.max(0, s.qrsd_starts - 1);
    $('.c-lost', el).textContent = s.gaps;
  }
}

const CLS_COLOR = { V: '#c22f0e', N: '#5d5c58', '?': '#7f5600' };
function draw() {
  const now = performance.now();
  for (let b = 1; b <= 4; b++) {
    const o = beds[b], cv = o.cv;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = cv.clientWidth, h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    // ECG paper: 0.2 s major lines
    c.strokeStyle = 'rgba(23,24,26,0.06)'; c.lineWidth = 1; c.beginPath();
    const right = o.clockI === null ? 0 : Math.min(o.clockI + (now - o.clockT) * FS / 1000, o.latest);
    const left = right - WIN, px = w / WIN;
    for (let g = Math.ceil(left / 72) * 72; g <= right; g += 72) { const x = Math.round((g - left) * px) + 0.5; c.moveTo(x, 0); c.lineTo(x, h); }
    for (let y = h / 2 % 18; y < h; y += 18) { c.moveTo(0, Math.round(y) + 0.5); c.lineTo(w, Math.round(y) + 0.5); }
    c.stroke();
    if (o.clockI === null) continue;
    // vertical range: grows at once to fit the visible signal, shrinks slowly (no clipped peaks, no jumpy rescaling)
    let cnt = 0, lo = Infinity, hi = -Infinity;
    for (let i = (Math.ceil(left) >> 1) << 1; i <= right; i += 2) { const sl = (i >> 1) % RING; if (o.have[sl] === i) { const v = o.ring[sl]; if (v < lo) lo = v; if (v > hi) hi = v; cnt++; } }
    if (!cnt) { const note = $('.trace-note', o.el); note.textContent = 'no signal'; continue; }
    const minSpan = 1.2 * o.gain, mid = (lo + hi) / 2;
    if (hi - lo < minSpan) { lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
    o.lo = o.lo === undefined || lo < o.lo ? lo : o.lo + (lo - o.lo) * 0.02;
    o.hi = o.hi === undefined || hi > o.hi ? hi : o.hi + (hi - o.hi) * 0.02;
    const top = 24, bot = h - 6;
    const yOf = (v) => top + (bot - top) * (o.hi - v) / (o.hi - o.lo);
    c.strokeStyle = '#17181a'; c.lineWidth = 1.4; c.lineJoin = 'round'; c.beginPath();
    let pen = false, tail = 0;
    for (let i = (Math.ceil(left) >> 1) << 1; i <= right; i += 2) {
      const sl = (i >> 1) % RING;
      if (o.have[sl] !== i) { pen = false; tail++; continue; }
      tail = 0;
      const x = (i - left) * px, y = yOf(o.ring[sl]);
      if (pen) c.lineTo(x, y); else { c.moveTo(x, y); pen = true; }
    }
    c.stroke();
    $('.trace-note', o.el).textContent = tail > 90 ? 'no signal' : '';
    const fade = c.createLinearGradient(0, 0, 16, 0); fade.addColorStop(0, '#f4f1ea'); fade.addColorStop(1, '#f4f1ea00');
    c.fillStyle = fade; c.fillRect(0, top - 2, 16, h - top + 2);
    // beat labels
    c.font = '500 11px "IBM Plex Mono", monospace'; c.textAlign = 'center';
    for (const bt of o.beats) {
      if (bt.r < left || bt.r > right || o.have[(bt.r >> 1) % RING] !== bt.r - (bt.r & 1)) continue;
      const x = (bt.r - left) * px;
      c.fillStyle = CLS_COLOR[bt.cls] || '#5d5c58';
      c.fillText(bt.cls, x, 11);
    }
  }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

// ---------- live chip ----------
function setMode(m, text) {
  mode = m;
  const chip = $('#chip');
  chip.dataset.state = m;
  $('#chip-text').textContent = text;
  setButtons();
  document.querySelectorAll('.trace').forEach((t) => t.classList.toggle('replay', m === 'replay'));
}

// ---------- replay while QNX boots ----------
let replayTimer = null;
function startReplay(lines) {
  stopReplay();
  if (!lines || !lines.length) { setMode('booting', 'QNX is booting'); return; }
  setMode('replay', 'QNX is booting · showing a recording');
  resetBeds();
  const PRE = 6500;   // start with a full screen of trace
  let k = 0, t0 = performance.now() - PRE;
  const step = () => {
    const el = performance.now() - t0;
    while (k < lines.length && lines[k].ms <= el) {
      const L = lines[k++];
      if (L.m) handle(L.m.t, L.m);
    }
    if (k >= lines.length) { k = 0; t0 = performance.now() - PRE; resetBeds(); }
  };
  replayTimer = setInterval(step, 40);
}
function stopReplay() { if (replayTimer) clearInterval(replayTimer); replayTimer = null; }

// ---------- server events ----------
function connect() {
  const es = new EventSource('/events');
  es.addEventListener('init', (ev) => {
    const d = JSON.parse(ev.data);
    resetBeds();
    if (d.live) {
      stopReplay();
      setMode('live', 'Live from QNX');
      applyState(d);
    } else startReplay(d.replay);
    conEl.innerHTML = '';
    for (const e of d.console || []) consoleLine({ ...e, old: true });
  });
  es.addEventListener('live', (ev) => {
    const d = JSON.parse(ev.data);
    if (d.live) { stopReplay(); resetBeds(); setMode('live', 'Live from QNX'); log('QNX is up. Live data from here on.', 'good'); }
    else { setMode('booting', 'QNX is restarting'); }
  });
  es.addEventListener('boot', () => { conEl.innerHTML = ''; });
  for (const t of ['ecg', 'snap', 'info', 'status', 'probe', 'hello', 'cmd', 'ack', 'console']) {
    es.addEventListener(t, (ev) => { if (mode === 'live' || t === 'console') handle(t, JSON.parse(ev.data)); });
  }
  es.onerror = () => { if (mode === 'live') setMode('connecting', 'Reconnecting'); };
}
function applyState(d) {
  if (d.hello) handle('hello', d.hello);
  for (const b in d.info) onInfo(d.info[b]);
  if (d.status) onStatus(d.status);
  if (d.probe) onProbe(d.probe);
  for (const b in d.ecg) for (const m of d.ecg[b]) onEcg(m);
  for (const b in d.beats) {
    const o = beds[b];
    for (const [id, r, cls] of d.beats[b]) if (id > o.lastBeatId) { o.beats.push({ id, r, cls }); o.lastBeatId = id; }
  }
  for (const b in d.snap) { const s = { ...d.snap[b], beats: [], events: [] }; onSnap(s); }
  const ev = (d.events || []).slice(-8);
  for (const e of ev) onEvent(e.b, e, e.at);
}
connect();

// ---------- evidence (every number comes from numbers.json) ----------
fetch('/numbers.json').then((r) => r.json()).then((n) => {
  if (n.probe && $('#probe-kill').textContent === '…') onProbe(n.probe);
  const ul = $('#evidence');
  for (const it of n.evidence) {
    const li = document.createElement('li');
    li.innerHTML = '<b></b><span></span>';
    li.firstChild.textContent = it.value;
    li.lastChild.innerHTML = it.html;
    ul.appendChild(li);
  }
}).catch(() => {});
