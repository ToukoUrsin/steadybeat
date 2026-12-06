#!/usr/bin/env python3
"""
Fault-injection campaign against a running Steadybeat QNX system.

  campaign.py --port 7070 --minutes 20 --every 5 --out out/campaign.json --sbreplay build/host/sbreplay --ecg data/sbe

Connects to gatewayd right after boot, records every beat each bed produces, and
every N seconds asks faultd to crash a random component (SIGSEGV, SIGKILL, or a hang
that only the alarmd watchdog can detect). At the end it replays the same recording
through the same pipeline on the host *without* interruption (sbreplay) and compares
the two beat streams beat by beat.
"""
import argparse, json, random, re, socket, subprocess, tempfile, time, collections

ap = argparse.ArgumentParser()
ap.add_argument("--port", type=int, default=7070)
ap.add_argument("--minutes", type=float, default=20)
ap.add_argument("--every", type=float, default=5)
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--out", required=True)
ap.add_argument("--sbreplay", required=True)
ap.add_argument("--ecg", required=True)
ap.add_argument("--pairs", type=float, default=0, help="chance that a fault is joined 0.3 s later by a second one on another process")
ap.add_argument("--serial", help="QNX console log: ecgd reports the sample ranges its front-end FIFO dropped")
a = ap.parse_args()
rng = random.Random(a.seed)

FAULTS = ([("qrsd", m) for m in ("segv", "kill", "hang")] * 2 +
          [("ecgd", "segv"), ("ecgd", "kill"), ("alarmd", "segv"), ("alarmd", "kill"),
           ("beatnet", "segv"), ("beatnet", "kill")] + ([("alarmd", "hang")] if a.pairs else []))

s = socket.create_connection(("127.0.0.1", a.port), timeout=10)
s.settimeout(0.1)
reconnects = 0
pending_reconnect = False

def reconnect():
    """gatewayd died or was restarted by faultd's watchdog: connect again and ask for every beat
    and alarm event after the last ones we have (the network process holds no patient data)."""
    global s, buf, pending_reconnect
    try:
        s.close()
    except OSError:
        pass
    while time.time() < end + 8:
        try:
            s = socket.create_connection(("127.0.0.1", a.port), timeout=2)
            break
        except OSError:
            time.sleep(0.2)
    else:
        return
    s.settimeout(0.1)
    buf = b""
    pending_reconnect = True   # counted once data arrives: while gatewayd restarts, QEMU's port forward accepts and then closes
    for b in range(1, 5):
        lb = max(beats[b]) if beats[b] else -1
        le = max(events[b]) if events[b] else -1
        try:
            s.sendall((json.dumps({"cmd": "since", "bed": b, "beat": lb, "event": le}) + "\n").encode())
        except OSError:
            pass
beats = collections.defaultdict(dict)        # bed -> id -> (r, cls)
events = collections.defaultdict(dict)       # bed -> id -> event
last_snap, info, status, probe = {}, {}, None, None
det_starts = collections.defaultdict(list)
faults, acks = [], {}
buf = b""
t0 = time.time()
next_fault = t0 + 10            # let every bed learn first
fid = 0
end = t0 + a.minutes * 60

def handle(m):
    global status, probe
    t = m["t"]
    if t == "snap" and m.get("ok"):
        b = m["b"]
        for bid, r, cls, sb in m["beats"]:
            if bid in beats[b] and beats[b][bid] != (r, cls):
                print("CONFLICT", b, bid, beats[b][bid], (r, cls))
            beats[b][bid] = (r, cls)
        for e in m["events"]:
            events[b][e["id"]] = e
        if not det_starts[b] or det_starts[b][-1] != m["det_start"]:
            det_starts[b].append(m["det_start"])
        mm = dict(m); mm.pop("beats"); mm.pop("events"); last_snap[b] = mm
    elif t == "info":
        info[m["b"]] = m
    elif t == "status":
        status = m
    elif t == "probe":
        probe = m
    elif t == "ack":
        acks[m["id"]] = m["result"]

while time.time() < end + 8:
    now = time.time()
    if now >= next_fault and now < end:
        name, mode = rng.choice(FAULTS)
        fid += 1
        cmd = {"cmd": "crash", "name": name, "mode": mode, "id": fid}
        if name == "qrsd":
            cmd["bed"] = rng.randint(1, 4)
        faults.append({"id": fid, "t": round(now - t0, 2), **{k: v for k, v in cmd.items() if k != "cmd"}})
        try:
            s.sendall((json.dumps(cmd, separators=(",", ":")) + "\n").encode())
        except OSError:
            pass
        if a.pairs and rng.random() < a.pairs:
            # a second fault on a different process, while the first is still being repaired
            while True:
                name2, mode2 = rng.choice(FAULTS)
                bed2 = rng.randint(1, 4) if name2 == "qrsd" else 0
                if (name2, bed2) != (name, cmd.get("bed", 0)):
                    break
            time.sleep(0.3)
            fid += 1
            cmd2 = {"cmd": "crash", "name": name2, "mode": mode2, "id": fid}
            if name2 == "qrsd":
                cmd2["bed"] = bed2
            faults.append({"id": fid, "t": round(time.time() - t0, 2), "pair": True, **{k: v for k, v in cmd2.items() if k != "cmd"}})
            try:
                s.sendall((json.dumps(cmd2, separators=(",", ":")) + "\n").encode())
            except OSError:
                pass
        next_fault = now + a.every
    try:
        d = s.recv(1 << 16)
        if not d:
            raise OSError("eof")
        buf += d
        if pending_reconnect:
            reconnects += 1; pending_reconnect = False
    except socket.timeout:
        continue
    except OSError:
        time.sleep(0.2)
        reconnect()
        continue
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        handle(json.loads(line))

# reference: the same recording through the same pipeline, uninterrupted
result = {"minutes": a.minutes, "every_s": a.every, "seed": a.seed, "pairs": a.pairs, "faults": len(faults),
          "paired_faults": sum(1 for f in faults if f.get("pair")), "reconnects": reconnects,
          "faults_by_kind": collections.Counter(f"{f['name']}:{f['mode']}" for f in faults),
          "acks_ok": sum(1 for f in faults if acks.get(f["id"]) == "OK"), "beds": {}, "probe": probe,
          "status": status["comp"] if status else None}
# samples the simulated front-end dropped (ecgd down longer than its FIFO): the reference gets the same zeros
lost = collections.defaultdict(list)
if a.serial:
    for m in re.finditer(r"ecgd: bed (\d) lost samples (\d+)-(\d+)", open(a.serial, errors="replace").read()):
        lost[int(m.group(1))].append((int(m.group(2)), int(m.group(3))))
for b in sorted(beats):
    rec = info[b]["record"]
    got = beats[b]
    ds = [d for d in det_starts[b] if d is not None and d >= 0]
    first = ds[0]
    last_id = max(got)
    last_r = max(r for r, c in got.values())
    lf = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False)
    lf.write("".join(f"{x} {y}\n" for x, y in lost[b])); lf.close()
    out = subprocess.run([a.sbreplay, f"{a.ecg}/{rec}.sbe", str(first), str(info[b]["rec_start"]), str(last_r + 5 * 360), lf.name],
                         capture_output=True, text=True, check=True).stdout
    ref = {}
    for line in out.split("\n"):
        if line:
            i, r, c, sb = line.split()
            ref[int(i)] = (int(r), c)
    ids = range(0, last_id + 1)
    missing = [i for i in ids if i not in got]
    same = sum(1 for i in ids if i in got and ref.get(i) == got[i])
    diff = [(i, got[i], ref.get(i)) for i in ids if i in got and ref.get(i) != got[i]]
    lat = [e["latency_ms"] for e in events[b].values() if e["on"] and e["latency_ms"] >= 0]
    result["beds"][b] = {
        "record": rec, "det_starts": ds, "beats_qnx": len(got), "beats_ref_in_range": sum(1 for i in ref if i <= last_id),
        "identical": same, "missing": len(missing), "different": len(diff), "diff_examples": diff[:10],
        "events": sorted(events[b].values(), key=lambda e: e["id"]), "alarm_latencies_ms": lat,
        "snap": last_snap.get(b), "info": info.get(b),
        "lost_ranges": lost[b], "lost_samples": sum(y - x for x, y in lost[b]),
    }
    json.dump({"bed": b, "qnx": sorted((i, r, c) for i, (r, c) in got.items()), "ref": sorted((i, r, c) for i, (r, c) in ref.items())},
              open(a.out.replace(".json", f"-beats-{b}.json"), "w"))
tot = lambda k: sum(v[k] for v in result["beds"].values())
result["summary"] = {"beats": tot("beats_qnx"), "identical": tot("identical"), "missing": tot("missing"),
                     "different": tot("different"),
                     "max_alarm_latency_ms": max([x for v in result["beds"].values() for x in v["alarm_latencies_ms"]] or [None])}
json.dump(result, open(a.out, "w"), indent=1, default=list)
print(json.dumps(result["summary"]), "faults", len(faults), dict(result["faults_by_kind"]))
