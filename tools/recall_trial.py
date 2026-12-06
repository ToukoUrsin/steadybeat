#!/usr/bin/env python3
"""
One recall-replay trial against a freshly booted Steadybeat (either build).

  recall_trial.py --port P --cls flood --seed 3 --out trial.json --sbreplay build/host/sbreplay --ecg data/sbe [--serial serial.log]

Connects to gatewayd, lets every bed run for --pre seconds, injects the fault class
through the network port (the way the recalled failures arrived), watches for --post
seconds, reconnecting whenever the network process (or the whole station) restarts,
and then scores the run:
  blind_s       per bed: time alarmd got no update for more than 1 s (no alarm rule could run)
  display_gap_s time the network client got no frames for more than 1 s
  beats         every beat QNX reported vs the same recording through the same pipeline,
                uninterrupted, on the host (sbreplay), matched by position within 150 ms
                (missed, extra, label changed), plus the MIT-BIH reference count
Fault classes (each the failure class of real FDA recalls, data/recalls.json):
  flood     400 malformed requests at the network process (planted leak, 16 MB memory limit)
  rollover  network process's 32-bit uptime clock moved to 3 s before its 49.7-day wrap
  freeze    one request with a \\u escape (planted infinite loop in the request parser)
  scribble  1000 random 8-byte writes into the memory the network process can write
  loop      one bed's detector clock moved to 3 s before its wrap (planted assert, clock in the checkpoint)
  control   nothing
"""
import argparse, collections, json, random, re, socket, subprocess, tempfile, time

ap = argparse.ArgumentParser()
ap.add_argument("--port", type=int, default=7070)
ap.add_argument("--cls", required=True)
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--pre", type=float, default=20)
ap.add_argument("--post", type=float, default=45)
ap.add_argument("--out", required=True)
ap.add_argument("--sbreplay", required=True)
ap.add_argument("--ecg", required=True)
ap.add_argument("--serial")
ap.add_argument("--build", default="")
a = ap.parse_args()
rng = random.Random(a.seed)
SCRIBBLE_N = 1000
FLOOD_N = 400

beats = collections.defaultdict(dict)
events = collections.defaultdict(dict)
snaps = collections.defaultdict(list)     # bed -> [(t, blind_ms, breaker_trips, qrsd_starts, alarmd_starts)]
det_starts = collections.defaultdict(list)
info, frames, log, probes = {}, [], [], []
since_beat = collections.defaultdict(lambda: -1)
since_event = collections.defaultdict(lambda: -1)
s, buf = None, b""
connects = 0
t0 = time.time()

def note(msg):
    log.append((round(time.time() - t0, 2), msg))

def connect():
    global s, buf, connects
    try:
        c = socket.create_connection(("127.0.0.1", a.port), timeout=2)
    except OSError:
        return False
    c.settimeout(0.1)
    s, buf = c, b""
    connects += 1
    if connects > 1:
        for b in range(1, 5):
            send({"cmd": "since", "bed": b, "beat": since_beat[b], "event": since_event[b]})
        note("reconnected")
    return True

def send(obj_or_line):
    line = obj_or_line if isinstance(obj_or_line, str) else json.dumps(obj_or_line, separators=(",", ":"))
    try:
        s.sendall((line + "\n").encode())
    except OSError:
        pass

last_data = time.time()
RECONNECT_S = 3.0   # like the page server: no data for 3 s, drop the connection and connect again

def handle(m):
    global last_data
    t = m.get("t")
    now = time.time() - t0
    if t == "ecg" or (t == "snap" and m.get("ok")):
        last_data = time.time()
    if t == "snap" and m.get("ok"):
        b = m["b"]
        frames.append(now)
        for bid, r, cls, sb in m["beats"]:
            if bid not in beats[b]:
                beats[b][bid] = (r, cls, round(now, 2))   # arrival time: the twin view on the page replays it
            since_beat[b] = max(since_beat[b], bid)
        for e in m["events"]:
            events[b][e["id"]] = dict(e, seen=round(now, 2))
            since_event[b] = max(since_event[b], e["id"])
        snaps[b].append((round(now, 2), m.get("blind_ms", 0), m.get("breaker_trips", 0), m["qrsd_starts"], m["alarmd_starts"], m.get("max_gap_ms", 0)))
        if not det_starts[b] or det_starts[b][-1] != m["det_start"]:
            det_starts[b].append(m["det_start"])
    elif t == "info":
        info[m["b"]] = dict(m, seen=round(now, 2))
    elif t == "probe":
        probes.append(m)
    elif t == "ack":
        note(f"ack {m.get('cmd')} {m.get('result')}")

def inject():
    c = a.cls
    if c == "flood":
        lines = [json.dumps({"cmd": f"x{rng.randrange(1 << 30):08x}", "pad": "A" * 64}) for _ in range(FLOOD_N)]
        try:
            s.sendall(("\n".join(lines) + "\n").encode())
        except OSError:
            pass
        return {"requests": FLOOD_N}
    if c == "rollover":
        send({"cmd": "warp", "name": "gatewayd", "ms": 3000, "id": 9001})
        return {"warp_ms": 3000}
    if c == "freeze":
        send('{"cmd":"crash","name":"\\u0071rsd","bed":1,"mode":"segv","id":9002}')
        return {}
    if c == "scribble":
        send({"cmd": "scribble", "n": SCRIBBLE_N, "seed": a.seed, "id": 9003})
        return {"writes": SCRIBBLE_N}
    if c == "loop":
        bed = rng.randint(1, 4)
        send({"cmd": "warp", "name": "qrsd", "bed": bed, "ms": 3000, "id": 9004})
        return {"bed": bed, "warp_ms": 3000}
    return {}

deadline_connect = t0 + 120
while not connect():
    if time.time() > deadline_connect:
        raise SystemExit("cannot connect")
    time.sleep(0.5)
t_inj = t0 + a.pre
injected = None
end = t_inj + a.post
while time.time() < end:
    if injected is None and time.time() >= t_inj:
        injected = inject()
        t_inj = time.time()
        note(f"inject {a.cls} {injected}")
    try:
        if time.time() - last_data > RECONNECT_S:
            last_data = time.time()
            note("no data for 3 s, reconnecting")
            raise OSError("silent")
        d = s.recv(1 << 16)
        if not d:
            raise OSError("eof")
        buf += d
    except socket.timeout:
        continue
    except OSError:
        s.close()
        time.sleep(0.2)
        while time.time() < end and not connect():
            time.sleep(0.2)
        continue
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        try:
            handle(json.loads(line))
        except ValueError:
            note("bad line")
ti = t_inj - t0

def gaps(ts, lo, hi):
    ts = [lo] + [x for x in ts if lo <= x <= hi] + [hi]
    return sum(y - x for x, y in zip(ts, ts[1:]) if y - x > 1.0)

def at(lst, t):   # last snapshot at or before t
    best = lst[0]
    for x in lst:
        if x[0] <= t:
            best = x
    return best

serial = open(a.serial, errors="replace").read() if a.serial else ""
lost = collections.defaultdict(list)
for m in re.finditer(r"ecgd: bed (\d) lost samples (\d+)-(\d+)", serial):
    lost[int(m.group(1))].append((int(m.group(2)), int(m.group(3))))
WIN = 54
res = {"build": a.build, "cls": a.cls, "seed": a.seed, "pre": a.pre, "post": a.post, "injected": injected,
       "connects": connects, "probes": probes, "frames": [round(x, 2) for x in frames], "display_gap_s": round(gaps(frames, ti, ti + a.post), 2), "beds": {}, "log": log}
for b in range(1, 5):
    if not snaps[b] or b not in info:
        res["beds"][b] = {"error": "no data"}
        continue
    s0, s1 = at(snaps[b], ti), snaps[b][-1]
    blind = (s1[1] - s0[1]) / 1000.0
    rec = info[b]["record"]
    ds = [d for d in det_starts[b] if d is not None and d >= 0]
    got = beats[b]
    end_n = info[b]["head"] - 5 * 360
    lf = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False)
    lf.write("".join(f"{x} {y}\n" for x, y in lost[b])); lf.close()
    out = subprocess.run([a.sbreplay, f"{a.ecg}/{rec}.sbe", str(ds[0]), str(info[b]["rec_start"]), str(end_n + 5 * 360), lf.name],
                         capture_output=True, text=True, check=True).stdout
    ref = sorted((int(r), c) for i, r, c, sb in (l.split() for l in out.split("\n") if l))
    # score from the injection on (the sample acquired at the injection time) to end_n
    n_inj = info[b]["head"] - int((info[b]["seen"] - ti) * 360)
    ref = [x for x in ref if n_inj <= x[0] <= end_n]
    q = sorted(v for v in got.values() if n_inj - WIN <= v[0] <= end_n + WIN)
    used, matched, same, j0 = set(), 0, 0, 0
    relabel, missed_n = set(), []
    for r, c in ref:
        while j0 < len(q) and q[j0][0] < r - WIN:
            j0 += 1
        best = None
        for j in range(j0, len(q)):
            if q[j][0] > r + WIN:
                break
            if j not in used and (best is None or abs(q[j][0] - r) < abs(q[best][0] - r)):
                best = j
        if best is not None:
            used.add(best); matched += 1; same += q[best][1] == c
            if q[best][1] != c:
                relabel.add(best)
        else:
            missed_n.append(r)
    # also against the MIT-BIH reference annotations (cardiologists' labels, not made by this build)
    BEAT = set("NLRBAaJSVrFejnE/fQ?")
    ann = []
    for l in open(f"{a.ecg}/{rec}.ref"):
        p = l.split()
        if len(p) >= 2 and p[1] in BEAT:
            ann.append(int(p[0]))
    rs, rl = info[b]["rec_start"], info[b]["rec_len"]
    apos = []
    for m in range((n_inj - rs) // rl, (end_n - rs) // rl + 1):
        apos += [rs + m * rl + x for x in ann if n_inj <= rs + m * rl + x <= end_n]
    qp = [v[0] for v in q]
    import bisect
    afound = 0
    for x in apos:
        k = bisect.bisect_left(qp, x - WIN)
        afound += k < len(qp) and qp[k] <= x + WIN
    ev = [e for e in events[b].values() if e["on"] and e["seen"] >= ti]
    res["beds"][b] = {
        "record": rec, "blind_s": round(blind, 2), "max_gap_ms": s1[5], "breaker_trips": s1[2] - s0[2], "qrsd_restarts": s1[3] - s0[3],
        "alarmd_restarts": s1[4] - s0[4], "ref_beats": len(ref), "found": matched, "missed": len(ref) - matched,
        "extra": len(q) - len(used), "label_changed": matched - same,
        "lost_samples": sum(y - x for x, y in lost[b]),
        "ann_beats": len(apos), "ann_found": afound, "ann_missed": len(apos) - afound,
        # each beat: sample, label, arrival time, and 1 = matches the uninterrupted run, 0 = extra, 2 = label changed
        "beats": [[v[0], v[1], v[2], 2 if j in relabel else 1 if j in used else 0] for j, v in enumerate(q)],
        # where the beats this run missed should have been, as seconds after the injection (sample time)
        "missed_t": [round((r - n_inj) / 360.0, 2) for r in missed_n],
        # every beat that reached the network client, from the start of the run: [arrival time, label]
        "arrivals": sorted([v[2], v[1]] for v in got.values()),
        "timeline": [[x[0], x[1], x[3], x[4]] for x in snaps[b]],   # (t, blind_ms so far, qrsd starts, alarmd starts) per update
        "alarms": [{"type": e["type"], "latency_ms": e["latency_ms"]} for e in sorted(ev, key=lambda e: e["id"])],
    }
bd = [v for v in res["beds"].values() if "blind_s" in v]
res["summary"] = {
    "blind_bed_s": round(sum(v["blind_s"] for v in bd), 2),
    "beds_blind": sum(1 for v in bd if v["blind_s"] > 0),
    "missed": sum(v["missed"] for v in bd), "extra": sum(v["extra"] for v in bd),
    "label_changed": sum(v["label_changed"] for v in bd), "ref_beats": sum(v["ref_beats"] for v in bd),
    "ann_beats": sum(v["ann_beats"] for v in bd), "ann_missed": sum(v["ann_missed"] for v in bd),
    "late_alarms": sum(1 for v in bd for x in v["alarms"] if x["latency_ms"] > 10000),
    "display_gap_s": res["display_gap_s"],
    "station_restarts": max([v["alarmd_restarts"] for v in bd] or [0]),
    "max_gap_ms": max([v["max_gap_ms"] for v in bd] or [0]),
    "qrsd_restarts": sum(v["qrsd_restarts"] for v in bd),
    "writable_kb": probes[0].get("writable_kb") if probes else None,
    "writable_shared_kb": probes[0].get("writable_shared_kb") if probes else None,
    "beds_no_data": 4 - len(bd),
}
json.dump(res, open(a.out, "w"), indent=1)
print(json.dumps(res["summary"]))
