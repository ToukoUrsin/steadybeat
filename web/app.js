'use strict';
// Steadybeat station: renders what gatewayd (on QNX) streams through the web server.
const FS = 360, LAG = 1.5 * FS, WIN = 6 * FS, RING = 8192;
const ALARMS = ['ASYSTOLE', 'V-TACH', 'BRADY', 'TACHY', 'DETECTOR DOWN', 'CLASSIFIER DOWN', 'SIGNAL DOWN', 'LEAD OFF'];
const TECH = new Set(['DETECTOR DOWN', 'CLASSIFIER DOWN', 'SIGNAL DOWN', 'LEAD OFF']);
// IEC 60601-1-8 priorities: high (red), medium (yellow); technical alarms are shown outlined in cyan
const HIGH = new Set(['ASYSTOLE', 'V-TACH']), MEDIUM = new Set(['BRADY', 'TACHY']);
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
// this tab's visitor id: the server counts viewers and queues replays by it (one queued replay per visitor)
const VID = (() => {
  const make = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => (x % 36).toString(36)).join('');
  try { let v = sessionStorage.getItem('sb-vid'); if (!v || !/^[a-z0-9]{12}$/.test(v)) { v = make(); sessionStorage.setItem('sb-vid', v); } return v; } catch { return make(); }
})();

// ---------- state ----------
let mode = 'connecting';         // connecting | replay | live
let fsrv = FS;
const beds = {};
function newBed(b) {
  return { b, ring: new Int16Array(RING), have: new Int32Array(RING).fill(-1), latest: -1, gain: 200,
    beats: [], lastBeatId: -1, first: -1, clockI: null, clockT: 0, info: null, snap: null, el: null, lo: undefined, hi: undefined,
    snapDown: false, snapDownSince: 0, snapAt: 0, latch: {} };
}
let procs = {};                  // key name:bed -> comp
let downSince = {};              // key -> time it was seen dying
let alarmdDiedAt = 0;            // last time SLM reported the alarm engine dead (this page's clock)

// ---------- DOM: beds ----------
const tpl = $('#bed-tpl');
for (let b = 1; b <= 4; b++) {
  beds[b] = newBed(b);
  const el = tpl.content.firstElementChild.cloneNode(true);
  $('.bed-n', el).textContent = 'Bed ' + b;
  $('.beds').insertBefore(el, $('.beds .legend'));
  beds[b].el = el;
  beds[b].cv = $('canvas', el);
  // crash this bed's detector while watching its trace (the same command as the qrsd row below)
  const bk = $('.bed-kill', el);
  bk.setAttribute('aria-label', 'Crash its detector, bed ' + b + ' (SIGSEGV to qrsd ' + b + ')');
  // what happened shows on the card itself: crashed, then back from its checkpoint (from the QNX console)
  const note = document.createElement('span'); note.className = 'bed-note'; note.setAttribute('role', 'status'); bk.before(note);
  beds[b].note = note;
  bk.addEventListener('click', () => {
    beds[b].crashAt = Date.now(); clearTimeout(beds[b].noteT);
    note.textContent = 'Sending SIGSEGV to its detector…'; note.className = 'bed-note on';
    post({ cmd: 'crash', name: 'qrsd', bed: b, mode: 'segv' }, bk).then((j) => {
      if (j && !j.ok && j.error !== 'one at a time') { beds[b].crashAt = 0; note.textContent = 'Not sent'; note.className = 'bed-note on bad'; }
    });
    // no word from QNX within 8 s: clear the note rather than guess
    beds[b].noteT = setTimeout(() => { if (beds[b].crashAt && !beds[b].termAt) note.className = 'bed-note'; }, 8000);
    beds[b].termAt = 0;
  });
}
// each bed's counters wait one press away, so the first screen shows heart rates and traces only
const countsBtn = $('#counts-btn');
if (countsBtn) countsBtn.addEventListener('click', () => {
  const on = $('.beds').classList.toggle('show-counts');
  countsBtn.setAttribute('aria-pressed', String(on));
  countsBtn.textContent = on ? 'Hide each bed\'s counters' : 'Show each bed\'s counters';
});
function resetBeds() {
  if (typeof seenEv !== 'undefined') seenEv.clear();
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
      (name === 'qrsd' || name === 'alarmd' ? '<button class="kill" data-mode="hang" title="Freeze it without killing it">Hang</button>' : '');
  }
  tr.innerHTML = '<td><span class="pn">' + label + '</span><span class="pd">' + desc + '</span></td>' +
    '<td class="n pid">-</td><td class="n rs">-</td><td><div class="acts">' + acts + '</div></td>';
  tr.querySelectorAll('button').forEach((btn) => btn.addEventListener('click', () => {
    post({ cmd: 'crash', name, bed, mode: btn.dataset.mode }, btn);
  }));
  tbody.appendChild(tr);
}
// ---------- DOM: patient controls ----------
let RECS = [];
const pats = $('#pats');
fetch('/records.json').then((r) => r.json()).then((list) => {
  RECS = list;
  for (let b = 1; b <= 4; b++) {
    const tr = document.createElement('tr');
    tr.dataset.bed = b;
    tr.innerHTML = '<td><span class="pn">Bed ' + b + '</span></td><td><select class="rec-sel" aria-label="Recording on bed ' + b + '"></select></td>' +
      '<td><div class="acts"><button class="kill lead" title="Disconnect this bed\'s ECG lead for 8 s">Pull lead</button></div></td>';
    const sel = $('select', tr);
    for (const r of list) sel.add(new Option(r.name + ' · ' + r.desc, r.name));
    sel.addEventListener('change', () => post({ cmd: 'record', bed: b, name: sel.value }, sel));
    $('.lead', tr).addEventListener('click', (e) => { if (!e.currentTarget.classList.contains('on')) post({ cmd: 'lead', bed: b }, e.currentTarget); });
    pats.appendChild(tr);
    if (beds[b].info) syncRec(b);
  }
  setButtons();
}).catch(() => {});
function syncRec(b) {
  const sel = pats.querySelector('tr[data-bed="' + b + '"] select'), rec = beds[b].info && beds[b].info.record;
  if (!sel || !rec || document.activeElement === sel) return;
  if (![...sel.options].some((o) => o.value === rec)) sel.add(new Option(rec, rec));
  sel.value = rec;
}
function recDesc(name) { const r = RECS.find((x) => x.name === name); return r ? ' (' + r.desc + ')' : ''; }

function setButtons() {
  const off = mode !== 'live';
  document.querySelectorAll('.kill, #probe-btn, .rec-sel').forEach((b) => {
    b.disabled = off;
    if (off) b.title = 'Available once QNX has booted'; else b.removeAttribute('title');
  });
  rcButtons();   // the replay buttons: start, queue or wait
}

async function post(body, btn, retry = 2) {
  lastTap = Date.now();
  if (btn) { btn.disabled = true; setTimeout(() => { if (mode === 'live' && !btn.classList.contains('on')) btn.disabled = false; }, 800); }
  try {
    const r = await fetch('/api/cmd', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, v: VID }) });
    const j = await r.json();
    // someone else's command got in first: try again shortly instead of dropping the click
    if (!j.ok && j.error === 'one at a time' && retry > 0) return new Promise((res) => setTimeout(() => res(post(body, null, retry - 1)), 450));
    if (!j.ok) log(j.error === 'busy' ? 'Busy: many commands are waiting for QNX. Try again in a second.' : 'Not sent: ' + j.error + '.', 'bad');
    return j;
  } catch { log('Not sent: the server did not answer.', 'bad'); return { ok: false, error: 'the server did not answer' }; }
}
$('#probe-btn').addEventListener('click', (e) => post({ cmd: 'probe' }, e.currentTarget));

// ---------- stale data: gatewayd is connected but nothing arrives (a frozen gatewayd) ----------
let lastData = 0;
setInterval(() => {
  // a "not answering" badge needs its 1 s to pass, and goes when snapshots stop coming at all (the feed is paused, not alarmd)
  for (let b = 1; b <= 4; b++) { const o = beds[b]; if (o.snapDown) { if (mode !== 'live' || Date.now() - o.snapAt > 3000) o.snapDown = false; renderBed(o); } }
  if (mode !== 'live' || gwDownAt || !lastData) return;
  const chip = $('#chip'), quiet = Date.now() - lastData;
  if (quiet > 2000) { chip.dataset.state = 'gw'; $('#chip-text').textContent = 'No new data from QNX for ' + Math.floor(quiet / 1000) + ' s'; }
  else if (chip.dataset.state === 'gw') { chip.dataset.state = 'live'; $('#chip-text').textContent = 'Live from QNX'; }
}, 500);

// ---------- event log ----------
const logEl = $('#log');
function hhmmss(t) { return new Date(t).toTimeString().slice(0, 8); }
// newest first, ordered by the server's clock (commands, console lines and alarms arrive
// on different paths and can overtake each other)
function log(text, cls = '', t = Date.now()) {
  const empty = $('.empty', logEl); if (empty) empty.remove();
  const li = document.createElement('li');
  if (cls) li.className = cls;
  li.dataset.t = t;
  li.innerHTML = '<time>' + hhmmss(t) + '</time><span></span>';
  li.lastChild.textContent = text;
  let after = null;
  for (const x of logEl.children) if (+x.dataset.t <= t) { after = x; break; }   // same time: the later message goes on top
  logEl.insertBefore(li, after);
  while (logEl.children.length > 80) logEl.lastChild.remove();
  toast(text, cls, t);
}
// phones: the feed is far below the buttons, so for a few seconds after your own tap
// the newest lines also show in a strip at the bottom of the screen
let lastTap = 0;
const narrow = window.matchMedia('(max-width: 700px)');
function toast(text, cls, t) {
  const el = $('#toast');
  if (!el || !narrow.matches || Date.now() - lastTap > 15000 || t < lastTap - 1000) return;
  const wait = 2500 - (Date.now() - (el._at || 0));
  if (wait > 0 && el._at >= lastTap) {   // let the first message after a tap be read, then show the newest one
    el._next = [text, cls, t]; clearTimeout(el._q);
    el._q = setTimeout(() => { const n = el._next; el._next = null; el._at = 0; if (n) toast(n[0], n[1], n[2]); }, wait);
    return;
  }
  el._at = Date.now();
  el.textContent = text;
  el.className = 'toast show' + (cls ? ' ' + cls : '');
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.className = 'toast'; }, 4000);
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
  feedFromConsole(e);
}
// what the feed says about a console line (the console is the record of what happened)
const twinSeen = new Set();
function feedFromConsole(e) {
  const L = e.line, t = e.t;
  let m;
  // the twin's live side: when each process died and came back (server clock)
  const tk = t + '|' + L;
  if (window.Twin && !twinSeen.has(tk)) {
    twinSeen.add(tk);
    if ((m = L.match(/Component 'sb-([a-z]+)(\d?)' \(pid \d+\) terminated/))) Twin.down(m[1] + ':' + (m[2] || 0), t);
    else if ((m = L.match(/^qrsd bed (\d): (?:resumed from checkpoint|fresh start|alarmd's crash-loop breaker)/))) Twin.back('qrsd:' + m[1], t);
    else if ((m = L.match(/^ecgd: resumed/))) Twin.back('ecgd:0', t);
    else if ((m = L.match(/^alarmd: start #(\d+)/)) && +m[1] > 1) Twin.back('alarmd:0', t);
    if (twinSeen.size > 2000) twinSeen.clear();
  }
  if ((m = L.match(/^alarmd: bed (\d) (.+?) (ON|off)\b/))) alarmT[m[1] + '|' + m[2] + '|' + (m[3] === 'ON' ? 1 : 0)] = t;
  // a bed crashed from its card: say on the card when SLM saw it die, then when it is back
  if ((m = L.match(/Component 'sb-qrsd(\d)' \(pid \d+\) terminated/)) && beds[m[1]] && beds[m[1]].note && beds[m[1]].crashAt && !beds[m[1]].termAt && Date.now() - beds[m[1]].crashAt < 30000) {
    const bd = beds[m[1]]; bd.termAt = Date.now(); clearTimeout(bd.noteT);
    bd.note.textContent = 'Detector crashed · SLM restarting it'; bd.note.className = 'bed-note on bad';
    bd.noteT = setTimeout(() => { bd.note.className = 'bed-note'; }, 20000);
  }
  if ((m = L.match(/^qrsd bed (\d): (resumed from checkpoint|fresh start)/)) && beds[m[1]] && beds[m[1]].note && beds[m[1]].crashAt && Date.now() - beds[m[1]].crashAt < 30000) {
    const bd = beds[m[1]], s = (Date.now() - bd.crashAt) / 1000;
    bd.crashAt = 0; clearTimeout(bd.noteT);
    bd.note.textContent = 'Back after ' + s.toFixed(1) + ' s · ' + (m[2] === 'fresh start' ? 'started fresh' : 'resumed from its checkpoint'); bd.note.className = 'bed-note on good';
    bd.noteT = setTimeout(() => { bd.note.className = 'bed-note'; }, 10000);
  }
  const back = (key) => { delete downSince[key]; if (!e.old) markDown(key, false); };
  if ((m = L.match(/Component 'sb-([a-z]+)(\d?)' \(pid (\d+)\) terminated (?:by uncaught signal (\d+)|unexpectedly)/))) {
    const key = m[1] + ':' + (m[2] || 0);
    const how = m[4] ? 'died of ' + (SIGNAME[m[4]] || 'signal ' + m[4]) : 'exited';
    log(label(key) + ' (pid ' + m[3] + ') ' + how + '. SLM is restarting it.', 'bad', t);
    if (!e.old) { downSince[key] = Date.now(); markDown(key, true); if (key === 'alarmd:0') alarmdDiedAt = Date.now(); if (key === 'alarmd:0') for (let b = 1; b <= 4; b++) renderBed(beds[b]); }
  } else if ((m = L.match(/^faultd: watchdog spares qrsd(\d) pid \d+: silent (\d+) ms(?:.*kernel: ([^)]*))?/))) {
    log('Watchdog: qrsd ' + m[1] + ' silent for ' + m[2] + ' ms, but the QNX kernel reports ' + (m[3] || 'it runnable') + ': waiting, not stuck. Left running.', '', t);
  } else if ((m = L.match(/^faultd: watchdog (alarmd|ecgd|gatewayd) pid (\d+) silent (\d+) ms, kernel: (.*?)(?:, CPU (\d+) of the last (\d+) ms: (\w+))?$/))) {
    const why = m[7] === 'spinning' ? 'It used ' + (m[5] / 1000).toFixed(1) + ' s of CPU in the last ' + (m[6] / 1000).toFixed(1) + ' s: spinning in a loop, so faultd killed it.'
      : m[7] === 'silent' ? 'Runnable but silent for 10 s, so faultd killed it.' : 'Not running and not waiting for the CPU: stuck, so faultd killed it.';
    log('Watchdog: ' + m[1] + ' silent for ' + (m[3] / 1000).toFixed(1) + ' s (QNX kernel: ' + m[4] + '). ' + why, 'bad', t);
  } else if ((m = L.match(/^faultd: watchdog qrsd(\d) pid (\d+)(?:, kernel: (.*))?/))) {
    log('Watchdog: qrsd ' + m[1] + ' silent for 1.5 s. ' + (m[3] ? 'The QNX kernel reports ' + m[3] + ': stuck' : 'Stuck') + ', so faultd killed it.', 'bad', t);
  } else if ((m = L.match(/^qrsd bed (\d): resumed from checkpoint at sample (\d+)/))) {
    log('qrsd ' + m[1] + ' is back and resumed from its checkpoint at sample ' + (+m[2]).toLocaleString('en-US') + '. No beat skipped.', 'good', t);
    back('qrsd:' + m[1]);
  } else if ((m = L.match(/^qrsd bed (\d): fresh start/))) {
    log('qrsd ' + m[1] + ' started without a checkpoint.', '', t);
    back('qrsd:' + m[1]);
  } else if ((m = L.match(/^ecgd: resumed, \d+ beds, driver start #(\d+)/))) {
    log('ecgd is back (start ' + m[1] + ') and read the samples it missed from the front-end ring. No gap.', 'good', t);
    back('ecgd:0');
  } else if ((m = L.match(/^ecgd: bed (\d) lost samples (\d+)-(\d+)/))) {
    log('Bed ' + m[1] + ': ' + (m[3] - m[2]) + ' samples lost: the driver was down longer than the 30 s ring.', 'bad', t);
  } else if ((m = L.match(/^alarmd: start #(\d+)/)) && +m[1] > 1) {
    log('alarmd is back (start ' + m[1] + ') with every bed\'s state intact in shared memory.', 'good', t);
    back('alarmd:0');
  } else if ((m = L.match(/^gatewayd: (\d+) bad requests kept \((\d+) KB, limit (\d+) KB\)/))) {
    log('gatewayd has kept ' + m[1] + ' bad requests (' + (+m[2]).toLocaleString('en-US') + ' KB) and never freed them. Its limit: ' + (+m[3]).toLocaleString('en-US') + ' KB.', 'bad', t);
  } else if ((m = L.match(/^gatewayd: uptime clock went backwards/))) {
    log(t && scribbleAt && t - scribbleAt >= 0 && t - scribbleAt < 60000 ? 'The random writes corrupted a value gatewayd checks: its uptime assert fired and gatewayd aborts.' : 'gatewayd\'s 32-bit uptime clock wrapped and its assert fired. gatewayd aborts.', 'bad', t);
  } else if ((m = L.match(/^gatewayd: scribble: (\d+) random 8-byte writes over (\d+) KB/))) {
    scribbleAt = t || Date.now();
    log('gatewayd: ' + m[1] + ' random writes over all ' + (+m[2]).toLocaleString('en-US') + ' KB it can write. None of it is patient data.', 'bad', t);
  } else if ((m = L.match(/^qrsd bed (\d): monitoring clock went backwards/))) {
    log('qrsd ' + m[1] + '\'s 32-bit monitoring clock wrapped: it aborts. Its checkpoint holds the same clock.', 'bad', t);
  } else if ((m = L.match(/^qrsd bed (\d): alarmd's crash-loop breaker refused the checkpoint/))) {
    log('Crash loop on bed ' + m[1] + ': alarmd refuses the checkpoint, and qrsd ' + m[1] + ' starts fresh from the live signal.', 'good', t);
    back('qrsd:' + m[1]);
  } else if (/^beatnet: .*serving/.test(L) && procs['beatnet:0']) {
    log('beatnet is back. Beats waiting for a label get one now.', 'good', t);
    back('beatnet:0');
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
  if (o.first < 0 || m.i < o.first) o.first = m.i;
  const last = m.i + 2 * (m.s.length - 1);
  if (o.latest > 0 && Math.abs(last - o.latest) > 2 * FS * 600) return;   // never draw minutes of nothing (the server checks too)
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
  o.snapAt = Date.now();
  // gatewayd got no snapshot from alarmd within 250 ms: alarmd is hung, slow or restarting
  if (!m.ok) { if (mode !== 'live') return; if (!o.snapDown) o.snapDownSince = Date.now(); o.snapDown = true; renderBed(o); return; }
  o.snapDown = false;
  const tw = mode === 'live' && m.at && window.Twin;
  if (tw) { Twin.clock(m.at); Twin.snap(m.at); }
  for (const [id, r, cls] of m.beats || []) if (id > o.lastBeatId) { o.beats.push({ id, r, cls }); o.lastBeatId = id; if (tw) Twin.beat(m.b, m.at, cls); }
  if (o.beats.length > 120) o.beats.splice(0, o.beats.length - 120);
  o.snap = m;
  if (mode === 'live') for (const e of m.events || []) onEvent(m.b, e, m.at);
  renderBed(o);
}
// alarm events come with the next snapshot, after the console line that reported them:
// file them at the console line's time so the feed keeps the console's order
const alarmT = {};
const seenEv = new Set();
function onEvent(b, e, t) {
  const ek = b + ':' + e.id + ':' + e.type + ':' + (e.on ? 1 : 0);
  if (seenEv.has(ek)) return;
  seenEv.add(ek);
  const k = b + '|' + e.type + '|' + (e.on ? 1 : 0);
  if (alarmT[k] && Math.abs(alarmT[k] - t) < 10000) t = alarmT[k];
  delete alarmT[k];
  if (e.on) {
    const rhythm = /TACH|BRADY|ASYSTOLE/.test(e.type);
    const extra = rhythm && e.latency_ms >= 0 ? ', ' + e.latency_ms + (e.type === 'ASYSTOLE' ? ' ms after its trigger point' : ' ms after the beat that triggered it') : '';
    const val = e.value > 0 ? (e.type === 'V-TACH' ? ' (a run of V beats at ' + e.value + ' bpm)' : /TACH|BRADY/.test(e.type) ? ' (' + e.value + ' bpm)' : '') : '';
    log('Bed ' + b + ': ' + e.type + val + ' raised' + extra + '.', 'bad', t);
  } else log('Bed ' + b + ': ' + e.type + ' cleared.', 'good', t);
}
function onInfo(m) {
  const o = beds[m.b]; if (!o) return;
  o.info = m;
  $('.rec', o.el).textContent = 'MIT-BIH ' + m.record;
  if (window.Twin) Twin.record(m.b, m.record);
  syncRec(m.b);
}
function onStatus(m) {
  if (!m.ok) return;
  for (const c of m.comp) {
    const key = c.name + ':' + c.bed, prev = procs[key];
    procs[key] = c;
    const tr = tbody.querySelector('tr[data-key="' + key + '"]');
    if (!tr) continue;
    tr.querySelector('.pid').textContent = c.pid;
    tr.querySelector('.rs').textContent = c.restarts != null ? c.restarts : Math.max(0, c.starts - 1);
    if (prev && prev.pid !== c.pid) delete downSince[key];   // a new pid: it is back
    if (!downSince[key]) markDown(key, false);
  }
}
function markDown(key, down) {
  const tr = tbody.querySelector('tr[data-key="' + key + '"]');
  if (tr) tr.classList.toggle('down', down);
}
const kb = (n) => (+n).toLocaleString('en-US') + ' KB';
function probeMem(live, mono) {
  if (live && live.writable_kb != null) { const pn = $('#probe-num'); if (pn) pn.textContent = kb(live.writable_kb); }
  if (live && live.writable_kb != null) $('#probe-mem').innerHTML = '<b>' + kb(live.writable_kb) + '</b> ' + (live.writable_shared_kb ? kb(live.writable_shared_kb) + ' of it shared' : 'none of it patient data');
  if (mono && mono.writable_kb != null) $('#probe-mem-mono').innerHTML = '<b>' + kb(mono.writable_kb) + '</b> ' + (mono.writable_shared_kb ? kb(mono.writable_shared_kb) + ' of it ECG rings and alarm state' : 'none of it patient data');
}
function onProbe(m) {
  probeMem(m, null);
  const f = $('#probe-fork');
  if (m.fork) { f.textContent = m.fork.result === 'EOK' || m.fork.result === 'OK' ? 'ALLOWED' : 'refused, ' + m.fork.result; f.classList.toggle('bad', f.textContent === 'ALLOWED'); }
  const k = $('#probe-kill'), o = $('#probe-open');
  const okR = (v) => v === 'EOK' || v === 'OK';
  // ESRCH: alarmd was not running at that instant (being restarted), so the probe tested nothing; keep the last real answer
  if (m.kill.result === 'ESRCH') { if (!/refused|ALLOWED/.test(k.textContent)) k.textContent = 'not tested: alarmd was restarting'; }
  else { k.textContent = okR(m.kill.result) ? 'ALLOWED' : 'refused, ' + m.kill.result; k.classList.toggle('bad', okR(m.kill.result)); }
  o.textContent = okR(m.open.result) ? 'ALLOWED' : 'refused, ' + m.open.result; o.classList.toggle('bad', okR(m.open.result));
}
function onCmd(m) {
  if (m.cmd === 'crash') {
    const sig = { segv: 'SIGSEGV', kill: 'SIGKILL', hang: 'a hang' }[m.mode];
    log('Someone sent ' + sig + ' to ' + (m.name === 'qrsd' ? 'qrsd ' + m.bed : m.name) + '.', 'cmd', m.at);
  } else if (m.cmd === 'probe') log('Someone re-ran the security probe.', 'cmd', m.at);
  else if (m.cmd === 'recall') { log((m.mine ? 'Your replay started: ' : 'Another visitor replayed a recall: ') + (RC[m.cls] ? RC[m.cls].title : m.cls) + (m.bed ? ', bed ' + m.bed : '') + '.', 'cmd', m.at); onRecall({ ...m, result: null }); }
  else if (m.cmd === 'record' && m.auto) log('Bed ' + m.bed + ' is back on its default patient, MIT-BIH ' + m.name + recDesc(m.name) + ', after 5 minutes.', 'cmd', m.at);
  else if (m.cmd === 'record') log('Someone switched bed ' + m.bed + ' to MIT-BIH ' + m.name + recDesc(m.name) + '.', 'cmd', m.at);
  else if (m.cmd === 'noise' && m.mode === 2) { log('Someone pulled bed ' + m.bed + '\'s ECG lead.', 'cmd', m.at); leadBtn(m.bed, true); }
  else if (m.cmd === 'noise' && m.auto) { log('Bed ' + m.bed + '\'s lead is back on.', 'good', m.at); leadBtn(m.bed, false); }
}
// the Pull lead button shows that the lead is off until it goes back on by itself
function leadBtn(b, off) {
  const btn = document.querySelector('tr[data-bed="' + b + '"] .lead');
  if (!btn) return;
  btn.textContent = off ? 'Off, back in 8 s' : 'Pull lead';
  btn.classList.toggle('on', off);
  btn.disabled = off;
  clearTimeout(btn._t);
  if (off) btn._t = setTimeout(() => leadBtn(b, false), 9000);
}
function onAck(m) {
  if (m.result === 'OK' || m.result === 'EOK' || !m.id) return;   // id 0: the recall replay's own requests
  if ((m.cmd === 'record' || m.cmd === 'noise') && (m.result === 'ENOENT' || m.result === 'ESRCH'))
    log('Not changed: the ECG driver is restarting right now. Try again in a second.', 'bad');
  else log(m.result === 'ESRCH' ? 'Nothing to signal yet: SLM has just restarted it and the new one has not checked in with faultd. Try again in a second.'
    : /timed out|ETIMEDOUT/i.test(m.result) ? 'Sent. QNX has not confirmed it yet (gatewayd waits at most 250 ms on another process), so it may show a moment later.'
    : 'faultd answered ' + m.result + ' to command ' + m.id + '.', /timed out|ETIMEDOUT/i.test(m.result) ? '' : 'bad');
}
function handle(type, m) {
  switch (type) {
    case 'ecg': lastData = Date.now(); onEcg(m); if (mode === 'live' && window.Twin) Twin.snap(Twin.now()); break;
    case 'snap': lastData = Date.now(); onSnap(m); break;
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
  // no heart rate while the lead is off: the last number would be a stale reading
  const leadOff = s && (s.active & (1 << ALARMS.indexOf('LEAD OFF')));
  const hr = s && s.hr > 0 && !leadOff ? s.hr : null;
  $('.hr-v', el).textContent = hr ?? '--';
  const ul = $('.alarms', el);
  const names = [];
  // RESTARTING only after SLM reported alarmd dead; before that it is only not answering (hung or slow)
  const engineDown = o.snapDown && mode === 'live' && Date.now() - o.snapDownSince >= 2000;   // gatewayd's own rule: a request is late, not unanswered, until 2 s
  // (and it stays RESTARTING after SLM's new copy starts, until that copy answers)
  if (engineDown) names.push(downSince['alarmd:0'] || alarmdDiedAt >= o.snapDownSince - 2000 ? 'ALARM ENGINE RESTARTING' : 'ALARM ENGINE NOT ANSWERING');
  // a rate alarm stays on at least 10 s: while its clear condition already holds, say so, so it never contradicts the heart rate shown
  else if (s) for (let i = 0; i < ALARMS.length; i++) if (s.active & (1 << i)) names.push(ALARMS[i] + ((ALARMS[i] === 'BRADY' && s.hr >= 55) || (ALARMS[i] === 'TACHY' && s.hr > 0 && s.hr <= 130) ? ' · clearing' : ''));
  // a technical alarm stays on the tile for 8 s after it clears, so a short outage is not missed
  const now = Date.now();
  o.latch = o.latch || {};
  for (const n of names) if (TECH.has(n)) o.latch[n] = 0;
  for (const n in o.latch) {
    if (names.includes(n)) continue;
    if (o.latch[n] === 0) o.latch[n] = now + 8000;
    if (o.latch[n] > now) names.push(n + ' · cleared'); else delete o.latch[n];
  }
  const sig = names.join('|');
  if (ul.dataset.sig !== sig) {
    ul.dataset.sig = sig;
    ul.innerHTML = '';
    for (const n of names) {
      const li = document.createElement('li');
      li.textContent = n;
      if (TECH.has(n) || n.startsWith('ALARM ENGINE')) li.className = 'tech';
      else if (HIGH.has(n)) li.className = 'hi';
      else if (MEDIUM.has(n.split(' · ')[0])) li.className = 'med';
      if (n.endsWith(' · cleared')) li.className = 'tech cleared';
      ul.appendChild(li);
    }
    if (!names.length && s) { const li = document.createElement('li'); li.className = 'ok'; li.textContent = 'No alarms'; ul.appendChild(li); }
  }
  el.classList.toggle('alarm', names.some((n) => !TECH.has(n) && !n.startsWith('ALARM') && !n.endsWith(' · cleared')));
  el.classList.toggle('alarm-hi', names.some((n) => HIGH.has(n)));
  el.classList.toggle('alarm-tech', names.some((n) => (TECH.has(n) || n.startsWith('ALARM ENGINE')) && !n.endsWith(' · cleared')));
  if (s) {
    $('.c-beats', el).textContent = s.beats_total.toLocaleString('en-US');
    $('.c-v', el).textContent = s.v_total.toLocaleString('en-US');
    $('.c-res', el).textContent = s.restarts != null ? Math.max(0, s.restarts - (s.res0 || 0)) : Math.max(0, s.qrsd_starts - 1);
    $('.c-lost', el).textContent = s.gaps;
    $('.c-slost', el).textContent = ((o.info ? o.info.lost : 0) + Math.max(0, (s.skipped || 0) - (s.skip0 || 0))).toLocaleString('en-US');
  }
}

// a central station's sweep: the trace is written left to right over the old one, with a gap ahead of the pen
const CLS_COLOR = { V: '#ff5a4a', N: '#8d979f', '?': '#ffd23f' }, TRACE = '#46e07e';
let lastDraw = 0;
function draw(now) {
  requestAnimationFrame(draw);
  if (now - lastDraw < 30) return;   // about 30 fps is plenty for a monitor
  lastDraw = now;
  for (let b = 1; b <= 4; b++) {
    const o = beds[b], cv = o.cv;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) continue;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    if (o.clockI === null) continue;
    const right = Math.floor(Math.min(o.clockI + (now - o.clockT) * FS / 1000, o.latest));
    const win = w < 320 ? 4 * FS : WIN;   // narrow tiles (phones): 4 s instead of 6
    const gap = Math.round(0.3 * FS), left = right - win + gap, px = w / win;
    const xOf = (i) => (((i % win) + win) % win) * px;
    // vertical range: grows at once to fit the visible signal, shrinks slowly (no clipped peaks, no jumpy rescaling)
    let cnt = 0, lo = Infinity, hi = -Infinity;
    for (let i = (Math.ceil(left) >> 1) << 1; i <= right; i += 2) { const sl = (i >> 1) % RING; if (o.have[sl] === i) { const v = o.ring[sl]; if (v < lo) lo = v; if (v > hi) hi = v; cnt++; } }
    const note = $('.trace-note', o.el);
    // the page's feed comes through gatewayd: while it restarts or goes quiet, say so on the bed itself
    const stale = mode === 'live' && lastData && Date.now() - lastData > 2000;
    const paused = gwDownAt || stale ? (w < 320 ? 'Page feed paused\nStill watched inside QNX' : 'Page feed paused\nThis bed is still watched inside QNX') : '';
    o.el.classList.toggle('paused', !!paused);
    if (!cnt) { const t0 = paused || 'no signal'; if (note.textContent !== t0) note.textContent = t0; continue; }
    const minSpan = 1.2 * o.gain, mid = (lo + hi) / 2;
    if (hi - lo < minSpan) { lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
    o.lo = o.lo === undefined || lo < o.lo ? lo : o.lo + (lo - o.lo) * 0.02;
    o.hi = o.hi === undefined || hi > o.hi ? hi : o.hi + (hi - o.hi) * 0.02;
    const top = 18, bot = h - 4;
    const yOf = (v) => top + (bot - top) * (o.hi - v) / (o.hi - o.lo);
    c.strokeStyle = TRACE; c.lineWidth = 1.6; c.lineJoin = 'round'; c.beginPath();
    let pen = false, tail = 0, px0 = -1, holeFrom = -1;
    const holes = [];   // stretches the page never received (its feed comes through gatewayd), drawn as a grey band, not as a flat line
    for (let i = (Math.ceil(left) >> 1) << 1; i <= right; i += 2) {
      const sl = (i >> 1) % RING;
      if (o.have[sl] !== i) { pen = false; tail++; if (holeFrom < 0 && i >= o.first) holeFrom = i; continue; }
      if (holeFrom >= 0 && i - holeFrom > 0.08 * FS) holes.push([holeFrom, i]);
      holeFrom = -1;
      tail = 0;
      const x = xOf(i), y = yOf(o.ring[sl]);
      if (x < px0) pen = false;   // the pen wrapped to the left edge
      px0 = x;
      if (pen) c.lineTo(x, y); else { c.moveTo(x, y); pen = true; }
    }
    c.stroke();
    if (holeFrom >= 0 && right - holeFrom > 0.08 * FS) holes.push([holeFrom, right]);
    c.fillStyle = 'rgba(160,170,180,0.2)';
    for (const [a, z] of holes) { const xa = xOf(a), xz = xOf(z); if (xz > xa) c.fillRect(xa, top - 4, xz - xa, bot - top + 4); else { c.fillRect(xa, top - 4, w - xa, bot - top + 4); c.fillRect(0, top - 4, xz, bot - top + 4); } }
    if (!paused) {
      c.fillStyle = '#9ba5ae'; c.font = '500 12px "Inter Tight", system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
      for (const [a, z] of holes) { const xa = xOf(a), xz = xOf(z); if (xz - xa >= 92) c.fillText('not received', (xa + xz) / 2, (top + bot) / 2); }
    }
    // a grey band left by a gateway outage: the bed was not the thing that stopped
    const afterGw = gwBackAt && Date.now() - gwBackAt < (win / FS + 2) * 1000;
    const nt = paused || (tail > 90 ? 'no signal' : holes.length ? (afterGw ? 'Grey: page feed paused, bed still watched in QNX' : 'Grey: not received by this page') : '');
    o.el.classList.toggle('gap', !paused && !!holes.length && tail <= 90);
    if (note.textContent !== nt) note.textContent = nt;
    // beat labels
    c.font = '500 12px "IBM Plex Mono", monospace'; c.textAlign = 'center'; c.textBaseline = 'alphabetic';
    for (const bt of o.beats) {
      if (bt.r < left || bt.r > right || o.have[(bt.r >> 1) % RING] !== bt.r - (bt.r & 1)) continue;
      c.fillStyle = CLS_COLOR[bt.cls] || '#c9d1d8';
      c.fillText(bt.cls, xOf(bt.r), 12);
    }
  }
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
function viewers(n) {
  const el = $('#viewers'); if (!el || !(n > 0)) return;
  el.textContent = n === 1 ? 'Only you are watching right now.' : 'You and ' + (n - 1) + (n === 2 ? ' other person are' : ' others are') + ' watching, and anyone can press the buttons.';
}
function connect() {
  const es = new EventSource('/events?v=' + encodeURIComponent(VID));
  es.addEventListener('init', (ev) => {
    const d = JSON.parse(ev.data);
    if (d.now && window.Twin) Twin.clock(d.now);
    viewers(d.viewers);
    resetBeds();
    if (d.live) {
      stopReplay();
      setMode('live', 'Live from QNX');
      applyState(d);
    } else startReplay(d.replay);
    conEl.innerHTML = '';
    logEmpty();
    for (const e of d.console || []) consoleLine({ ...e, old: true });
    if (d.queue) onQueue(d.queue);
    if (d.recall) onRecall(d.recall);
    if (d.gwDown) onGw({ up: false, at: d.gwDown });
    if (d.live) {
      for (const c of d.cmds || []) if (c.cmd !== 'recall') onCmd(c);
      for (const e of d.events || []) onEvent(e.b, e, e.at);
    }
  });
  es.addEventListener('live', (ev) => {
    const d = JSON.parse(ev.data);
    if (d.live) { stopReplay(); resetBeds(); setMode('live', 'Live from QNX'); log('QNX is up. Live data from here on.', 'good', d.since); }
    else { setMode('booting', 'QNX is restarting'); }
  });
  es.addEventListener('boot', () => { conEl.innerHTML = ''; });
  es.addEventListener('viewers', (ev) => viewers(JSON.parse(ev.data).n));
  es.addEventListener('gw', (ev) => onGw(JSON.parse(ev.data)));
  es.addEventListener('recall', (ev) => onRecall(JSON.parse(ev.data)));
  es.addEventListener('queue', (ev) => onQueue(JSON.parse(ev.data)));
  es.addEventListener('note', (ev) => { if (mode === 'live') { const m = JSON.parse(ev.data); log(m.text, m.cls || ''); } });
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
}
connect();

// ---------- gateway restarts ----------
// gatewayd is the page's only way into QNX. While it restarts the beds go on inside QNX;
// the page has no data until it is back.
let gwDownAt = 0, gwStalled = false, gwBackAt = 0;
function onGw(m) {
  if (!m.up) {
    gwDownAt = m.at || Date.now();
    if (mode === 'live') { $('#chip-text').textContent = (m.stalled ? 'Reconnecting to the network gateway' : 'Network gateway restarting') + ' · beds still monitored in QNX'; $('#chip').dataset.state = 'gw'; }
    document.querySelectorAll('.kill, #probe-btn, .rec-sel').forEach((b) => { b.disabled = true; });
    rcButtons();   // a replay can still be queued while gatewayd restarts
    gwStalled = !!m.stalled;
    log(m.stalled ? 'No new data from gatewayd for 3 s (it may be frozen), so the page reconnects. The beds are still monitored inside QNX.'
      : 'gatewayd is gone, so no new data reaches this page until QNX restarts it. The beds are still monitored inside QNX.', 'bad');
  } else {
    gwDownAt = 0; gwBackAt = Date.now();
    if (window.Twin) Twin.back('gatewayd:0', Twin.now());
    if (mode === 'live') { $('#chip-text').textContent = 'Live from QNX'; $('#chip').dataset.state = 'live'; }
    setButtons();
    markDown('gatewayd:0', false);
    log((gwStalled ? 'Data from gatewayd again after ' : 'gatewayd is back after ') + (m.ms / 1000).toFixed(1) + ' s. The beds\' beats and alarms continue from where the page lost them.', 'good');
    gwStalled = false;
  }
}

// ---------- recall replay ----------
// what each card plants (see target/gatewayd/gatewayd.c and target/qrsd/qrsd.c, "PLANTED DEFECT")
const RC = {
  flood: { title: 'Network flood, memory exhaustion', lead: 'Z-0520-2019',
    what: 'gatewayd keeps a 64 KB copy of every request it cannot parse and never frees it. The button sends 400 malformed requests: gatewayd runs out of its memory limit and crashes.' },
  rollover: { title: '49.7-day clock rollover', lead: 'Z-0701-2016',
    what: 'gatewayd counts uptime in 32-bit milliseconds, which wrap after 49.7 days, and an assert does not allow for it. The button sets the clock to 3 s before the wrap.' },
  freeze: { title: 'Frozen process', lead: 'Z-1254-2021',
    what: 'gatewayd\'s JSON parser loops forever on a \\u escape. The button sends one. faultd hears no heartbeat, sees from the QNX kernel\'s count of its CPU time that gatewayd is spinning in a loop rather than waiting, and replaces it after 2 s.' },
  scribble: { title: 'Memory corruption, exploited network process', lead: 'Z-0258-2020',
    what: 'A fault model for an exploit: 1,000 random 8-byte writes into everything gatewayd may write. Whatever breaks stays in gatewayd, which cannot write the ECG, the detectors or the alarm engine.' },
  loop: { title: 'Crash loop from saved state', lead: 'Z-1783-2014',
    what: 'A bed\'s detector (qrsd) keeps a 32-bit clock in the checkpoint it resumes from after a crash. The button sets it to 3 s before the wrap: qrsd aborts, resumes the same clock, aborts again.' },
};
// each recall's product, shortened from the FDA record's product field; the firm comes from the record itself
const SHORT = {
  'Z-0520-2019': 'Dash 4000 patient monitors', 'Z-0583-2019': 'B20 patient monitors', 'Z-0213-2009': 'Mobile Care Server and CIC Pro', 'Z-0280-2008': 'CIC Pro central station',
  'Z-0809-2025': 'Xhibit telemetry receiver', 'Z-0701-2016': 'Panorama patient monitoring network', 'Z-0918-2025': 'Portrait Core Services',
  'Z-0363-2011': 'Transport Pro monitor', 'Z-1254-2021': 'BeneVision Distributed Monitoring System', 'Z-2760-2016': 'patient data system',
  'Z-0258-2020': 'Infinity Acute Care System', 'Z-2878-2026': 'Portrait Core Services', 'Z-0213-2026': 'Carescape Central Station',
  'Z-1783-2014': 'IntelliVue Information Center iX',
};
function firm(r) { const m = /dba (.+)$/.exec(r.firm || ''); return (m ? m[1] : r.firm || '').replace(/,?\s*(LLC|Inc\.?|Private Ltd\.?)$/, '').replace(/^Draegar\b/, 'Dräger').trim(); }
function device(r) { return [firm(r), SHORT[r.number]].filter(Boolean).join(', '); }
let NUM = null, RECALLS = [];
const SHORTC = { flood: 'network flood', rollover: 'clock rollover', freeze: 'frozen process', scribble: 'memory corruption', loop: 'crash loop' };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const f1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
function recallCards() {
  const grid = $('#rc-grid'); if (!grid || !RECALLS.length) return;
  $('#rc-count').textContent = RECALLS.length;
  heroCta();
  grid.innerHTML = '';
  for (const cls of Object.keys(RC)) {
    const c = RC[cls], recs = RECALLS.filter((r) => r.class === cls);
    const lead = recs.find((r) => r.number === c.lead) || recs[0];
    const others = recs.filter((r) => r !== lead);
    const card = document.createElement('article');
    card.className = 'rc';
    let h = '<h3>' + esc(c.title) + '</h3>';
    if (lead) h += '<blockquote>“' + esc(lead.reason) + '”<cite>' + esc(device(lead)) + ', ' + lead.date.slice(0, 4) +
      ' · <a href="' + esc(lead.fda_url) + '" target="_blank" rel="noopener">FDA recall ' + esc(lead.number) + '</a></cite></blockquote>';
    // secondary text waits behind one disclosure: what is planted, and the other recalls of this kind
    let more = '<p class="what"><strong>Planted here:</strong> ' + esc(c.what) + '</p>';
    if (others.length) more += '<p class="also">Also: ' + others.map((r) => '<a href="' + esc(r.fda_url) + '" target="_blank" rel="noopener">' + esc(device(r) || r.number) + ' (' + r.date.slice(0, 4) + ')</a>').join(', ') + '</p>';
    const m = NUM && NUM.recalls && NUM.recalls.classes[cls];
    // memory corruption, run by run (numbers.json, recalls.scribble): crashes, detectors that stopped finding beats
    // with nothing telling anyone, runs that only missed or relabelled beats
    const sw = cls === 'scribble' && NUM && NUM.recalls && NUM.recalls.scribble;
    if (sw && sw.kinds && sw.kinds.mono) {
      const k = sw.kinds.mono, st = sw.mono_stalled || [], ps = sw.plain_stalled || [], kp = sw.kinds.plain;
      const n_ = (x) => (x === 1 ? 'one' : String(x));
      const alarmOf = (x) => (x.false_asystole ? 'a false ASYSTOLE' : x.asystole ? 'ASYSTOLE' : 'no alarm at all') +
        (x.alarms_missing && x.alarms_missing.length ? ', and its ' + x.alarms_missing.join(' and ') + ' alarms never came' : '');
      let t = 'One process, our checkpoints: of ' + sw.runs + ' runs, <b>' + k.crash + ' crashed the station</b>';
      if (st.length) t += '; in <b>' + st.length + '</b> more, ' + (st.length === 1 ? 'one bed\'s detector' : 'a bed\'s detector') + ' silently stopped finding beats, with no crash and no technical alarm (' +
        st.map((x) => x.ann_missed + ' beats missed, ' + alarmOf(x)).join('; ') + ')';
      if (k.changed) t += '; ' + n_(k.changed) + ' more only relabelled beats';
      t += '. ';
      if (kp) t += 'Without checkpoints: ' + kp.crash + ' crashes' + (ps.length ? ', and one run in which ' + ps.length + ' beds\' detectors stopped (' + ps.map((x) => x.ann_missed).join(' and ') + ' missed, ' + (ps.every((x) => x.false_asystole) ? 'a false ASYSTOLE on each' : 'ASYSTOLE on ' + ps.filter((x) => x.asystole).length) +
        ps.filter((x) => x.alarms_missing && x.alarms_missing.length).map((x) => '; on one, ' + x.alarms_missing.join(' and ') + ' never came').join('') + ')' : '') + (kp.changed ? ', ' + kp.changed + ' runs only relabelled' : '') + '. ';
      t += 'Nine processes: ' + sw.micro_runs_missed_beats + ' of ' + sw.runs + ' runs changed a beat.';
      h += '<p class="worst">' + t + '</p>';
    }
    if (m) {
      // per run: how many beds lost their detector and for how long each, beats missed and relabelled
      const row = (x) => {
        const whole = x.beds_blind && Math.abs(x.beds_blind - Math.round(x.beds_blind)) < 0.05;
        const parts = [x.blind_bed_s ? (whole ? (Math.round(x.beds_blind) === 4 ? 'all 4 beds' : Math.round(x.beds_blind) + (x.beds_blind === 1 ? ' bed' : ' beds')) + ' blind ' + f1(x.blind_bed_s / x.beds_blind) + ' s' : f1(x.blind_bed_s) + ' bed-s blind (' + f1(x.beds_blind) + ' beds, ' + f1(x.blind_bed_s / x.beds_blind) + ' s each)') : 'no bed blind',
          (x.ann_missed ? f1(x.ann_missed) : '0') + ' beats missed'];
        if (x.label_changed) parts.push(f1(x.label_changed) + ' relabelled');
        if (x.station_restarts >= 1) parts.push('station restarted');
        else if (x.station_restarts) parts.push('station restarted in ' + Math.round(x.station_restarts * x.n) + ' of ' + x.n + ' runs');
        return parts.join(', ');
      };
      h += '<div class="meas"><span>This station</span><b>' + row(m.micro) + '</b>' +
        (m.plain ? '<span>One process, no checkpoints</span><b class="bad">' + row(m.plain) + '</b>' : '') +
        '<span>One process, our checkpoints</span><b class="bad">' + row(m.mono) + '</b>' +
        '<span></span><span class="also">per run, mean of ' + m.micro.n + ' runs each, same defect, same KVM host</span></div>';
    }
    h += '<details class="more rc-more"><summary>What is planted' + (others.length ? ' · ' + others.length + ' more ' + (others.length === 1 ? 'recall' : 'recalls') + ' like it' : '') + '</summary>' + more + '</details>';
    h += '<div class="rc-acts"><button class="btn rc-btn" data-cls="' + cls + '">Replay on QNX</button>' +
      '<button type="button" class="link-btn rc-rec" data-cls="' + cls + '"' + (TWIN && !TWIN.classes[cls] ? ' hidden' : '') + '>See the recorded comparison</button></div>';
    card.innerHTML = h;
    $('.rc-btn', card).addEventListener('click', async (e) => { rcMine = true; rcOrigin = 'hero'; if (rcQ) rcQ.cls = cls; rcAfterPost(await post({ cmd: 'recall', cls }, e.currentTarget, 0), null); });
    $('.rc-rec', card).addEventListener('click', () => { const rl = $('#rc-live'); if (rl && rcCur && rcCur.result) rl.hidden = true; Twin.showRec(cls, 'hero', c.title).then(toStage); });
    grid.appendChild(card);
  }
  setButtons();
  if (NUM && NUM.recalls) $('#rc-method').innerHTML = NUM.recalls.method_html || '';
}
fetch('/recalls.json').then((r) => r.json()).then((j) => { RECALLS = j.recalls; recallCards(); }).catch(() => {});

// ---------- thread storm, recorded (storm.json from tools/make_storm.py; totals from numbers.json) ----------
let STORM = null;
function stormChart() {
  const cv = $('#st-cv'); if (!cv || !STORM) return;
  const W = cv.clientWidth, H = cv.clientHeight, dpr = devicePixelRatio || 1;
  if (!W) return;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const css = getComputedStyle(document.documentElement), col = (v, d) => (css.getPropertyValue(v) || d).trim();
  const ink = col('--dim', '#9aa'), line = col('--line', '#2a3238'), ok = col('--ecg', '#3ddc84'), bad = col('--hi-ink', '#ff6b5b'), amb = col('--fault', '#ffb020');
  const nar = W < 520;
  const runs = [['prio', nar ? 'With our scheduling' : 'Our priorities and gatewayd\'s CPU budget'], ['flat', nar ? 'All at gatewayd\'s priority, no budget' : 'Every process at gatewayd\'s priority, no budget']];
  const L = nar ? 46 : 54, R = 8, top = 18, gap = 34, lane = (H - top - gap - 22) / 2;
  const T = Math.min(STORM.runs.prio.fault_s, STORM.runs.flat.fault_s);
  const x = (t) => L + (W - L - R) * t / T;
  const lo = Math.log10(0.05), hi = Math.log10(2000);
  const y = (y0, v) => y0 + lane - lane * (Math.log10(Math.max(0.05, Math.min(2000, v))) - lo) / (hi - lo);
  g.font = '11px ' + col('--mono', 'monospace');
  runs.forEach(([k, name], i) => {
    const r = STORM.runs[k], y0 = top + i * (lane + gap);
    g.fillStyle = amb; g.globalAlpha = 0.16;
    for (const [a, b] of r.storms) if (a < T) g.fillRect(x(a), y0, Math.max(1, x(Math.min(b, T)) - x(a)), lane);
    g.globalAlpha = 1;
    g.strokeStyle = line; g.lineWidth = 1;
    for (const v of [1, 10, 100, 1000]) { g.beginPath(); g.moveTo(L, y(y0, v) + 0.5); g.lineTo(W - R, y(y0, v) + 0.5); g.stroke(); g.fillStyle = ink; g.textAlign = 'right'; g.fillText(v >= 1000 ? '1 s' : v + ' ms', L - 5, y(y0, v) + 4); }
    g.strokeStyle = bad; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(L, y(y0, 200) + 0.5); g.lineTo(W - R, y(y0, 200) + 0.5); g.stroke(); g.setLineDash([]);
    for (const p of Object.values(r.beds)) for (const [t, v] of p) {
      if (t > T) continue;
      g.fillStyle = v > STORM.deadline_ms ? bad : ok;
      g.fillRect(x(t) - 1, y(y0, v) - 1, 2.2, 2.2);
    }
    g.textAlign = 'left'; g.fillStyle = col('--ink', '#e8eef0'); g.font = '600 12.5px ' + col('--sans', 'sans-serif');
    g.fillText(name + ': ' + r.late + ' of ' + r.updates + ' late', L, y0 - 5);
    g.font = '11px ' + col('--mono', 'monospace');
  });
  g.fillStyle = bad; g.textAlign = 'right'; g.fillText(nar ? 'deadline' : '200 ms deadline', W - R, y(top, 200) - 4);
  g.fillStyle = ink; g.textAlign = 'center';
  for (let t = 0; t <= T; t += 10) g.fillText(t + ' s', Math.min(W - R - 10, Math.max(L + 8, x(t))), H - 6);
}
Promise.all([fetch('/storm.json').then((r) => r.json()), fetch('/numbers.json').then((r) => r.json())]).then(([s, n]) => {
  STORM = s;
  const c = n.realtime && n.realtime.classes && n.realtime.classes.storm32;
  if (c) {
    $('#st-num').textContent = c.prio.deadline_misses_fault.qrsd_cycle + ' late';
    $('#st-cap').innerHTML = 'Shaded: each storm, until the new gatewayd started. Shown: seed ' + s.seed + ', the run without our scheduling with the median count of late updates, and the run of the same seed with it. All 16 runs per build: <b>' +
      c.prio.deadline_misses_fault.qrsd_cycle + ' of ' + c.prio.qrsd_cycle.n.toLocaleString('en-US') + '</b> updates late with our priorities and budget, <b class="bad">' +
      c.flat.deadline_misses_fault.qrsd_cycle.toLocaleString('en-US') + ' of ' + c.flat.qrsd_cycle.n.toLocaleString('en-US') + '</b> without; no beat was lost in either, as late detectors catch up. ' +
      'Source: <a href="https://github.com/ToukoUrsin/steadybeat/tree/main/evidence/realtime" target="_blank" rel="noopener">evidence/realtime</a> (' + esc(s.source) + ').';
  }
  stormChart();
  addEventListener('resize', () => { clearTimeout(stormChart.t); stormChart.t = setTimeout(stormChart, 150); });
}).catch(() => {});

// ---------- every replay we ran (all numbers from replays.json) ----------
const RUNS_GH = 'https://github.com/ToukoUrsin/steadybeat/tree/main/evidence/recalls/runs/';
let REPLAYS = null;
const harmOf = (r) => (r.blind_bed_s > 0 ? 'red' : (r.missed || 0) + (r.label_changed || 0) > 0 ? 'amb' : 'ok');
// the memory-corruption fold: every recorded scribble run of each build, from replays.json
function memFold() {
  const num = $('#mc-num'), line = $('#mc-line'); if (!num || !line || !REPLAYS) return;
  const of = (b) => { const s = REPLAYS.filter((r) => r && r.cls === 'scribble' && r.build === b); return [s.filter((r) => harmOf(r) !== 'ok').length, s.length]; };
  const [mi, mn] = of('micro'), [pl, pn] = of('plain'), [mo, mon] = of('mono');
  if (!mn || !pn) return;
  const b = (h, n) => '<b class="' + (h ? 'bad' : 'ok') + '">' + h + ' of ' + n + '</b>';
  num.textContent = mi + ' of ' + mn;
  line.innerHTML = 'A planted bug makes 1,000 random writes into gatewayd\'s memory. Recorded with KVM, ' + mn + ' runs per build: a beat was missed or relabelled, or a bed lost its detector, in ' + b(mi, mn) + ' runs of this station, ' +
    b(pl, pn) + ' of the same code as one plain process' + (mon ? ' and ' + b(mo, mon) + ' as one process with our checkpoints' : '') +
    '. In the plain run with the most missed beats, two beds\' detectors silently stopped finding beats (66 and 49 missed) and the alarm engine raised a false ASYSTOLE on each while the heart kept beating.';
  const p = $('#mc-play'); if (p && !p._on) { p._on = 1; p.addEventListener('click', () => Twin.showRec('scribble', 'hero', (RC.scribble || { title: 'Memory corruption' }).title).then(toStage)); }
}
function replayGrid() {
  memFold();
  const grid = $('#rp-grid'); if (!grid || !REPLAYS) return;
  // this station beside the one-process build chosen with "Compare with" (a plain monitor by default)
  const base = window.Twin && Twin.base ? Twin.base() : 'mono';
  const runs = REPLAYS.filter((r) => r && r.run && r.cls && (r.build === 'micro' || r.build === base));
  const known = Object.keys(RC), seen = [...new Set(runs.map((r) => r.cls))];
  const order = known.filter((c) => seen.includes(c)).concat(seen.filter((c) => !known.includes(c) && c !== 'control')).concat(seen.includes('control') ? ['control'] : []);
  const seeds = [...new Set(runs.map((r) => r.seed))].sort((a, b) => a - b);
  const maxBlind = Math.max(0, ...runs.map((r) => r.blind_bed_s || 0));
  const name = (c) => c === 'control' ? 'Control, no fault planted' : RC[c] ? RC[c].title : c;
  const side = { micro: 'this station (nine processes)', mono: 'one process with our checkpoints', plain: 'a plain one-process monitor (no checkpoints)' };
  const kr = $('#rp-key-right'); if (kr) kr.textContent = side[base];
  for (const b of document.querySelectorAll('.rp-cmp .tw-base')) b.setAttribute('aria-pressed', String(b.dataset.b === base));
  const harmed = (list) => list.filter((r) => harmOf(r) !== 'ok').length;
  // the caption, from the data
  const by = (b) => runs.filter((r) => r.build === b);
  const cap = $('#rp-cap');
  const rn = $('#rp-n'); if (rn) rn.textContent = REPLAYS.filter((r) => r && r.run && r.cls).length.toLocaleString('en-US');
  cap.innerHTML = 'A bed lost its detector, or a beat was missed or relabelled, in ' +
    '<b class="' + (harmed(by('micro')) ? 'bad' : 'ok') + '">' + harmed(by('micro')) + ' of ' + by('micro').length + '</b> runs of this station and ' +
    '<b class="' + (harmed(by(base)) ? 'bad' : 'ok') + '">' + harmed(by(base)) + ' of ' + by(base).length + '</b> runs of ' + side[base] + '.';
  let h = '<div class="rp-row rp-head" aria-hidden="true"><span class="rp-cls">Seed</span><div class="rp-cells" style="--n:' + seeds.length + '">' + seeds.map((s) => '<span>' + s + '</span>').join('') + '</div></div>';
  for (const cls of order) {
    const rows = runs.filter((r) => r.cls === cls);
    const mi = rows.filter((r) => r.build === 'micro'), mo = rows.filter((r) => r.build === base);
    const play = TWIN && TWIN.classes && TWIN.classes[cls];
    h += '<div class="rp-row" role="group" aria-label="' + esc(name(cls)) + '"><div class="rp-cls">' +
      (play ? '<button type="button" class="link-btn rp-play" data-cls="' + esc(cls) + '" title="See the recorded comparison">' + esc(name(cls)) + '</button>' : '<span class="rp-name">' + esc(name(cls)) + '</span>') +
      '<span class="rp-n">harm in <b class="' + (harmed(mi) ? 'bad' : 'ok') + '">' + harmed(mi) + '/' + mi.length + '</b> vs <b class="' + (harmed(mo) ? 'bad' : 'ok') + '">' + harmed(mo) + '/' + mo.length + '</b></span></div>' +
      '<div class="rp-cells" style="--n:' + seeds.length + '">';
    for (const s of seeds) {
      const pair = ['micro', base].map((b) => rows.find((r) => r.build === b && r.seed === s));
      if (!pair[0] && !pair[1]) { h += '<span class="rp-pair rp-none"></span>'; continue; }
      h += '<span class="rp-pair">' + pair.map((r, k) => {
        if (!r) return '<span class="rp-t rp-miss" title="not run"></span>';
        const hm = harmOf(r), bad = (r.missed || 0) + (r.label_changed || 0);
        const label = r.run + ', ' + side[r.build] + ': ' + f1(r.blind_bed_s || 0) + ' bed-seconds without a detector, ' + (r.beds_blind || 0) + ' beds blind, ' +
          (r.missed || 0) + ' beats missed, ' + (r.label_changed || 0) + ' relabelled, screen gap ' + f1(r.display_gap_s || 0) + ' s, ' + (r.station_restarts || 0) + ' station restarts';
        const v = hm === 'red' ? f1(r.blind_bed_s) : hm === 'amb' ? String(bad) : '';
        const k2 = hm === 'red' && maxBlind ? Math.max(0.18, Math.sqrt(r.blind_bed_s / maxBlind)).toFixed(2) : '';
        return '<a class="rp-t ' + hm + ' b-' + r.build + '" href="' + RUNS_GH + encodeURIComponent(r.run) + '" target="_blank" rel="noopener" title="' + esc(label) + '" aria-label="' + esc(label) + '"' + (k2 ? ' style="--k:' + k2 + '"' : '') + '>' + v + '</a>';
      }).join('') + '</span>';
    }
    h += '</div></div>';
  }
  grid.innerHTML = h;
  $('#rp-src').innerHTML = 'Each tile links to its run: the KVM recording and serial log in <a href="' + RUNS_GH.replace(/\/$/, '') + '" target="_blank" rel="noopener">evidence/recalls/runs</a>. Numbers from <a href="/replays.json">replays.json</a>, made by tools/make_twin.py. Three builds ran the same 55 runs (same fault classes and seeds): this station (runs/micro-*), one process with our checkpoints (runs/mono-*) and a plain one process without them (<a href="' + RUNS_GH.replace(/\/$/, '') + '" target="_blank" rel="noopener">runs/plain-*</a>); the grid shows this station beside the one chosen above, totals in the README.';
  for (const b of grid.querySelectorAll('.rp-play')) b.addEventListener('click', () => {
    const c = b.dataset.cls;
    Twin.showRec(c, 'hero', name(c)).then(toStage);
  });
}
for (const b of document.querySelectorAll('.rp-cmp .tw-base')) b.addEventListener('click', () => Twin.setBase(b.dataset.b));
document.addEventListener('twinbase', () => replayGrid());
fetch('/replays.json').then((r) => r.json()).then((j) => { REPLAYS = j.runs || []; replayGrid(); }).catch(() => { const c = $('#rp-cap'); if (c) c.textContent = 'The list of recorded runs did not load.'; });

// ---------- the first screen: one recall in the FDA's words, one button ----------
var heroSeen = true, TWIN = null;
// every replay, live or recorded, plays in the Replay panel at the top: bring it into view when it is not
// "See every run" opens the folded grid it points at
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href="#rp-h"]');
  const d = a && $('#replays .fold-more');
  if (d) d.open = true;
});
function toStage() {
  const st = $('#stage'); if (!st) return;
  const top = st.getBoundingClientRect().top;
  if (top < -40 || top > innerHeight * 0.5) st.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}
function heroCta() {
  const lead = RECALLS.find((r) => r.number === RC.flood.lead) || RECALLS.find((r) => r.class === 'flood');
  if (!lead) return;
  $('#cta-q').innerHTML = '<p class="q">“' + esc(lead.reason) + '”</p><cite class="q-cite">' + esc(device(lead)) + ', ' + lead.date.slice(0, 4) +
    ' · <a href="' + esc(lead.fda_url) + '" target="_blank" rel="noopener">FDA recall ' + esc(lead.number) + '</a></cite>';
  const mono = TWIN && TWIN.classes && TWIN.classes.flood && TWIN.classes.flood.mono;
  $('#cta-what').innerHTML = 'Floods gatewayd, this station\'s network process, the way the network flooded those monitors' +
    (mono && mono.summary && mono.summary.station_restarts > 0 ? ' (built as one process, the same code <b>restarts the whole station</b>)' : '') + '. Watch which part restarts.';
  // per incident: one network fault, the mean of 10 recorded replays of each kind (numbers.json, recalls.per_fault)
  const pf = NUM && NUM.recalls && NUM.recalls.per_fault, tm = NUM && NUM.recalls && NUM.recalls.total && NUM.recalls.total.micro;
  if (pf && pf.micro && pf.mono && tm) {
    const s = (x) => (x ? f1(x) : '0') + '<i>s</i>';
    $('#hl-how').textContent = 'Mean of ' + Math.round(pf.mono.runs / pf.classes.length) + ' recorded replays each of ' + pf.classes.map((c) => 'a ' + SHORTC[c]).join(', ').replace(/, ([^,]*)$/, ' and $1') + '.';
    $('#hl-micro').innerHTML = s(pf.micro.blind_per_bed_s);
    $('#hl-mono').innerHTML = s(pf.mono.blind_per_bed_s);
    $('#hl-micro-sub').textContent = (pf.micro.beds_blind ? f1(pf.micro.beds_blind) + ' beds; ' : '') + Math.round(pf.micro.missed) + ' beats missed';
    $('#hl-mono-sub').innerHTML = (pf.mono.beds_blind >= 3.95 ? 'all 4 beds' : f1(pf.mono.beds_blind) + ' beds') +
      (pf.plain ? '; without our checkpoints also <b>about ' + Math.round(pf.plain.missed) + ' beats missed</b>' : '');
    const by = Object.keys(NUM.recalls.micro_missed_by_class || {});
    $('#hl-foot').textContent = 'Nine processes, all ' + tm.runs + ' replays of all five faults: ' + tm.ann_missed.toLocaleString('en-US') + ' beats missed' +
      (tm.ann_missed && by.length === 1 ? ', all in the ' + (SHORTC[by[0]] || by[0]) : '') + '.';
  }
}
// ---------- replays on one shared QNX: one at a time, the others wait in a queue ----------
// Another visitor's replay never takes over this visitor's panels: a short line says it is running and
// offers to watch it, and this visitor's button queues a replay that starts by itself (the server keeps the queue).
let rcQ = null;     // this visitor's view of the server's queue: { n, pos, cls, startsAt, nextAt, lastAt, now }
let rcWatch = null; // the id of another visitor's replay this visitor chose to watch
const srvNow = () => (window.Twin ? Twin.now() : Date.now());
const secsTo = (t) => Math.max(0, Math.ceil((t - srvNow()) / 1000));
function onQueue(q) { if (!q) return; if (q.now && window.Twin) Twin.clock(q.now); rcQ = q; rcButtons(); }
function rcState() {
  const now = srvNow();
  const running = !!(rcCur && !rcCur.result && now < rcCur.at + rcCur.ms + 3000);
  const freeAt = rcCur ? rcCur.at + rcCur.ms + 10000 : 0;
  return { running, mine: running && !!rcCur.mine, other: running && !rcCur.mine, busy: now < freeAt || !!(rcQ && rcQ.n > 0), queued: !!(rcQ && rcQ.pos > 0) };
}
function setHtml(el, h) { if (el && el._h !== h) { el.innerHTML = h; el._h = h; } }
function otherLine(where) {
  const r = rcCur, t = RC[r.cls] ? RC[r.cls].title : r.cls;
  return 'Another visitor\'s replay is running (' + esc(t) + ', ' + secsTo(r.at + r.ms) + ' s left) — <a href="#" class="rc-watch" data-w="' + where + '">watch it</a>';
}
function rcButtons() {
  const live = mode === 'live', s = rcState();
  const next = rcQ ? Math.max(rcQ.lastAt || 0, rcQ.nextAt || 0) : rcCur ? rcCur.at + rcCur.ms + 10000 : 0;
  const wait = secsTo(next), qWait = s.queued && rcQ.startsAt ? secsTo(rcQ.startsAt) : 0;
  const label = (cls, hero) => {
    const idle = hero ? 'Replay this recall on QNX' : 'Replay on QNX';
    if (!live) return [true, idle, 'Available once QNX has booted'];
    if (s.mine) return [true, rcCur.cls === cls ? 'Your replay is running · ' + secsTo(rcCur.at + rcCur.ms) + ' s' : idle, 'Your replay is running'];
    if (s.queued) return [true, rcQ.cls === cls ? (qWait > 0 ? 'Queued: starts in ' + qWait + ' s' : 'Queued: starting') : idle, 'Your replay is queued'];
    if (s.busy) return [false, (hero ? 'Queue this replay' : 'Queue on QNX') + (wait > 0 ? ' · starts in ' + wait + ' s' : ''), ''];
    if (gwDownAt) return [true, idle, 'The network gateway is restarting'];
    return [false, idle, ''];
  };
  const btns = [...document.querySelectorAll('.rc-btn')].map((b) => [b, b.dataset.cls, false]);
  const hb = $('#hero-btn'); if (hb) btns.push([hb, 'flood', true]);
  for (const [b, cls, hero] of btns) {
    const [d, t, ti] = label(cls, hero);
    b.disabled = d; if (b.textContent !== t) b.textContent = t;
    if (ti) b.title = ti; else b.removeAttribute('title');
  }
  // the line under the hero button
  const n = $('#cta-note');
  if (n && !n.dataset.err) setHtml(n, !live ? 'QNX is booting. The replay opens when it is up; the recorded comparison works now.'
    : s.other && rcWatch !== rcCur.id ? otherLine('hero')
    : s.queued ? 'Everyone here shares one QNX system, so replays take turns. Yours starts by itself; keep this page open.'
    : gwDownAt && !s.running ? 'The network gateway is restarting. The beds are still monitored inside QNX.' : '');
}
setInterval(rcButtons, 500);
// watch another visitor's replay, by choice, where this visitor clicked
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('.rc-watch');
  if (!a) return;
  e.preventDefault();
  const r = rcCur;
  if (!r || r.result) return;
  rcWatch = r.id;
  rcOrigin = 'hero';
  onRecall(r);
  toStage();
});
function rcAfterPost(j, note) {
  if (j && j.ok && j.queued) { rcQ = { ...(rcQ || {}), pos: j.pos, startsAt: j.startsAt, n: Math.max((rcQ && rcQ.n) || 0, j.pos), cls: (rcQ && rcQ.cls) || null }; rcButtons(); return; }
  if (j && !j.ok) {
    rcOrigin = null;
    if (note) { note.dataset.err = 1; note.textContent = 'Not started: ' + j.error + '.'; setTimeout(() => { delete note.dataset.err; note._h = null; rcButtons(); }, 6000); }
  }
}
$('#hero-btn').addEventListener('click', async (e) => {
  const n = $('#cta-note');
  delete n.dataset.err;
  rcOrigin = 'hero';
  if (rcQ) rcQ.cls = 'flood';
  rcAfterPost(await post({ cmd: 'recall', cls: 'flood' }, e.currentTarget, 0), n);
});
$('#hero-rec').addEventListener('click', () => Twin.showRec('flood', 'hero', RC.flood.title));
if ('IntersectionObserver' in window) new IntersectionObserver((es) => { for (const e of es) heroSeen = e.isIntersecting; }, { threshold: 0.35 }).observe($('#stage'));
Twin.init();
Twin.ready.then((j) => { TWIN = j; probeRec(); recallCards(); replayGrid(); });

// a replay shows as the twin only to the visitor who started it (where they pressed) or who chose to watch it
function restartsLine(r, x) {
  if (r.cls === 'loop') return 'Only bed ' + r.bed + '\'s detector went down. The other three beds and the alarm engine went on.';
  const clin = x.clinical_restarts, gw = x.gatewayd_restarts || 0;
  return (clin ? clin + (clin === 1 ? ' restart' : ' restarts') + ' of clinical processes.' : 'Clinical processes (the ECG driver, four detectors, the classifier, the alarm engine): 0 restarts.') +
    (gw ? ' gatewayd, the network process the fault hit, was restarted' + (gw > 1 ? ' ' + gw + ' times' : '') + '.' : ' gatewayd, the network process, was not restarted.');
}
function twinFor(r) {
  const running = !r.result && Twin.now() - r.at < r.ms + 2000;
  if (r.id !== twinId && running && (r.mine || rcWatch === r.id)) {
    twinId = r.id;
    const where = 'hero';   // every replay plays in the Replay panel at the top, beside the beds
    rcOrigin = null;
    Twin.showLive(r, where, (RC[r.cls] || { title: r.cls }).title + (r.bed ? ', bed ' + r.bed : '') + (r.mine ? '' : ' (another visitor\'s)'));
    // pressed lower down the page: bring the Replay panel into view
    if (r.mine) toStage();
  }
  if (r.result && r.id === twinId) {
    const x = r.result;
    Twin.result('<b>Result:</b> ' + restartsLine(r, x) + ' Longest pause in data reaching this page: ' + f1(x.display_gap_s) + ' s. <a href="#rc-live">Full result</a>');
  }
}

// the probe, recorded in the one-process build (twin.json, the flood run)
function probeRec() {
  const run = TWIN && TWIN.classes && TWIN.classes.flood && TWIN.classes.flood.mono;
  if (!run || !run.probe) return;
  for (const dd of document.querySelectorAll('.pr-mono')) {
    const v = run.probe[dd.dataset.k];
    // in one process the network code is inside the alarm engine: "killing" it is killing itself, which proves nothing
    if (dd.dataset.k === 'kill' && v) { dd.textContent = 'same process'; dd.classList.add('na'); dd.title = 'In the one-process build the network code runs inside the alarm engine\'s own process, so this would kill itself. Compare the memory row instead.'; continue; }
    dd.textContent = !v ? '–' : v === 'OK' || v === 'EOK' ? 'ALLOWED' : 'refused, ' + v;
    dd.classList.toggle('bad', v === 'OK' || v === 'EOK');
  }
  $('#probe-src').innerHTML = 'Recorded column: the one-process build of the same code, which runs the same probe, recorded with KVM in run <code>' + esc(run.run) +
    '</code>. Source: <a href="https://github.com/ToukoUrsin/steadybeat/blob/main/evidence/recalls/runs/' + encodeURIComponent(run.run) + '/trial.json" target="_blank" rel="noopener">evidence/recalls/runs/' + esc(run.run) + '/trial.json</a>';
}
let rcTimer = null, rcMine = false, rcCur = null, rcOrigin = null, twinId = null;
const rcSeen = new Set();   // replays this visitor saw running
function onRecall(r) {
  const el = $('#rc-live'); if (!el || !r) return;
  rcCur = r;
  rcButtons();
  if (!r.mine && rcWatch !== r.id) {
    // another visitor's replay: nothing of this visitor's changes; the line under the hero button offers to watch it
    clearInterval(rcTimer);
    el._h = null;
    el.hidden = true;
    return;
  }
  el._h = null;
  // a result someone else got minutes ago is not shown to a visitor who just arrived
  if (r.result && !rcSeen.has(r.id) && Date.now() - (r.at + r.ms) > 120000) { el.hidden = true; return; }
  rcSeen.add(r.id);
  twinFor(r);
  el.hidden = false;
  if (rcMine && !r.result) { rcMine = false; toStage(); }
  clearInterval(rcTimer);
  const c = RC[r.cls] || { title: r.cls };
  if (!r.result) {
    const tick = () => {
      const left = secsTo(r.at + r.ms);
      el.innerHTML = '<h3>' + (r.mine ? 'Your replay: ' : 'Replaying: ') + '' + esc(c.title) + (r.bed ? ', bed ' + r.bed : '') + '</h3><p>Watch the beds, the feed and the console. Result in ' + left + ' s: each bed\'s beats before and during, and every restart, from QNX\'s own counters.</p>';
      if (!left) clearInterval(rcTimer);
    };
    tick();
    rcTimer = setInterval(tick, 1000);
    return;
  }
  const x = r.result, beds = Object.entries(x.beds), sec = Math.round(r.ms / 1000);
  const pre = x.pre || {};
  let h = '<h3>Result: ' + esc(c.title) + (r.bed ? ', bed ' + r.bed : '') + '</h3>';
  const clin = x.clinical_restarts;
  h += '<p class="' + (clin ? '' : 'good') + '">' + restartsLine(r, x) + '</p>';
  h += '<table><tr><th>Bed</th><th>Beats, ' + sec + ' s before</th><th>Beats, ' + sec + ' s during</th><th>Detector restarts</th><th>Crash-loop breaker</th></tr>' +
    beds.map(([b, v]) => '<tr><td>' + b + '</td><td>' + (pre[b] ? pre[b].beats : '-') + '</td><td>' + v.beats + '</td><td>' + v.qrsd_restarts + '</td><td>' + (v.breaker_trips ? 'tripped' : '-') + '</td></tr>').join('') + '</table>' +
    '<p class="hint">Beats each bed\'s detector reported before the fault (up to ' + sec + ' s) and in the ' + sec + ' s during the replay. Heart rates vary, so the two often differ by several beats. A detector restarted from its checkpoint loses none, so restarts have their own column.</p>';
  const m = NUM && NUM.recalls && NUM.recalls.classes[r.cls];
  if (beds.some(([, v]) => v.skipped)) h += '<p>Samples never examined (the detector started fresh after its checkpoint was refused): ' + beds.filter(([, v]) => v.skipped).map(([b, v]) => 'bed ' + b + ': ' + v.skipped.toLocaleString('en-US') + ' samples (' + f1(v.skipped / FS) + ' s)').join(', ') + '. This live site runs QNX in QEMU without KVM, so a fresh start here skips about 1 s of signal; in the measured KVM runs it skipped 0.2 to 0.5 s.</p>';
  h += '<p>gatewayd restarts: ' + x.gatewayd_restarts + ' · alarm engine restarts: ' + x.alarmd_restarts + ' · longest pause in data reaching this page: <b>' + f1(x.display_gap_s) + ' s</b>' +
    (m ? ' (measured with KVM: this build ' + f1(m.micro.display_gap_s) + ' s, one process ' + f1(m.mono.display_gap_s) + ' s; in this build the beds inside QNX are monitored throughout)' : '') + '</p>';
  if (x.dropped_msgs) h += '<p class="bad">' + x.dropped_msgs + ' messages from the corrupted gatewayd failed the page server\'s checks and were dropped.</p>';
  if (m) h += '<p>The same defect in the one-process build of the same code, measured with KVM: ' + (m.mono.station_restarts >= 1 ? 'the whole station restarts, ' : m.mono.station_restarts ? 'the whole station restarted ' + f1(m.mono.station_restarts) + ' times per run on average, ' : '') + '<b class="bad">' + f1(m.mono.blind_bed_s) + ' bed-s</b> without a working detector on average' + (m.mono.ann_missed ? ', ' + f1(m.mono.ann_missed) + ' beats missed' : '') + (m.mono.label_changed ? ', ' + f1(m.mono.label_changed) + ' beats labelled differently' : '') + '.' + (m.plain ? ' Without our checkpoints, as a plain one-process monitor: ' + f1(m.plain.blind_bed_s) + ' bed-s' + (m.plain.ann_missed ? ', <b class="bad">' + f1(m.plain.ann_missed) + ' beats missed</b>' : '') + (m.plain.label_changed ? ', ' + f1(m.plain.label_changed) + ' labelled differently' : '') + '.' : '') + ' This build, measured the same way with KVM: ' + f1(m.micro.blind_bed_s) + ' bed-s' + (m.micro.ann_missed ? ', ' + f1(m.micro.ann_missed) + ' beats missed' : '') + '.</p>';
  if (!x.live) h += '<p class="bad">QNX restarted during this replay.</p>';
  el.innerHTML = h;
}

// ---------- evidence (every number comes from numbers.json) ----------
// split a measurement's html after its first sentence, outside any tag and parenthesis ('' when it cannot)
function firstSentence(html) {
  let depth = 0, par = 0;
  for (let i = 0; i < html.length; i++) {
    const ch = html[i];
    if (ch === '<') { const j = html.indexOf('>', i); if (j < 0) break; const tag = html.slice(i, j + 1); if (/^<\//.test(tag)) depth--; else if (!/\/>$|^<(br|wbr|img)\b/i.test(tag)) depth++; i = j; continue; }
    if (depth) continue;
    if (ch === '(') par++; else if (ch === ')') par = Math.max(0, par - 1);
    else if (ch === '.' && !par && /\s/.test(html[i + 1] || '') && /^\s+[A-Z0-9(<]/.test(html.slice(i + 1, i + 4))) {
      const rest = html.slice(i + 1).trim();
      return rest.length > 12 ? [html.slice(0, i + 1), rest] : [html, ''];
    }
  }
  return [html, ''];
}
var scribbleAt = 0;
fetch('/numbers.json').then((r) => r.json()).then((n) => {
  NUM = n;
  recallCards();
  if (n.probe && $('#probe-kill').textContent === '…') onProbe(n.probe);
  if (n.recalls && n.recalls.exposure) probeMem(null, n.recalls.exposure.mono);
  const lw = $('#lat-why'), cl = n.recalls && n.recalls.control_latency_ms;
  if (lw && cl) lw.textContent = 'Each alarm\'s delay is counted from the moment its triggering beat was recorded. With no fault, the recorded KVM runs raised ' +
    Object.entries(cl).map(([k, v]) => k + ' ' + (v.min / 1000).toFixed(2) + '-' + (v.max / 1000).toFixed(2) + ' s').join(' and ') + ' after the beat; this live site, QEMU without KVM, is slower. ' +
    n.recalls.latency_why.charAt(0).toUpperCase() + n.recalls.latency_why.slice(1) + '. Rate alarms need 8 beats, V-TACH 4 V beats in a row. The alarm engine counts anything over 10 s as late.';
  heroCta();
  const ul = $('#evidence');
  const en = $('#ev-n'); if (en) en.textContent = n.evidence.length;
  for (const it of n.evidence) {
    // one headline number and its first sentence; the rest of the measurement waits behind one press
    const li = document.createElement('li'), [head, rest] = firstSentence(it.html);
    li.innerHTML = rest ? '<details><summary><b></b><span class="ev-t"></span></summary><div class="ev-rest"></div></details>' : '<div class="ev-one"><b></b><span class="ev-t"></span></div>';
    $('b', li).textContent = it.value;
    $('.ev-t', li).innerHTML = head;
    if (rest) $('.ev-rest', li).innerHTML = rest;
    ul.appendChild(li);
  }
}).catch(() => {});
