#!/usr/bin/env python3
"""
One real-time trial against a freshly booted measurement build (RT_TRACE=1 image/build.sh,
with or without FLAT_PRIO=1). Writes OUT/trial.json (what the runner did, host clock) and
OUT/rt.json.gz (every record of the target's trace ring, QNX CLOCK_MONOTONIC ns).

  rt_trial.py --port P --cls freeze --seed 3 --out DIR [--pre 15 --fault 60 --post 8 --gap 1] [--threads 64]

Phases, all marked in the target's own trace through gatewayd ({"cmd":"rtmark"}):
  pre    --pre s of normal monitoring with a client connected (the page's normal load)
  fault  --fault s in which the fault is injected again and again: inject, wait until the
         network process is gone and a new one serves the client, wait --gap s, inject again
  post   --post s after the last recovery, then the trace is dumped ({"cmd":"rt"})
Fault classes (the planted defects of the recall replay, tools/recall_trial.py):
  freeze   one request with a \\u escape: gatewayd's request parser loops forever (it spins
           at 100% CPU until faultd's watchdog sees it spinning and kills it after 2 s without a heartbeat)
  flood    400 malformed requests: gatewayd's planted leak runs it into its memory limit and it crashes
  storm    --threads (default 32) find requests with a \\u escape in one write: gatewayd runs each on
           a thread of its own (the "thread storm" planted defect), so that many threads spin at
           100% CPU at gatewayd's priority at once, until faultd's watchdog kills gatewayd
  control  nothing is injected
  control-busy  nothing is injected; tools/rt_one.sh started a busy loop at priority 1 (below
           every Steadybeat process in both builds) so the virtual CPU never idles: a check on
           how much of the control's jitter is the host waking an idle QEMU, not our software
"""
import argparse, gzip, json, os, random, socket, time

ap = argparse.ArgumentParser()
ap.add_argument("--port", type=int, default=7070)
ap.add_argument("--cls", required=True, choices=["control", "control-busy", "freeze", "flood", "storm"])
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--pre", type=float, default=15)
ap.add_argument("--fault", type=float, default=60)
ap.add_argument("--post", type=float, default=8)
ap.add_argument("--gap", type=float, default=1.0)
ap.add_argument("--threads", type=int, default=32, help="storm: find requests per injection (gatewayd starts at most 64)")
ap.add_argument("--build", default="")
ap.add_argument("--out", required=True)
a = ap.parse_args()
rng = random.Random(a.seed)
FLOOD_N = 400
SILENT_S = 3.0           # like the page server: no data for 3 s, connect again

t0 = time.time()
log = []
def note(msg):
    log.append((round(time.time() - t0, 3), msg))

s, buf, last_data, healthy = None, b"", 0.0, False
drops = 0
rt, rt_end = [], None
connects = 0
alarms = {}              # (bed, alarm id) -> [host s, type, on, latency ms], from the snapshots gatewayd forwards
counters = {}            # mark -> per bed snapshot counters at that moment
last_snap = {}
SNAP_KEYS = ("beats_total", "gaps", "dups", "unclassified", "blind_ms", "max_gap_ms", "qrsd_starts", "raised", "on_time", "max_latency_ms")

def connect():
    global s, buf, last_data, healthy, connects
    try:
        c = socket.create_connection(("127.0.0.1", a.port), timeout=2)
    except OSError:
        return False
    c.settimeout(0.05)
    s, buf, last_data, healthy = c, b"", time.time(), False
    connects += 1
    return True

def drop(why):
    global s, healthy, drops
    drops += 1
    if s:
        try:
            s.close()
        except OSError:
            pass
    s, healthy = None, False
    note("disconnected: " + why)

def send(obj_or_line):
    if not s:
        return False
    line = obj_or_line if isinstance(obj_or_line, str) else json.dumps(obj_or_line, separators=(",", ":"))
    try:
        s.sendall((line + "\n").encode())
        return True
    except OSError:
        drop("send failed")
        return False

def pump(dur):
    """read (and mostly discard) the stream for dur seconds, reconnecting as needed"""
    global buf, last_data, healthy, rt_end
    end = time.time() + dur
    while True:
        now = time.time()
        if now >= end:
            return
        if s is None:
            if not connect():
                time.sleep(0.1)
            continue
        if now - last_data > SILENT_S:
            drop("silent 3 s")
            continue
        try:
            d = s.recv(1 << 16)
            if not d:
                drop("eof")
                time.sleep(0.1)   # the network process is not serving (yet): do not hammer the port
                continue
        except socket.timeout:
            continue
        except OSError as e:
            drop(f"error {e.errno}")
            continue
        last_data = time.time()
        buf += d
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            if line.startswith(b'{"t":"r",'):
                rt.append(json.loads(line)["v"])
            elif line.startswith(b'{"t":"snap"'):
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                if m.get("ok"):
                    last_snap[m["b"]] = {k: m.get(k) for k in SNAP_KEYS}
                    for e in m.get("events", []):
                        alarms.setdefault((m["b"], e["id"]), [round(time.time() - t0, 3), e["type"], e["on"], e.get("latency_ms", -1)])
            elif line.startswith(b'{"t":"hello"'):
                if not healthy:
                    note("serving")
                healthy = True
            elif line.startswith(b'{"t":"rt_end"'):
                rt_end = json.loads(line)
            elif line.startswith(b'{"t":"ack"'):
                m = json.loads(line)
                if m.get("cmd") != "rtmark":
                    note(f"ack {m.get('cmd')} {m.get('result')}")

def wait_healthy(limit):
    end = time.time() + limit
    while time.time() < end and not (s and healthy):
        pump(0.1)
    return bool(s and healthy)

def mark(v):
    wait_healthy(30)
    send({"cmd": "rtmark", "v": v, "id": v})
    counters[v] = {b: dict(c) for b, c in last_snap.items()}
    note(f"mark {v}")

def inject():
    if a.cls == "freeze":
        return send('{"cmd":"crash","name":"\\u0071rsd","bed":1,"mode":"segv","id":9002}')
    if a.cls == "flood":
        lines = [json.dumps({"cmd": f"x{rng.randrange(1 << 30):08x}", "pad": "A" * 64}) for _ in range(FLOOD_N)]
        return send("\n".join(lines))
    if a.cls == "storm":
        # "203" with one character escaped, as a JSON encoder may write it; 32 requests are 1.4 KB,
        # one TCP segment, so gatewayd reads the whole burst at once and starts one thread for each
        return send("\n".join('{"cmd":"find","name":"2\\u00303","id":%d}' % k for k in range(a.threads)))
    return True

while not connect():
    if time.time() - t0 > 120:
        raise SystemExit("cannot connect")
    time.sleep(0.5)
wait_healthy(30)
pump(a.pre)
mark(1)
t_end = time.time() + a.fault
injections = 0
while time.time() < t_end:
    if a.cls.startswith("control"):
        pump(min(1.0, t_end - time.time()))
        continue
    if not wait_healthy(min(30, max(0.1, t_end - time.time()))):
        continue
    send({"cmd": "rtmark", "v": 3, "id": 3})
    if inject():
        injections += 1
        note(f"inject {a.cls} #{injections}")
    # until this gatewayd is gone (crashed or killed by faultd's watchdog), at most 15 s
    lim, d0 = time.time() + 15, drops
    while drops == d0 and time.time() < lim:
        pump(0.1)
    if not wait_healthy(30):
        continue
    pump(a.gap)
mark(2)
pump(a.post)
# dump the trace ring
for attempt in range(5):
    rt.clear(); rt_end = None
    wait_healthy(30)
    send({"cmd": "rt", "id": 7})
    lim = time.time() + 60
    while rt_end is None and time.time() < lim and s is not None:
        pump(0.2)
    if rt_end is not None:
        break
    note("dump incomplete, again")
os.makedirs(a.out, exist_ok=True)
with gzip.open(os.path.join(a.out, "rt.json.gz"), "wt") as f:
    json.dump({"records": rt, "end": rt_end}, f, separators=(",", ":"))
res = {"build": a.build, "cls": a.cls, "seed": a.seed, "threads": a.threads if a.cls == "storm" else 0, "pre": a.pre, "fault": a.fault, "post": a.post, "gap": a.gap,
       "injections": injections, "connects": connects, "records": len(rt), "ring": rt_end, "log": log,
       "alarms": [[b, i] + v for (b, i), v in sorted(alarms.items(), key=lambda x: x[1][0])],
       "counters": {"start": counters.get(1), "end": counters.get(2)}}
json.dump(res, open(os.path.join(a.out, "trial.json"), "w"), indent=1)
print(json.dumps({k: res[k] for k in ("build", "cls", "seed", "injections", "connects", "records")}))
