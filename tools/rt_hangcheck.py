#!/usr/bin/env python3
"""
Does the ECG stream keep flowing while alarmd hangs? Boots an image (any build, RT_TRACE or
not), connects to gatewayd as the page's server does, and injects alarmd hangs through faultd
({"cmd":"crash","name":"alarmd","mode":"hang"}: alarmd pauses and answers no one until faultd's
watchdog kills it and SLM restarts it). For each hang it reports, from the stream gatewayd sends:
  ecg_per_s      ECG messages per second, each second from the injection until snapshots are ok again
  samples_per_s  ECG samples per second (all beds, after gatewayd's 2:1 decimation; 4 x 180 when live)
  max_ecg_gap_s  the longest time between two ECG messages in that window
  snap_bad_s     from the injection to the first snapshot that is ok again ({"t":"snap","ok":1})
  not_ok         snapshots gatewayd reported as not ok ({"t":"snap","ok":0})
  drops          times the connection broke (gatewayd restarted)
and the same ECG numbers for the 10 s before the first hang, as a baseline.

  rt_hangcheck.py --image DIR [--hangs 3] [--gap 15] [--out result.json]
  rt_hangcheck.py --port P ...      (an image that is already running)
"""
import argparse, json, os, socket, subprocess, tempfile, time

ap = argparse.ArgumentParser()
ap.add_argument("--image", help="image directory (ifs.bin, disk-qemu.qcow2); boots it with image/run-qemu.sh")
ap.add_argument("--port", type=int, default=0)
ap.add_argument("--hangs", type=int, default=3)
ap.add_argument("--gap", type=float, default=15, help="seconds after a hang ends before the next one")
ap.add_argument("--pre", type=float, default=20)
ap.add_argument("--limit", type=float, default=30, help="seconds to wait for snapshots to be ok again")
ap.add_argument("--out")
a = ap.parse_args()

here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
qemu = None
serial = None
if a.image:
    s0 = socket.socket(); s0.bind(("127.0.0.1", 0)); a.port = s0.getsockname()[1]; s0.close()
    tmp = tempfile.mkdtemp(prefix="sbhang-")
    serial = os.path.join(tmp, "serial.log")
    env = dict(os.environ, SERIAL_LOG=serial, IMAGE_DIR=a.image, QEMU_RESTORE="0")
    qemu = subprocess.Popen([os.path.join(here, "image/run-qemu.sh"), os.path.join(tmp, "s.sock"), str(a.port)], env=env)
    for _ in range(900):
        if os.path.exists(serial) and b"gatewayd: listening" in open(serial, "rb").read():
            break
        if qemu.poll() is not None:
            raise SystemExit("QEMU exited before boot finished")
        time.sleep(0.2)
    else:
        qemu.kill(); raise SystemExit("QNX did not boot")

t0 = time.time()
ev = []          # (t, kind, value): kind ecg (samples), snap1, snap0, drop, connect
s, buf = None, b""

def connect():
    global s, buf
    while True:
        try:
            s = socket.create_connection(("127.0.0.1", a.port), timeout=2)
            s.settimeout(0.05); buf = b""
            ev.append((time.time(), "connect", 0))
            return
        except OSError:
            time.sleep(0.2)

def pump(dur, until=None):
    global s, buf
    end = time.time() + dur
    while time.time() < end:
        if s is None:
            connect()
        try:
            d = s.recv(1 << 16)
            if not d:
                raise OSError("eof")
        except socket.timeout:
            continue
        except OSError:
            ev.append((time.time(), "drop", 0)); s = None; time.sleep(0.1); continue
        buf += d
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            now = time.time()
            if line.startswith(b'{"t":"ecg"'):
                ev.append((now, "ecg", len(json.loads(line)["s"])))
            elif line.startswith(b'{"t":"snap"'):
                ok = b'"ok":1' in line[:40]
                ev.append((now, "snap1" if ok else "snap0", 0))
                if ok and until and until(now):
                    return True
    return False

def window(t_a, t_b):
    e = [x for x in ev if t_a <= x[0] < t_b]
    ecg = [x for x in e if x[1] == "ecg"]
    secs = int(t_b - t_a) + 1
    per_s = [sum(1 for x in ecg if t_a + k <= x[0] < t_a + k + 1) for k in range(secs)]
    smp = [sum(x[2] for x in ecg if t_a + k <= x[0] < t_a + k + 1) for k in range(secs)]
    ts = [t_a] + [x[0] for x in ecg] + [t_b]
    return {"s": round(t_b - t_a, 2), "ecg_per_s": per_s, "samples_per_s": smp,
            "max_ecg_gap_s": round(max(b - a for a, b in zip(ts, ts[1:])), 2),
            "not_ok": sum(1 for x in e if x[1] == "snap0"), "ok": sum(1 for x in e if x[1] == "snap1"),
            "drops": sum(1 for x in e if x[1] == "drop")}

connect()
while not any(x[1] == "ecg" for x in ev) and time.time() - t0 < 120:   # the stream starts some seconds after "listening"
    pump(0.5)
pump(a.pre)
res = {"image": a.image, "baseline": window(time.time() - 10, time.time()), "hangs": []}
for k in range(a.hangs):
    ti = time.time()
    s.sendall(b'{"cmd":"crash","name":"alarmd","mode":"hang","id":%d}\n' % (100 + k))
    seen_bad = []
    def back(now):   # ok again after at least one not-ok snapshot, a reconnect or a 1 s stall of the stream
        if not seen_bad:
            seen_bad.extend(x for x in ev if x[0] >= ti and x[1] in ("snap0", "drop"))
            ts = [x[0] for x in ev if x[0] >= ti and x[1] in ("ecg", "snap1")]
            if any(b - a > 1.0 for a, b in zip(ts, ts[1:])):
                seen_bad.append((now, "stall", 0))
        return bool(seen_bad)
    ok = pump(a.limit, back)
    te = time.time()
    w = window(ti, te)
    w["snap_bad_s"] = round(te - ti, 2) if ok else None
    first_bad = next((x[0] for x in ev if x[0] >= ti and x[1] in ("snap0", "drop")), None)
    w["first_not_ok_s"] = round(first_bad - ti, 2) if first_bad else None
    res["hangs"].append(w)
    print(json.dumps({"hang": k + 1, **{x: w[x] for x in ("snap_bad_s", "first_not_ok_s", "max_ecg_gap_s", "not_ok", "drops", "ecg_per_s")}}), flush=True)
    pump(a.gap)
if serial:
    log = open(serial, errors="replace").read()
    res["console"] = [l for l in log.splitlines() if "alarmd" in l and ("gatewayd:" in l or "watchdog" in l or "start #" in l)]
if qemu:
    qemu.kill(); qemu.wait()
if a.out:
    json.dump(res, open(a.out, "w"), indent=1)
print(json.dumps({"baseline_ecg_per_s": res["baseline"]["ecg_per_s"], "baseline_max_gap_s": res["baseline"]["max_ecg_gap_s"],
                  "hang_max_ecg_gap_s": [h["max_ecg_gap_s"] for h in res["hangs"]], "snap_bad_s": [h["snap_bad_s"] for h in res["hangs"]],
                  "drops": sum(h["drops"] for h in res["hangs"])}))
