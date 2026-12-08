'use strict';
// The twin: this live QNX station beside the same code built as one process, recorded with KVM.
// Every number drawn here comes from the live event stream or from /twin.json (tools/make_twin.py).
(function () {
  const GH = 'https://github.com/ToukoUrsin/steadybeat/blob/main/evidence/recalls/runs/';
  const C = { beat: '#46e07e', v: '#ff5a4a', changed: '#ffb020', missed: '#ff8a7a', blind: '#ff4433', frozen: 'rgba(150,162,174,0.24)', text: '#c9d1d8', dim: '#8d979f',
    line: 'rgba(255,255,255,0.07)', cursor: '#f4f7f9', fault: '#ffb020', mark: '#f4f7f9' };
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');

  // the twin draws 5 s before the fault to 20 s after, whatever window twin.json carries
  let DATA = null; const PRE = 5, POST = 20;
  const LIVE_GAP = 1.5;
  // the recorded one-process build the live or recorded station is compared with:
  // plain = a one-process monitor without our checkpoints (the default), mono = one process with them
  const BASES = {
    plain: { name: 'A plain one-process monitor', short: 'Plain one process, no checkpoints', build: 'one process, detectors restart fresh (no checkpoint resume)' },
    mono: { name: 'One process, with our checkpoints', short: 'One process with our checkpoints', build: 'one process, detectors resume from our checkpoints' },
  };
  let BASE = 'plain';
  const ready = fetch('/twin.json').then((r) => r.json()).then((j) => { DATA = j; if (j && BASES[j.default]) BASE = j.default; return j; }).catch(() => null);

  // ---------- what this page received, in server time (ms) ----------
  const store = { beats: { 1: [], 2: [], 3: [], 4: [] }, snaps: [], blind: { 1: [], 2: [], 3: [], 4: [] }, marks: [], records: {}, skews: [], skew: 0 };
  const KEEP = 420000;
  function trim(arr, now, f = (x) => x) { let k = 0; while (k < arr.length && now - f(arr[k]) > KEEP) k++; if (k) arr.splice(0, k); }
  const Twin = {
    ready,
    data: () => DATA,
    base: () => BASE,
    bases: BASES,
    clock(serverAt) {
      const s = serverAt - Date.now();
      store.skews.push(s); if (store.skews.length > 40) store.skews.shift();
      store.skew = Math.max(...store.skews);
    },
    now: () => Date.now() + store.skew,
    beat(b, at, cls) { const a = store.beats[b]; if (a) a.push([at, cls]); },
    // anything at all reached the page (server clock): an ECG frame or a snapshot
    snap(at) {
      const a = store.snaps; if (a.length && at <= a[a.length - 1]) return; a.push(at);
      if (a.length % 200 === 0) { const n = Twin.now(); trim(a, n); for (let b = 1; b <= 4; b++) { trim(store.beats[b], n, (x) => x[0]); trim(store.blind[b], n, (x) => x[1] ?? n); } trim(store.marks, n, (x) => x.t); }
    },
    record(b, name) { store.records[b] = name; },
    // a process died (console line time, server clock)
    down(key, t) {
      const [n, b] = key.split(':');
      if (n === 'qrsd' && store.blind[b]) { const a = store.blind[b]; if (!a.length || a[a.length - 1][1] != null) a.push([t, null]); }
    },
    back(key, t) {
      const [n, b] = key.split(':');
      if (n === 'qrsd' && store.blind[b]) {
        const a = store.blind[b]; if (a.length && a[a.length - 1][1] == null) a[a.length - 1][1] = t;
        store.marks.push({ t, bed: +b, text: 'detector' });
      } else {
        const text = { alarmd: 'alarm engine', gatewayd: 'network gateway', ecgd: 'ECG driver', beatnet: 'classifier' }[n] || n;
        store.marks.push({ t, bed: 0, text });
      }
    },
  };

  // ---------- one side's data, in seconds relative to the fault ----------
  function groupStarts(beds) {
    // the same restart at the same moment on (nearly) every bed is one event: the whole station
    const all = [];
    for (const b in beds) for (const [t, txt] of beds[b].starts) all.push({ t, txt, b });
    const groups = [];
    for (const s of all.sort((p, q) => p.t - q.t)) {
      const g = groups.find((x) => x.txt === s.txt && Math.abs(x.t - s.t) < 0.3);
      if (g) g.beds.add(s.b); else groups.push({ t: s.t, txt: s.txt, beds: new Set([s.b]) });
    }
    return groups;
  }
  function recSide(run) {
    const beds = {};
    let first = Infinity;
    for (let b = 1; b <= 4; b++) {
      const v = run.beds[b] || {};
      beds[b] = { record: v.record || '', beats: v.beats || [], blind: v.blind || [], starts: v.starts || [], missed: v.missed_t || [], error: v.error };
      if (beds[b].beats.length) first = Math.min(first, beds[b].beats[0][0]);
    }
    for (const f of run.frozen || []) first = Math.min(first, f[0]);
    const groups = groupStarts(beds);
    const station = run.summary && run.summary.station_restarts > 0;
    let dark = null;
    if (station) {
      const cands = [...(run.frozen || []).map((f) => f[0]).filter((t) => t >= -1)];
      for (let b = 1; b <= 4; b++) for (const s of beds[b].blind) cands.push(s[0]);
      if (cands.length) dark = Math.min(...cands);
    }
    const side = { beds, frozen: run.frozen || [], global: [], groups, from: Math.min(0, first), station, dark };
    side.quiet = [1, 2, 3, 4].some((b) => beds[b].missed.length || beds[b].beats.some((x) => x[2] === 2));
    side.out = outages(side);
    return side;
  }
  // spans when no bed's beats reach the screen: the client got nothing, or all four beds had no detector at once
  function outages(side) {
    const sp = side.frozen.map(([a, z]) => [a, z]);
    const bl = [1, 2, 3, 4].map((b) => side.beds[b].blind);
    if (bl.every((x) => x.length)) {
      const pts = [...new Set(bl.flat().flat())].sort((p, q) => p - q);
      for (let k = 0; k < pts.length - 1; k++) { const m = (pts[k] + pts[k + 1]) / 2; if (bl.every((x) => x.some(([a, z]) => a <= m && m <= z))) sp.push([pts[k], pts[k + 1]]); }
    }
    sp.sort((p, q) => p[0] - q[0]);
    const out = [];
    for (const s of sp) { const l = out[out.length - 1]; if (l && s[0] <= l[1] + 0.05) l[1] = Math.max(l[1], s[1]); else out.push([s[0], s[1]]); }
    for (const o of out) o.restart = side.groups.some((g) => g.beds.size === 4 && /alarm engine/.test(g.txt) && g.t >= o[0] - 0.05 && g.t <= o[1] + 0.5) ||
      side.global.some(([t, txt]) => /alarm engine/.test(txt) && t >= o[0] - 0.05 && t <= o[1] + 0.5);
    return out;
  }
  function liveSide(r, cursor) {
    const T0 = r.at, rel = (x) => (x - T0) / 1000, lo = -PRE - 1, hi = Math.min(cursor, POST);
    const beds = {};
    for (let b = 1; b <= 4; b++) {
      const beats = [];
      for (const [at, cls] of store.beats[b]) { const t = rel(at); if (t >= lo && t <= hi) beats.push([t, cls]); }
      const blind = [];
      for (const [a, z] of store.blind[b]) { const p = rel(a), q = z == null ? hi : rel(z); if (q >= lo && p <= hi) blind.push([p, Math.min(q, hi)]); }
      const starts = store.marks.filter((m) => m.bed === b).map((m) => [rel(m.t), m.text]).filter(([t]) => t >= lo && t <= hi);
      beds[b] = { record: store.records[b] || '', beats, blind, starts, missed: [] };
    }
    const global = store.marks.filter((m) => !m.bed).map((m) => [rel(m.t), m.text]).filter(([t]) => t >= lo && t <= hi);
    const sn = [];
    for (const at of store.snaps) { const t = rel(at); if (t >= lo && t <= hi) sn.push(t); }
    const frozen = [];
    // this QEMU build streams in bursts about a second apart, so a live freeze is a gap over LIVE_GAP s
    for (let k = 1; k < sn.length; k++) if (sn[k] - sn[k - 1] > LIVE_GAP) frozen.push([sn[k - 1], sn[k]]);
    if (sn.length && hi - sn[sn.length - 1] > LIVE_GAP) frozen.push([sn[sn.length - 1], hi]);
    const from = sn.length ? sn[0] : hi;
    const side = { beds, frozen, global, groups: groupStarts(beds), from, station: false, dark: null, quiet: false, live: true };
    side.out = outages(side);
    return side;
  }

  // ---------- drawing ----------
  const pats = new WeakMap();
  function hatch(c) {
    let p = pats.get(c);
    if (p) return p;
    const t = document.createElement('canvas'); t.width = t.height = 8;
    const g = t.getContext('2d');
    g.fillStyle = 'rgba(255,68,51,0.18)'; g.fillRect(0, 0, 8, 8);
    g.strokeStyle = 'rgba(255,68,51,0.85)'; g.lineWidth = 1.3;
    g.beginPath(); g.moveTo(-2, 10); g.lineTo(10, -2); g.moveTo(-2, 2); g.lineTo(2, -2); g.moveTo(6, 10); g.lineTo(10, 6); g.stroke();
    p = c.createPattern(t, 'repeat'); pats.set(c, p);
    return p;
  }
  function drawSide(cv, side, cursor, note) {
    const dpr = Math.min(devicePixelRatio || 1, 2), W = cv.clientWidth, H = cv.clientHeight;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    const small = W < 420, G = small ? 44 : 58, T = 30, A = 18, R = 8, LH = (H - T - A) / 4, ROW1 = 7, ROW2 = 20;
    const x = (t) => G + (Math.max(-PRE, Math.min(POST, t)) + PRE) / (PRE + POST) * (W - G - R);
    const ly = (b) => T + (b - 1) * LH;
    const cur = Math.min(cursor, POST);
    c.font = '500 12px "Inter Tight", system-ui, sans-serif'; c.textBaseline = 'middle';
    // lanes
    for (let b = 1; b <= 4; b++) {
      c.fillStyle = C.text; c.textAlign = 'left';
      c.fillText('Bed ' + b, 0, ly(b) + LH / 2 - (small ? 0 : 6));
      if (!small && side.beds[b].record) { c.fillStyle = C.dim; c.fillText(side.beds[b].record, 0, ly(b) + LH / 2 + 7); }
      c.fillStyle = 'rgba(255,255,255,0.025)'; c.fillRect(G, ly(b) + 1, W - G - R, LH - 2);
    }
    // before the recording (or before this page was open)
    if (side.from > -PRE + 0.6) {
      const x0 = x(-PRE), x1 = x(Math.min(side.from, cur));
      if (x1 - x0 > 2) {
        c.fillStyle = '#050607'; c.fillRect(x0, T, x1 - x0, H - T - A);
        const nw = c.measureText(note).width;
        if (x1 - x0 > nw + 12) { c.fillStyle = C.dim; c.textAlign = 'center'; c.fillText(note, (x0 + x1) / 2, T + (H - T - A) / 2); }
      }
    }
    // screen frozen: nothing reached the network client
    for (const [a, z] of side.frozen) {
      if (a > cur) continue;
      const x0 = x(a), x1 = x(Math.min(z, cur));
      c.fillStyle = C.frozen; c.fillRect(x0, T, Math.max(2, x1 - x0), H - T - A);
    }
    // no detector running for this bed
    for (let b = 1; b <= 4; b++) for (const [a, z] of side.beds[b].blind) {
      if (a > cur) continue;
      const x0 = x(a), x1 = x(Math.min(z, cur));
      c.fillStyle = hatch(c); c.fillRect(x0, ly(b) + 3, Math.max(2, x1 - x0), LH - 6);
      if (x1 - x0 > 84) { c.fillStyle = '#ffd9d4'; c.textAlign = 'left'; c.font = '600 12px "Inter Tight", system-ui, sans-serif'; c.fillText('NO DETECTOR', x0 + 5, ly(b) + LH / 2); c.font = '500 12px "Inter Tight", system-ui, sans-serif'; }
    }
    // beats, as ticks
    const th = Math.max(6, LH * 0.56);
    for (let b = 1; b <= 4; b++) {
      const y0 = ly(b) + (LH - th) / 2;
      const bt = side.beds[b].beats;
      c.fillStyle = C.beat;
      for (const [t, cls, st] of bt) if (t <= cur && t >= -PRE && cls !== 'V' && st !== 2) c.fillRect(Math.round(x(t)) - 0.75, y0, 1.5, th);
      c.fillStyle = C.v;
      for (const [t, cls, st] of bt) if (t <= cur && t >= -PRE && cls === 'V' && st !== 2) c.fillRect(Math.round(x(t)) - 1, y0 - 1, 2, th + 2);
      // label changed: a hollow amber tick with a small "?"
      c.strokeStyle = C.changed; c.fillStyle = C.changed; c.lineWidth = 1.2; c.font = '700 12px "Inter Tight", system-ui, sans-serif'; c.textAlign = 'center';
      for (const [t, , st] of bt) if (st === 2 && t <= cur && t >= -PRE) { const px = Math.round(x(t)); c.strokeRect(px - 1.5, y0 + 0.5, 3, th - 1); c.fillText('?', px, y0 - 3); }
      // missed: an open circle on the lane's baseline where the beat should have been
      c.strokeStyle = C.missed; c.lineWidth = 1.3;
      for (const t of side.beds[b].missed) if (t <= cur && t >= -PRE) { c.beginPath(); c.arc(x(t), ly(b) + LH - 4.5, 2.6, 0, 7); c.stroke(); }
    }
    // frozen label, above the lanes; live, it is this page's feed that paused (it comes through gatewayd)
    c.textAlign = 'left'; c.font = '600 12px "Inter Tight", system-ui, sans-serif';
    let fEnd = -1;
    const fLabel = side.live ? 'PAGE FEED PAUSED' : 'SCREEN FROZEN', fw = c.measureText(fLabel).width;
    for (const [a] of side.frozen) if (a <= cur) { const lx = Math.max(x(a) + 2, fEnd + 8); if (lx + fw > W) break; c.fillStyle = '#b8c2cb'; c.fillText(fLabel, lx, ROW1); fEnd = lx + fw; }
    // restarts
    const tri = (px, y) => { c.beginPath(); c.moveTo(px - 4, y); c.lineTo(px + 4, y); c.lineTo(px, y + 6); c.closePath(); c.fill(); };
    c.font = '500 12px "Inter Tight", system-ui, sans-serif';
    let labelEnd = -1;
    for (const g of side.groups) {
      if (g.t > cur) continue;
      const px = x(g.t), txt = g.txt.replace(/\+/g, ' + ').trim();
      c.fillStyle = C.mark;
      for (const b of g.beds) tri(px, ly(+b) + 2);
      if (g.beds.size >= 3) {
        c.strokeStyle = 'rgba(244,247,249,0.55)'; c.setLineDash([2, 3]); c.beginPath(); c.moveTo(px + 0.5, T); c.lineTo(px + 0.5, H - A); c.stroke(); c.setLineDash([]);
        const s = 'restart: ' + txt + (g.beds.size === 4 ? ', all four beds' : '');
        const w = c.measureText(s).width, lx = Math.min(Math.max(px + 6, labelEnd + 8), W - w - 2);
        c.fillStyle = C.mark; c.textAlign = 'left'; c.fillText(s, lx, ROW2); labelEnd = lx + w;
      } else for (const b of g.beds) { c.textAlign = 'left'; c.fillStyle = C.mark; const s = txt; c.fillText(s, Math.min(px + 6, W - c.measureText(s).width - 2), ly(+b) + 6); }
    }
    for (const [t, txt] of side.global) {
      if (t > cur) continue;
      const px = x(t);
      c.fillStyle = C.mark; tri(px, T - 6);
      const s = txt + ' restarted', w = c.measureText(s).width, lx = Math.min(Math.max(px + 6, labelEnd + 8), W - w - 2);
      c.textAlign = 'left'; c.fillText(s, lx, ROW2); labelEnd = lx + w;
    }
    // the fault
    const fx = Math.round(x(0)) + 0.5;
    c.strokeStyle = C.fault; c.lineWidth = 1; c.setLineDash([3, 3]); c.beginPath(); c.moveTo(fx, T); c.lineTo(fx, H - A); c.stroke(); c.setLineDash([]);
    // axis
    c.font = '500 12px "Inter Tight", system-ui, sans-serif'; c.fillStyle = C.dim;
    for (let t = -PRE; t <= POST + 0.01; t += 5) {
      const px = x(t);
      c.textAlign = t === -PRE ? 'left' : t >= POST ? 'right' : 'center';
      if (t === 0) { c.fillStyle = C.fault; c.fillText('fault', px, H - A / 2 + 1); c.fillStyle = C.dim; }
      else c.fillText((t > 0 ? '+' : '−') + Math.abs(t) + ' s', px, H - A / 2 + 1);
      c.fillRect(px, H - A, 1, 3);
    }
    // cursor (the part still to come is dimmed, unless an outage already covers it)
    const dark = (side.out || []).some((o) => o[0] <= cur && cur <= o[1]);
    if (cursor < POST && !dark) {
      const cx = Math.round(x(cur)) + 0.5;
      c.fillStyle = 'rgba(5,6,7,0.35)'; c.fillRect(cx, T, W - R - cx, H - T - A);
    }
    // whole-station outages: while the cursor is inside one, the four rows go dark for exactly its length
    for (const o of side.out || []) {
      if (o[0] > cur) continue;
      if (cur <= o[1] && cursor < POST) {
        c.fillStyle = 'rgba(5,6,7,0.86)'; c.fillRect(G, T, W - G - R, H - T - A);
        const big = small ? 15 : 22, mx = G + (W - G - R) / 2, my = T + (H - T - A) / 2;
        c.textAlign = 'center'; c.font = '700 ' + big + 'px "Inter Tight", system-ui, sans-serif';
        const watched = !o.restart && [1, 2, 3, 4].every((b) => !side.beds[b].blind.some(([a, z]) => a <= cur && cur <= z));
        // live, a pause is this page's feed: it reaches the page through gatewayd, while detector status comes over QNX's serial console
        const head = o.restart ? 'STATION RESTARTING' : watched ? (side.live ? 'BEDS STILL WATCHED' : 'SCREEN FROZEN · BEDS STILL WATCHED') : 'ALL FOUR BEDS: NO DATA';
        c.fillStyle = o.restart ? '#ff6b5e' : watched && side.live ? C.beat : '#e9eef2';
        c.fillText(head, mx, my - (small ? 6 : 8));
        c.font = '500 12px "Inter Tight", system-ui, sans-serif'; c.fillStyle = C.text;
        const secs = (cur - o[0]).toFixed(1) + ' s' + (side.live ? '' : ' of ' + (o[1] - o[0]).toFixed(1) + ' s');
        const long = 'page feed paused ' + secs + ': it comes through gatewayd', sub = side.live && c.measureText(long).width < W - G - R - 12 ? long : side.live ? 'feed paused ' + secs : secs;
        c.fillText(sub, mx, my + (small ? 10 : 14));
      } else {
        // after it: a thin mark over the span, with its length
        const x0 = x(o[0]), x1 = x(Math.min(o[1], POST));
        c.fillStyle = o.restart ? '#ff6b5e' : '#c3ccd4'; c.fillRect(x0, T - 3, Math.max(2, x1 - x0), 2);
      }
    }
    if (cursor < POST) {
      const cx = Math.round(x(cur)) + 0.5;
      c.strokeStyle = C.cursor; c.lineWidth = 1.5; c.beginPath(); c.moveTo(cx, T - 2); c.lineTo(cx, H - A); c.stroke();
    }
  }
  // the recorded runs for a class against the chosen baseline: right = the one-process run, left = this station, same seed
  function runsFor(cd) {
    if (!cd) return { right: null, left: null };
    const right = cd[BASE] || cd.mono || null;
    const left = right === cd.plain ? cd.micro_plain : cd.micro;
    return { right, left: left || null };
  }
  function sideStat(side, cursor) {
    const cur = Math.min(cursor, POST);
    let det = 0, beats = 0, relab = 0, missed = 0;
    for (let b = 1; b <= 4; b++) {
      const bd = side.beds[b];
      if (!bd.blind.some(([a, z]) => a <= cur && cur <= z)) det++;
      for (const x of bd.beats) if (x[0] > 0 && x[0] <= cur) { beats++; if (x[2] === 2) relab++; }
      for (const t of bd.missed || []) if (t > 0 && t <= cur) missed++;
    }
    const frozen = side.frozen.some(([a, z]) => a <= cur && cur <= z);
    return { det, beats, frozen, relab, missed, bad: relab + missed };
  }

  // ---------- views ----------
  const views = {};
  function build(slot, where) {
    slot.innerHTML =
      '<div class="twin" role="group" aria-label="Live station beside the recorded one-process build">' +
      '<div class="tw-top"><p class="tw-title"></p><p class="tw-clock" aria-hidden="true"></p><div class="tw-acts"><button type="button" class="link-btn tw-again" hidden>Play again</button><button type="button" class="link-btn tw-close"></button></div></div>' +
      '<div class="tw-cmp" role="group" aria-label="Recorded build on the right"><span>Compare with</span>' +
      Object.keys(BASES).map((b) => '<button type="button" class="tw-base" data-b="' + b + '" aria-pressed="false">' + BASES[b].short + '</button>').join('') + '</div>' +
      '<div class="tw-sides">' +
      ['l', 'r'].map((s) => '<div class="tw-side tw-' + s + '"><div class="tw-h"><span class="tw-tag"></span><b class="tw-name"></b><span class="tw-call" aria-live="polite"></span></div>' +
        '<canvas class="tw-cv" role="img"></canvas><p class="tw-stat"></p><p class="tw-src"></p></div>').join('') +
      '</div>' +
      '<div class="tw-foot"><ul class="tw-legend" aria-label="Legend"><li><i class="lg-beat"></i>beat</li><li><i class="lg-v"></i>V beat</li><li><i class="lg-blind"></i>NO DETECTOR</li><li><i class="lg-frozen"></i>SCREEN FROZEN (live: page feed paused)</li><li><i class="lg-mark"></i>restart</li><li><i class="lg-fault"></i>fault planted</li><li><i class="lg-changed"></i>label changed</li><li><i class="lg-missed"></i>missed beat</li></ul><p class="tw-result" aria-live="polite"></p></div>' +
      '</div>';
    const root = slot.firstElementChild;
    const v = { where, slot, root, mode: null, cls: null, r: null, t0: 0, start: 0, sides: null, cache: null, called: '' };
    $('.tw-close', root).addEventListener('click', () => Twin.hide(where));
    $('.tw-again', root).addEventListener('click', () => Twin.showRec(v.cls, where));
    for (const b of root.querySelectorAll('.tw-base')) b.addEventListener('click', () => Twin.setBase(b.dataset.b));
    views[where] = v;
    return v;
  }
  function srcHtml(run, mono, cls) {
    if (!run) return '';
    const path = 'evidence/recalls/runs/' + run.run + '/trial.json';
    const med = mono && run.harmed_of ? ', the median by missed and relabelled beats of the ' + run.of + ' of ' + run.harmed_of + ' runs in which beats changed (in the other ' + (run.harmed_of - run.of) + ' the corruption hit nothing that mattered)' : mono && run.of > 1 ? ', the median of ' + run.of + ' runs by ' + (cls === 'scribble' ? 'missed and relabelled beats' : 'blind bed-seconds') : mono ? '' : ', same seed as the one-process run';
    const s = run.summary || {}, mn = run.mean;
    // what this run did, beside the mean of all runs of this build and fault
    // missed = annotated beats missed (ann_missed), the count every other number on the page uses; scored over the
    // run's whole window after the fault (trial.json "post", 45 s), of which the panel draws the first POST seconds
    const am = (o) => o.ann_missed != null ? o.ann_missed : o.missed;
    const did = mono ? ' This run, scored over the ' + (run.post || 45) + ' s after the fault (the panel shows the first ' + POST + ' s): ' + (am(s) || 0) + ' beats missed, ' + (s.label_changed || 0) + ' relabelled' + (mn && run.n ? ' (mean of ' + run.n + ': ' + am(mn) + ' and ' + mn.label_changed + ')' : '') + '.' : '';
    return 'Recorded with KVM: run <code>' + esc(run.run) + '</code>' + med + '.' + did + ' Source: <a href="' + GH + encodeURIComponent(run.run) + '/trial.json" target="_blank" rel="noopener">' + esc(path) + '</a>';
  }
  function setup(v, mode, cls) {
    const cd = DATA && DATA.classes && DATA.classes[cls], pr = runsFor(cd), base = cd && pr.right === cd.plain ? 'plain' : 'mono';
    for (const b of v.root.querySelectorAll('.tw-base')) { const on = b.dataset.b === base; b.setAttribute('aria-pressed', String(on)); b.disabled = !cd || !cd[b.dataset.b]; }
    v.mode = mode; v.cls = cls; v.cache = null; v.called = ''; v.resulted = false; v.maxBeats = 0;
    const L = $('.tw-l', v.root), Rt = $('.tw-r', v.root);
    $('.tw-tag', L).textContent = mode === 'live' ? 'LIVE' : 'RECORDED';
    $('.tw-tag', L).className = 'tw-tag ' + (mode === 'live' ? 'live' : 'rec');
    $('.tw-name', L).textContent = mode === 'live' ? 'This QNX station, live now' : 'This station’s nine processes';
    $('.tw-src', L).innerHTML = mode === 'live' ? (cls === 'loop' ? 'Each tick is a beat as it reached this page from QNX, by arrival time. Grey: nothing reached this page for over ' + LIVE_GAP + ' s.'
      : '<b class="tw-why">This page reads QNX through gatewayd, the process this fault hits,</b> so its feed pauses (grey: nothing for over ' + LIVE_GAP + ' s). Detector status comes over QNX\'s serial console, which does not pass through gatewayd.') : srcHtml(pr.left, false);
    $('.tw-tag', Rt).textContent = 'RECORDED'; $('.tw-tag', Rt).className = 'tw-tag rec';
    $('.tw-name', Rt).textContent = BASES[base].name;
    $('.tw-name', Rt).title = 'The same code built as ' + BASES[base].build;
    $('.tw-src', Rt).innerHTML = cd ? srcHtml(pr.right, true, cls) : 'No recorded run for this fault.';
    $('.tw-call', L).textContent = ''; $('.tw-call', Rt).textContent = '';
    $('.tw-call', L).className = 'tw-call'; $('.tw-call', Rt).className = 'tw-call';
    $('.tw-result', v.root).textContent = '';
    $('.tw-again', v.root).hidden = mode === 'live';
    $('.tw-close', v.root).textContent = v.where === 'hero' ? 'Back to the recall' : 'Close';
    v.right = pr.right ? recSide(pr.right) : null;
    v.left = mode === 'rec' && pr.left ? recSide(pr.left) : null;
    $('.tw-cv', L).setAttribute('aria-label', mode === 'live' ? 'Beats arriving live from the four beds of this station' : 'Recorded beats from this station’s build');
    $('.tw-cv', Rt).setAttribute('aria-label', 'Recorded beats from ' + BASES[base].name.toLowerCase());
  }
  function reveal(v) {
    if (v.where === 'hero') { const st = document.getElementById('stage'); st.dataset.view = 'twin'; $('#cta').inert = true; v.slot.inert = false; }
    else v.slot.hidden = false;
    loop();
  }
  Twin.showLive = async function (r, where, title) {
    await ready;
    const v = views[where] || build(document.getElementById(where === 'hero' ? 'hero-twin' : 'rc-twin'), where);
    for (const w in views) if (w !== where && views[w].mode === 'live') Twin.hide(w);
    setup(v, 'live', r.cls);
    v.r = r; v.title = title;
    reveal(v);
  };
  Twin.showRec = async function (cls, where, title) {
    await ready;
    if (!DATA || !DATA.classes[cls]) return false;
    const v = views[where] || build(document.getElementById(where === 'hero' ? 'hero-twin' : 'rc-twin'), where);
    setup(v, 'rec', cls);
    v.title = title || v.title;
    const from = Math.min(v.left ? v.left.from : 0, v.right ? v.right.from : 0);
    v.start = Math.max(-PRE, Math.min(from - 2.5, -1), -4);
    v.t0 = performance.now();
    v.r = null;
    reveal(v);
    if (v.where !== 'hero') v.slot.scrollIntoView({ behavior: reduce.matches ? 'auto' : 'smooth', block: 'nearest' });
    return true;
  };
  Twin.hide = function (where) {
    const v = views[where]; if (!v) return;
    v.mode = null;
    if (where === 'hero') { const st = document.getElementById('stage'); st.dataset.view = 'cta'; $('#cta').inert = false; v.slot.inert = true; const b = document.getElementById('hero-btn'); if (b && !b.disabled) b.focus({ preventScroll: true }); }
    else v.slot.hidden = true;
  };
  // switch the recorded build on the right everywhere, keeping each view where it is in time
  Twin.setBase = function (b) {
    if (!BASES[b] || b === BASE) return;
    BASE = b;
    for (const w in views) {
      const v = views[w];
      if (!v.mode) continue;
      const keep = { t0: v.t0, start: v.start, r: v.r, title: v.title, resulted: v.resulted, res: $('.tw-result', v.root).innerHTML };
      setup(v, v.mode, v.cls);
      Object.assign(v, { t0: keep.t0, start: keep.start, r: keep.r, title: keep.title, resulted: keep.resulted });
      $('.tw-result', v.root).innerHTML = keep.res;
      v.done = false;
    }
    loop();
    document.dispatchEvent(new CustomEvent('twinbase', { detail: b }));
  };
  Twin.liveWhere = () => { for (const w in views) if (views[w].mode === 'live') return w; return null; };
  Twin.result = function (html) { for (const w in views) if (views[w].mode === 'live') { $('.tw-result', views[w].root).innerHTML = html; views[w].resulted = true; views[w].done = false; } };
  // the hero's twin is laid out (hidden) from the start, so the stage never changes height when it appears
  Twin.init = function () {
    const v = build(document.getElementById('hero-twin'), 'hero'); v.slot.inert = true;
    ready.then(() => { if (v.mode || !DATA || !DATA.classes.flood) return; setup(v, 'rec', 'flood'); v.title = 'Network flood'; v.start = 0; v.t0 = performance.now(); try { frame(v); } catch (e) {} v.mode = null; });
  };

  function cursorOf(v) {
    if (v.mode === 'rec') return v.start + (performance.now() - v.t0) / 1000;
    return (Twin.now() - v.r.at) / 1000;
  }
  function frame(v) {
    const cursor = cursorOf(v), cur = Math.min(cursor, POST);
    let left = v.left;
    if (v.mode === 'live') {
      if (v.cache) left = v.cache;
      else { left = liveSide(v.r, cursor); if (cursor > POST + 1) v.cache = left; }
    }
    const L = $('.tw-l', v.root), Rt = $('.tw-r', v.root);
    if (left) drawSide($('.tw-cv', L), left, cursor, v.mode === 'live' ? 'before this page opened' : 'not in this recording');
    if (v.right) drawSide($('.tw-cv', Rt), v.right, cursor, 'not in this recording');
    // what each side shows at the cursor
    const dash = (n) => cur > 0 ? n : '–';
    // beats can be scored as missed or relabelled only against a reference, after the run: the live side counts beats
    const fmt = (s, live) => s ? '<span>Detectors running</span> <b class="' + (s.det < 4 ? 'bad' : 'ok') + '">' + s.det + ' of 4</b>' +
      (!live ? '<span>Missed so far</span> <b class="' + (s.missed ? 'bad' : '') + '">' + dash(s.missed) + '</b><span>Relabelled so far</span> <b class="' + (s.relab ? 'bad' : '') + '">' + dash(s.relab) + '</b>'
        : '<span>' + (left && left.from > 0.5 ? 'Beats seen since this page opened' : 'Beats since the fault') + '</span> <b>' + dash(s.beats) + '</b>') + (s.frozen ? '<span class="fz">' + (live ? 'Page feed paused' : 'Screen frozen') + '</span>' : '') : '';
    const sl = left && sideStat(left, cursor), sr = v.right && sideStat(v.right, cursor);
    // beats that reached this page since the fault: a count that only grows (the fault time can be refined once QNX confirms it)
    if (sl && v.mode === 'live') sl.beats = v.maxBeats = Math.max(v.maxBeats || 0, sl.beats);
    const hl = fmt(sl, v.mode === 'live'), hr = fmt(sr, false);
    if ($('.tw-stat', L)._h !== hl) { $('.tw-stat', L).innerHTML = hl; $('.tw-stat', L)._h = hl; }
    if ($('.tw-stat', Rt)._h !== hr) { $('.tw-stat', Rt).innerHTML = hr; $('.tw-stat', Rt)._h = hr; }
    // the moment: the one-process station goes dark, this one does not
    let call = '';
    if (v.right && v.right.station && v.right.dark != null && cur >= v.right.dark) call = 'Whole station restarting';
    if (call && v.right.groups.some((g) => g.beds.size >= 3 && g.t <= cur)) call = 'Whole station restarted';
    const nb = (n) => n + (n === 1 ? ' beat' : ' beats') + ' missed or relabelled so far';
    let lt = '', lc = '';
    if (call && sr && sr.bad > 0) call += ' · ' + nb(sr.bad);
    if (call) { const ok = sl && sl.det === 4; lt = v.cls === 'loop' && sl ? 'Only one bed\'s detector restarts' : ok ? (v.mode === 'live' ? 'Every bed still monitored inside QNX' : 'Every bed still monitored') : sl ? sl.det + ' of 4 detectors running' : ''; lc = ok || v.cls === 'loop' ? 'good' : 'bad'; }
    else if (sr && sr.bad > 0) {
      call = nb(sr.bad);
      if (v.mode === 'rec' && sl) { lt = sl.bad ? nb(sl.bad) : 'No beat missed or relabelled'; lc = sl.bad ? 'bad' : 'good'; }
      // live: beats are scored only after the run, so say what can be seen now
      else if (sl) { lt = sl.det === 4 ? 'Every bed still monitored inside QNX' : sl.det + ' of 4 detectors running'; lc = sl.det === 4 ? 'good' : 'bad'; }
    }
    const key = call + '|' + lt;
    if (key !== v.called) {
      v.called = key;
      const cr = $('.tw-call', Rt), cl = $('.tw-call', L);
      cr.textContent = call; cr.className = 'tw-call' + (call ? ' bad on' : '');
      cl.textContent = lt; cl.className = 'tw-call' + (lt ? ' ' + lc + ' on' : '');
    }
    const sign = cur < 0 ? '−' : '+';
    const wait = v.mode === 'live' && v.r && v.r.ms && !v.resulted ? Math.ceil((v.r.at + v.r.ms - Twin.now()) / 1000) : 0;
    const clock = cursor >= POST ? (v.mode === 'live' ? (wait > 1 ? 'Result in ' + wait + ' s' : v.r && v.r.ms && !v.resulted ? 'Result coming from QNX' : 'Replay window over') : 'End of recording') : 't = ' + sign + Math.abs(cur).toFixed(1) + ' s';
    const t = $('.tw-title', v.root), title = (v.title || '') + (v.mode === 'rec' ? ' · recorded comparison' : cursor >= POST ? ' · replay on QNX' : ' · replay running on QNX');
    if (t.textContent !== title) t.textContent = title;
    $('.tw-clock', v.root).textContent = clock;
    if (v.mode === 'rec' && cursor >= POST + 0.2) $('.tw-again', v.root).hidden = false;
  }
  let timer = null;
  function tick() {
    let any = false;
    for (const w in views) {
      const v = views[w];
      if (!v.mode || document.hidden) continue;
      any = true;
      const done = v.done && v.doneW === v.root.clientWidth;
      if (done) continue;
      try { frame(v); } catch (e) { console.error(e); }
      const c = cursorOf(v);
      v.done = c > POST + 1.5 && (v.mode === 'rec' || (v.cache && (v.resulted || !v.r.ms || Twin.now() > v.r.at + v.r.ms + 3000))); v.doneW = v.root.clientWidth;
    }
    if (!any) { clearInterval(timer); timer = null; }
  }
  function loop() { for (const w in views) views[w].done = false; if (!timer) timer = setInterval(tick, 66); tick(); }
  window.addEventListener('resize', () => { for (const w in views) views[w].done = false; });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loop(); });
  window.Twin = Twin;
})();
