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

// ---------- state ----------
let mode = 'connecting';         // connecting | replay | live
let fsrv = FS;
const beds = {};
function newBed(b) {
  return { b, ring: new Int16Array(RING), have: new Int32Array(RING).fill(-1), latest: -1, gain: 200,
    beats: [], lastBeatId: -1, first: -1, clockI: null, clockT: 0, info: null, snap: null, el: null, lo: undefined, hi: undefined };
}
let procs = {};                  // key name:bed -> comp
let downSince = {};              // key -> time it was seen dying

// ---------- DOM: beds ----------
const tpl = $('#bed-tpl');
for (let b = 1; b <= 4; b++) {
  beds[b] = newBed(b);
  const el = tpl.content.firstElementChild.cloneNode(true);
  $('.bed-n', el).textContent = 'Bed ' + b;
  $('.beds').insertBefore(el, $('.beds .legend'));
  beds[b].el = el;
  beds[b].cv = $('canvas', el);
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
  document.querySelectorAll('.kill, #probe-btn, .rec-sel, .rc-btn, #hero-btn').forEach((b) => {
    b.disabled = off;
    if (off) b.title = 'Available once QNX has booted'; else b.removeAttribute('title');
  });
  heroBtn();
}

async function post(body, btn, retry = 2) {
  lastTap = Date.now();
  if (btn) { btn.disabled = true; setTimeout(() => { if (mode === 'live' && !btn.classList.contains('on')) btn.disabled = false; }, 800); }
  try {
    const r = await fetch('/api/cmd', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    // someone else's command got in first: try again shortly instead of dropping the click
    if (!j.ok && j.error === 'one at a time' && retry > 0) { setTimeout(() => post(body, null, retry - 1), 450); return j; }
    if (!j.ok) log(j.error === 'busy' ? 'Busy: many commands are waiting for QNX. Try again in a second.' : 'Not sent: ' + j.error + '.', 'bad');
    return j;
  } catch { log('Not sent: the server did not answer.', 'bad'); return { ok: false, error: 'the server did not answer' }; }
}
$('#probe-btn').addEventListener('click', (e) => post({ cmd: 'probe' }, e.currentTarget));

// ---------- stale data: gatewayd is connected but nothing arrives (a frozen gatewayd) ----------
let lastData = 0;
setInterval(() => {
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
  const back = (key) => { delete downSince[key]; if (!e.old) markDown(key, false); };
  if ((m = L.match(/Component 'sb-([a-z]+)(\d?)' \(pid (\d+)\) terminated (?:by uncaught signal (\d+)|unexpectedly)/))) {
    const key = m[1] + ':' + (m[2] || 0);
    const how = m[4] ? 'died of ' + (SIGNAME[m[4]] || 'signal ' + m[4]) : 'exited';
    log(label(key) + ' (pid ' + m[3] + ') ' + how + '. SLM is restarting it.', 'bad', t);
    if (!e.old) { downSince[key] = Date.now(); markDown(key, true); }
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
  if (!m.ok) { o.snapDown = true; renderBed(o); return; }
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
    const extra = rhythm && e.latency_ms >= 0 ? ', ' + e.latency_ms + ' ms after the beat that triggered it' : '';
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
  else if (m.cmd === 'recall') { log('Someone replayed a recall: ' + (RC[m.cls] ? RC[m.cls].title : m.cls) + (m.bed ? ', bed ' + m.bed : '') + '.', 'cmd', m.at); onRecall({ ...m, result: null }); }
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
    : /timed out|ETIMEDOUT/i.test(m.result) ? 'faultd did not confirm command ' + m.id + ' within 250 ms, so gatewayd stopped waiting for it (gatewayd never blocks on another process for longer). faultd may still carry it out.'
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
  if (o.snapDown) names.push('ALARM ENGINE RESTARTING');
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
  const es = new EventSource('/events');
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
    document.querySelectorAll('.kill, #probe-btn, .rec-sel, .rc-btn, #hero-btn').forEach((b) => { b.disabled = true; });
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
    if (m) {
      const a = m.micro, b = m.mono;
      h += '<div class="meas"><span>This station</span><b>' + f1(a.blind_bed_s) + ' bed-s blind' + (a.ann_missed ? ', ' + f1(a.ann_missed) + ' beats missed' : '') + '</b>' +
        '<span>Same code, one process</span><b class="bad">' + f1(b.blind_bed_s) + ' bed-s blind' + (b.ann_missed ? ', ' + f1(b.ann_missed) + ' beats missed' : '') +
        (b.station_restarts >= 1 ? ', station restarted' : b.station_restarts ? ', station restarted ' + f1(b.station_restarts) + ' times per run' : '') + '</b><span></span><span class="also">mean of ' + a.n + ' runs each, same defect, same KVM host</span></div>';
    }
    h += '<details class="more rc-more"><summary>What is planted' + (others.length ? ' · ' + others.length + ' more ' + (others.length === 1 ? 'recall' : 'recalls') + ' like it' : '') + '</summary>' + more + '</details>';
    h += '<div class="rc-acts"><button class="btn rc-btn" data-cls="' + cls + '">Replay on QNX</button>' +
      '<button type="button" class="link-btn rc-rec" data-cls="' + cls + '"' + (TWIN && !TWIN.classes[cls] ? ' hidden' : '') + '>See the recorded comparison</button></div>';
    card.innerHTML = h;
    $('.rc-btn', card).addEventListener('click', (e) => { rcMine = true; rcOrigin = 'card'; post({ cmd: 'recall', cls }, e.currentTarget, 0); });
    $('.rc-rec', card).addEventListener('click', () => { const rl = $('#rc-live'); if (rl && rcCur && rcCur.result) rl.hidden = true; Twin.showRec(cls, 'card', c.title); });
    grid.appendChild(card);
  }
  setButtons();
  if (NUM && NUM.recalls) $('#rc-method').innerHTML = NUM.recalls.method_html || '';
}
fetch('/recalls.json').then((r) => r.json()).then((j) => { RECALLS = j.recalls; recallCards(); }).catch(() => {});

// ---------- every replay we ran (all numbers from replays.json) ----------
const RUNS_GH = 'https://github.com/ToukoUrsin/steadybeat/tree/main/evidence/recalls/runs/';
let REPLAYS = null;
const harmOf = (r) => (r.blind_bed_s > 0 ? 'red' : (r.missed || 0) + (r.label_changed || 0) > 0 ? 'amb' : 'ok');
function replayGrid() {
  const grid = $('#rp-grid'); if (!grid || !REPLAYS) return;
  const runs = REPLAYS.filter((r) => r && r.run && r.cls && r.build);
  const known = Object.keys(RC), seen = [...new Set(runs.map((r) => r.cls))];
  const order = known.filter((c) => seen.includes(c)).concat(seen.filter((c) => !known.includes(c) && c !== 'control')).concat(seen.includes('control') ? ['control'] : []);
  const seeds = [...new Set(runs.map((r) => r.seed))].sort((a, b) => a - b);
  const maxBlind = Math.max(0, ...runs.map((r) => r.blind_bed_s || 0));
  const name = (c) => c === 'control' ? 'Control, no fault planted' : RC[c] ? RC[c].title : c;
  const side = { micro: 'this station (nine processes)', mono: 'the same code as one process' };
  const harmed = (list) => list.filter((r) => harmOf(r) !== 'ok').length;
  // the caption, from the data
  const by = (b) => runs.filter((r) => r.build === b);
  const cap = $('#rp-cap');
  cap.innerHTML = '<b>' + runs.length + '</b> recorded runs, every one below. A bed lost its detector, or a beat was missed or relabelled, in ' +
    '<b class="' + (harmed(by('micro')) ? 'bad' : 'ok') + '">' + harmed(by('micro')) + ' of ' + by('micro').length + '</b> runs of this station and ' +
    '<b class="' + (harmed(by('mono')) ? 'bad' : 'ok') + '">' + harmed(by('mono')) + ' of ' + by('mono').length + '</b> runs of the same code as one process.';
  let h = '<div class="rp-row rp-head" aria-hidden="true"><span class="rp-cls">Seed</span><div class="rp-cells" style="--n:' + seeds.length + '">' + seeds.map((s) => '<span>' + s + '</span>').join('') + '</div></div>';
  for (const cls of order) {
    const rows = runs.filter((r) => r.cls === cls);
    const mi = rows.filter((r) => r.build === 'micro'), mo = rows.filter((r) => r.build === 'mono');
    const play = TWIN && TWIN.classes && TWIN.classes[cls];
    h += '<div class="rp-row" role="group" aria-label="' + esc(name(cls)) + '"><div class="rp-cls">' +
      (play ? '<button type="button" class="link-btn rp-play" data-cls="' + esc(cls) + '" title="See the recorded comparison">' + esc(name(cls)) + '</button>' : '<span class="rp-name">' + esc(name(cls)) + '</span>') +
      '<span class="rp-n">harm in <b class="' + (harmed(mi) ? 'bad' : 'ok') + '">' + harmed(mi) + '/' + mi.length + '</b> vs <b class="' + (harmed(mo) ? 'bad' : 'ok') + '">' + harmed(mo) + '/' + mo.length + '</b></span></div>' +
      '<div class="rp-cells" style="--n:' + seeds.length + '">';
    for (const s of seeds) {
      const pair = ['micro', 'mono'].map((b) => rows.find((r) => r.build === b && r.seed === s));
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
  $('#rp-src').innerHTML = 'Each tile links to its run: the KVM recording and serial log in <a href="' + RUNS_GH.replace(/\/$/, '') + '" target="_blank" rel="noopener">evidence/recalls/runs</a>. Numbers from <a href="/replays.json">replays.json</a>, made by tools/make_twin.py. A third build, one process without our checkpoints, ran the same 55 runs (same fault classes and seeds); its runs are not on this grid: <a href="' + RUNS_GH.replace(/\/$/, '') + '" target="_blank" rel="noopener">runs/plain-*</a>, totals in the README.';
  for (const b of grid.querySelectorAll('.rp-play')) b.addEventListener('click', () => {
    const c = b.dataset.cls;
    Twin.showRec(c, 'card', name(c)).then(() => { const el = $('#rc-twin'); if (el) el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); });
  });
}
fetch('/replays.json').then((r) => r.json()).then((j) => { REPLAYS = j.runs || []; replayGrid(); }).catch(() => { const c = $('#rp-cap'); if (c) c.textContent = 'The list of recorded runs did not load.'; });

// ---------- the first screen: one recall in the FDA's words, one button ----------
var heroLeft = 0, heroSeen = true, TWIN = null;
function heroCta() {
  const lead = RECALLS.find((r) => r.number === RC.flood.lead) || RECALLS.find((r) => r.class === 'flood');
  if (!lead) return;
  $('#cta-q').innerHTML = '<p class="q">“' + esc(lead.reason) + '”</p><cite class="q-cite">' + esc(device(lead)) + ', ' + lead.date.slice(0, 4) +
    ' · <a href="' + esc(lead.fda_url) + '" target="_blank" rel="noopener">FDA recall ' + esc(lead.number) + '</a></cite>';
  const mono = TWIN && TWIN.classes && TWIN.classes.flood && TWIN.classes.flood.mono;
  $('#cta-what').innerHTML = 'Floods gatewayd, this station\'s network process, the way the network flooded those monitors' +
    (mono && mono.summary && mono.summary.station_restarts > 0 ? ' (built as one process, the same code <b>restarts the whole station</b>)' : '') + '. Watch which part restarts.';
  const tot = NUM && NUM.recalls && NUM.recalls.total;
  if (tot && tot.micro && tot.mono) {
    $('#hl-runs').textContent = tot.micro.runs === tot.mono.runs ? tot.micro.runs : tot.micro.runs + ' and ' + tot.mono.runs;
    if (NUM.recalls.fda_recalls) $('#hl-recalls').textContent = NUM.recalls.fda_recalls;
    $('#hl-micro').innerHTML = f1(tot.micro.blind_bed_s) + '<i>s</i>';
    $('#hl-mono').innerHTML = f1(tot.mono.blind_bed_s) + '<i>s</i>';
  }
}
function heroBtn(left = heroLeft) {
  heroLeft = left;
  const b = $('#hero-btn'), n = $('#cta-note');
  if (!b) return;
  if (mode !== 'live' || gwDownAt) {
    b.disabled = true; b.textContent = 'Replay this recall on QNX';
    n.textContent = mode === 'live' ? 'The network gateway is restarting. The beds are still monitored inside QNX.' : 'QNX is booting. The replay opens when it is up; the recorded comparison works now.';
    return;
  }
  const running = rcCur && !rcCur.result;
  b.disabled = left > 0;
  b.textContent = left > 0 ? (running && left > 10 ? 'Replay running · ' + (left - 10) + ' s' : 'Next replay in ' + left + ' s') : 'Replay this recall on QNX';
  if (!n.dataset.err) n.textContent = left > 0 && running ? 'One replay at a time, for everyone watching.' : '';
}
$('#hero-btn').addEventListener('click', async (e) => {
  const n = $('#cta-note');
  delete n.dataset.err;
  rcOrigin = 'hero';
  const j = await post({ cmd: 'recall', cls: 'flood' }, e.currentTarget, 0);
  if (j && !j.ok) { rcOrigin = null; n.dataset.err = 1; n.textContent = 'Not started: ' + j.error + '.'; setTimeout(() => { delete n.dataset.err; }, 6000); }
});
$('#hero-rec').addEventListener('click', () => Twin.showRec('flood', 'hero', RC.flood.title));
if ('IntersectionObserver' in window) new IntersectionObserver((es) => { for (const e of es) heroSeen = e.isIntersecting; }, { threshold: 0.35 }).observe($('#stage'));
Twin.init();
Twin.ready.then((j) => { TWIN = j; probeRec(); recallCards(); replayGrid(); });

// a replay, any visitor's, shows as the twin where this visitor is looking
function twinFor(r) {
  const running = !r.result && Twin.now() - r.at < r.ms + 2000;
  if (r.id !== twinId && running) {
    twinId = r.id;
    const where = rcOrigin || (heroSeen ? 'hero' : 'card');
    rcOrigin = null;
    Twin.showLive(r, where, (RC[r.cls] || { title: r.cls }).title + (r.bed ? ', bed ' + r.bed : ''));
  }
  if (r.result && r.id === twinId) {
    const x = r.result, clin = x.clinical_restarts;
    Twin.result('<b>Result:</b> ' + (r.cls === 'loop' ? 'only bed ' + r.bed + '\'s detector went down; the other beds and the alarm engine went on.'
      : clin ? clin + (clin === 1 ? ' restart' : ' restarts') + ' of clinical processes.' : 'the ECG driver, the four detectors, the classifier and the alarm engine went on, 0 restarts.') +
      ' Longest pause in data reaching this page: ' + f1(x.display_gap_s) + ' s. <a href="#rc-live">Full result</a>');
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
// replay buttons say when the next replay can start (one at a time for everyone, then 10 s)
setInterval(() => {
  const left = rcCur ? Math.ceil((rcCur.at + rcCur.ms + 10000 - Date.now()) / 1000) : 0;
  document.querySelectorAll('.rc-btn').forEach((b) => {
    if (mode !== 'live' || gwDownAt) return;
    b.disabled = left > 0;
    b.textContent = left > 0 ? (rcCur.result || left <= 10 ? 'Next replay in ' + left + ' s' : 'Replay running · ' + (left - 10) + ' s') : 'Replay on QNX';
  });
  heroBtn(left);
}, 500);
function onRecall(r) {
  const el = $('#rc-live'); if (!el || !r) return;
  rcCur = r;
  // a result someone else got minutes ago is not shown to a visitor who just arrived
  if (r.result && !rcSeen.has(r.id) && Date.now() - (r.at + r.ms) > 120000) { el.hidden = true; return; }
  rcSeen.add(r.id);
  twinFor(r);
  el.hidden = false;
  if (rcMine && !r.result) { rcMine = false; el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' }); }
  clearInterval(rcTimer);
  const c = RC[r.cls] || { title: r.cls };
  if (!r.result) {
    const tick = () => {
      const left = Math.max(0, Math.ceil((r.at + r.ms - Date.now()) / 1000));
      el.innerHTML = '<h3>Replaying: ' + esc(c.title) + (r.bed ? ', bed ' + r.bed : '') + '</h3><p>Watch the beds, the feed and the console. Result in ' + left + ' s: each bed\'s beats before and during, and every restart, from QNX\'s own counters.</p>';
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
  h += '<p class="' + (clin ? '' : 'good') + '">' + (r.cls === 'loop'
    ? 'Only bed ' + r.bed + '\'s detector went down. The other three beds and the alarm engine went on.'
    : clin ? clin + (clin === 1 ? ' restart' : ' restarts') + ' of clinical processes.' : 'The ECG driver, the four detectors, the classifier and the alarm engine went on: 0 restarts.') + '</p>';
  h += '<table><tr><th>Bed</th><th>Beats, ' + sec + ' s before</th><th>Beats, ' + sec + ' s during</th><th>Detector restarts</th><th>Crash-loop breaker</th></tr>' +
    beds.map(([b, v]) => '<tr><td>' + b + '</td><td>' + (pre[b] ? pre[b].beats : '-') + '</td><td>' + v.beats + '</td><td>' + v.qrsd_restarts + '</td><td>' + (v.breaker_trips ? 'tripped' : '-') + '</td></tr>').join('') + '</table>';
  const m = NUM && NUM.recalls && NUM.recalls.classes[r.cls];
  if (beds.some(([, v]) => v.skipped)) h += '<p>Samples never examined (the detector started fresh after its checkpoint was refused): ' + beds.filter(([, v]) => v.skipped).map(([b, v]) => 'bed ' + b + ': ' + v.skipped.toLocaleString('en-US') + ' samples (' + f1(v.skipped / FS) + ' s)').join(', ') + '. This live site runs QNX in QEMU without KVM, so a fresh start here skips about 1 s of signal; in the measured KVM runs it skipped 0.2 to 0.5 s.</p>';
  h += '<p>gatewayd restarts: ' + x.gatewayd_restarts + ' · alarm engine restarts: ' + x.alarmd_restarts + ' · longest pause in data reaching this page: <b>' + f1(x.display_gap_s) + ' s</b>' +
    (m ? ' (measured with KVM: this build ' + f1(m.micro.display_gap_s) + ' s, one process ' + f1(m.mono.display_gap_s) + ' s; in this build the beds inside QNX are monitored throughout)' : '') + '</p>';
  if (x.dropped_msgs) h += '<p class="bad">' + x.dropped_msgs + ' messages from the corrupted gatewayd failed the page server\'s checks and were dropped.</p>';
  if (m) h += '<p>The same defect in the one-process build of the same code, measured with KVM: ' + (m.mono.station_restarts >= 1 ? 'the whole station restarts, ' : m.mono.station_restarts ? 'the whole station restarted ' + f1(m.mono.station_restarts) + ' times per run on average, ' : '') + '<b class="bad">' + f1(m.mono.blind_bed_s) + ' bed-s</b> without a working detector on average' + (m.mono.ann_missed ? ', ' + f1(m.mono.ann_missed) + ' beats missed' : '') + (m.mono.label_changed ? ', ' + f1(m.mono.label_changed) + ' beats labelled differently' : '') + '. This build, measured the same way with KVM: ' + f1(m.micro.blind_bed_s) + ' bed-s.</p>';
  if (!x.live) h += '<p class="bad">QNX restarted during this replay.</p>';
  el.innerHTML = h;
}

// ---------- evidence (every number comes from numbers.json) ----------
var scribbleAt = 0;
fetch('/numbers.json').then((r) => r.json()).then((n) => {
  NUM = n;
  recallCards();
  if (n.probe && $('#probe-kill').textContent === '…') onProbe(n.probe);
  if (n.recalls && n.recalls.exposure) probeMem(null, n.recalls.exposure.mono);
  heroCta();
  const ul = $('#evidence');
  for (const it of n.evidence) {
    const li = document.createElement('li');
    li.innerHTML = '<b></b><div class="ev-t"><span></span></div>';
    li.firstChild.textContent = it.value;
    const sp = li.querySelector('span');
    sp.innerHTML = it.html;
    // long measurements show three lines; the rest is one press away
    if (sp.textContent.length > 90) {
      sp.className = 'clamp';
      // drop the button where the whole text already fits
      requestAnimationFrame(() => { if (sp.classList.contains('clamp') && sp.scrollHeight <= sp.clientHeight + 1) { sp.classList.remove('clamp'); if (more.isConnected) more.remove(); } });
      const more = document.createElement('button');
      more.type = 'button'; more.className = 'link-btn ev-more'; more.textContent = 'Read all'; more.setAttribute('aria-expanded', 'false');
      more.addEventListener('click', () => { const open = sp.classList.toggle('clamp') === false; more.setAttribute('aria-expanded', String(open)); more.textContent = open ? 'Show less' : 'Read all'; });
      li.lastChild.appendChild(more);
    }
    ul.appendChild(li);
  }
}).catch(() => {});
