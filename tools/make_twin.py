#!/usr/bin/env python3
"""Pick, for each recall fault, the one-process runs the page replays beside the live QNX run.

usage: make_twin.py evidence/recalls/runs web/twin.json [web/replays.json]

Two one-process baselines, picked the same way:
  plain  the plain one-process monitor, no checkpoint resume (MONO=1 NO_RESUME=1): the page's default
  mono   the same code as one process with our checkpoints (MONO=1)
For each fault class and baseline: the <build>-<cls>-N run whose blind bed-seconds is the median of its
10 runs (the lower median, so it never picks the worst run; for memory corruption the median of
missed plus relabelled beats, its usual harm), and the micro run with the same seed ("micro" pairs with
mono, "micro_plain" with plain).
Each run is cut to 10 s before the injection and 30 s after it, times relative to the injection:
  beats   per bed: [arrival time, label, status] as the network client received them; status
          1 = same beat as the uninterrupted run, 0 = extra beat, 2 = label changed
  missed_t per bed: where the beats this run missed should have been (seconds, sample time)
  blind   per bed: [from, to] spans where the alarm engine had no update for that bed (blind_ms grew)
  starts  per bed: times the detector or the alarm engine restarted
  frozen  spans with no frame at all to the network client for more than 1 s (the screen would freeze)
  probe   what the network process could do in that build (kill the alarm engine, write an ECG, fork)
"""
import json, os, statistics, sys

runs, out = sys.argv[1], sys.argv[2]
PRE, POST = 10.0, 30.0

def load(d):
    return json.load(open(os.path.join(runs, d, "trial.json")))

def cut(t):
    ti = t["pre"]
    for x in t["log"]:
        if x[1].startswith("inject "):
            ti = x[0]; break
    r = {"run": None, "build": t["build"], "seed": t["seed"], "summary": t["summary"], "beds": {}, "frozen": []}
    fr = [x - ti for x in t.get("frames", [])]
    fr = [x for x in fr if -PRE <= x <= POST]
    pts = [-PRE] + fr + [POST]
    r["frozen"] = [[round(a, 2), round(b, 2)] for a, b in zip(pts, pts[1:]) if b - a > 1.0 and a >= 0 - 1.0]
    for b, v in t["beds"].items():
        if "beats" not in v:
            r["beds"][b] = {"error": v.get("error", "no data")}; continue
        scored = [x for x in v["beats"] if len(x) > 2]
        first = min((x[2] for x in scored), default=ti)
        # before the scored window (the run's first seconds): every beat as it arrived, status 1
        bt = [[round(x[0] - ti, 2), x[1], 1] for x in v.get("arrivals", []) if x[0] < first and -PRE <= x[0] - ti]
        bt += [[round(x[2] - ti, 2), x[1], x[3] if len(x) > 3 else 1] for x in scored if -PRE <= x[2] - ti <= POST]
        bt.sort()
        tl = [(x[0] - ti, x[1], x[2], x[3]) for x in v.get("timeline", [])]
        blind, starts = [], []
        for p, q in zip(tl, tl[1:]):
            if q[0] < -PRE or p[0] > POST: continue
            if q[1] > p[1]:   # blind time grew between these two updates: it ended at q, lasted (q.blind - p.blind)
                blind.append([round(q[0] - (q[1] - p[1]) / 1000.0, 2), round(q[0], 2)])
            if q[2] > p[2] or q[3] > p[3]:
                starts.append([round(q[0], 2), ("detector" if q[2] > p[2] else "") + ("+alarm engine" if q[3] > p[3] else "")])
        r["beds"][b] = {"record": v["record"], "beats": bt, "blind": blind, "starts": starts,
                        "missed_t": [x for x in v.get("missed_t", []) if -PRE <= x <= POST],
                        "blind_s": v["blind_s"], "missed": v["missed"], "label_changed": v["label_changed"]}
    if t.get("probes"):
        p = t["probes"][0]
        r["probe"] = {k: p[k]["result"] for k in ("kill", "open", "fork") if isinstance(p.get(k), dict)}
    return r

res = {"pre": PRE, "post": POST, "default": "plain", "classes": {}}
names = sorted(os.listdir(runs))

def pick_run(build, cls):
    """the representative run of build for cls, cut for the page, or None"""
    cand = [n for n in names if n.startswith(f"{build}-{cls}-") and os.path.exists(os.path.join(runs, n, "trial.json"))]
    ts = {n: load(n) for n in cand}
    if not ts: return None
    # memory corruption mostly harms silently (beats missed or relabelled, no crash): rank those runs by that
    key = (lambda s: (s["missed"] + s["label_changed"], s["blind_bed_s"])) if cls == "scribble" else (lambda s: (s["blind_bed_s"], s["missed"]))
    order = sorted(cand, key=lambda n: (key(ts[n]["summary"]), n))
    harmed = None
    if cls == "scribble":
        # most corrupted runs change nothing; the median of all would show no harm at all, so show the
        # median of the runs where beats changed, and say how many of all runs that is
        h = [n for n in order if key(ts[n]["summary"])[0] > 0]
        if h: order, harmed = h, len(h)
    pick = order[(len(order) - 1) // 2]
    m = cut(ts[pick]); m["run"] = pick
    m["of"] = len(order)
    if harmed is not None: m["harmed_of"] = len(cand)
    # the run's own totals beside the mean of all of this build's runs of this class, for the label
    m["mean"] = {k: round(sum(ts[n]["summary"][k] for n in cand) / len(cand), 2) for k in ("blind_bed_s", "missed", "label_changed", "ann_missed")}
    m["n"] = len(cand)
    return m

for cls in sorted({n.split("-")[1] for n in names if n.startswith("mono-")}):
    if cls == "control": continue
    entry = {}
    for build, mkey in (("plain", "micro_plain"), ("mono", "micro")):
        m = pick_run(build, cls)
        if not m: continue
        entry[build] = m
        micro = f"micro-{cls}-{m['run'].rsplit('-', 1)[1]}"
        if os.path.exists(os.path.join(runs, micro, "trial.json")):
            q = cut(load(micro)); q["run"] = micro; entry[mkey] = q
    if entry: res["classes"][cls] = entry
json.dump(res, open(out, "w"), separators=(",", ":"))
if len(sys.argv) > 3:
    # every run, one line each: the page's grid of all replays
    keep = ("blind_bed_s", "beds_blind", "missed", "label_changed", "display_gap_s", "station_restarts", "ann_beats", "ann_missed")
    allr = []
    for n in names:
        if n.split("-")[0] not in ("micro", "mono", "plain"): continue   # the page's grid: this station beside either one-process build
        p = os.path.join(runs, n, "trial.json")
        if not os.path.exists(p): continue
        t = json.load(open(p))
        allr.append({"run": n, "build": n.split("-")[0], "cls": t["cls"], "seed": t["seed"], **{k: t["summary"].get(k) for k in keep}})
    json.dump({"runs": allr}, open(sys.argv[3], "w"), separators=(",", ":"))
print({c: {b: (v[b]["run"], v[b]["summary"]["blind_bed_s"], v[b]["summary"]["missed"]) for b in ("plain", "mono") if b in v} for c, v in res["classes"].items()})
