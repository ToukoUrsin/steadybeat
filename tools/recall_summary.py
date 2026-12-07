#!/usr/bin/env python3
"""
Aggregate recall-replay trials (tools/recall_one.sh output dirs, each with trial.json) into one
summary per (build, class): mean and 95% bootstrap CI over seeds, and the paired
mono - micro difference for the same seed. Builds: micro (9 processes), mono (one process, same
checkpoints: the headline baseline) and, when its runs are there, plain (one process, no checkpoint
resume: MONO=1 NO_RESUME=1), with the paired plain - micro and plain - mono differences.
"trials" counts the micro and mono runs (the headline comparison); "trials_by_build" counts each build.

  python3 tools/recall_summary.py OUTDIR > evidence/recalls/summary.json
"""
import glob, json, os, random, sys

KEYS = ["blind_bed_s", "beds_blind", "missed", "extra", "label_changed", "late_alarms", "display_gap_s",
        "station_restarts", "max_gap_ms", "qrsd_restarts", "beds_no_data", "breaker_trips", "ann_beats", "ann_missed"]
CLASSES = ["flood", "rollover", "freeze", "scribble", "loop", "control"]


def boot(xs, n=10000, seed=1):
    if not xs:
        return None
    r = random.Random(seed)
    m = sorted(sum(r.choice(xs) for _ in xs) / len(xs) for _ in range(n))
    return [round(m[int(0.025 * n)], 2), round(m[int(0.975 * n) - 1], 2)]


def mean(xs):
    return round(sum(xs) / len(xs), 2) if xs else None


trials = {}
for f in sorted(glob.glob(os.path.join(sys.argv[1], "*", "trial.json"))):
    t = json.load(open(f))
    s = t["summary"]
    # A bed counter read back from the station's own memory can be garbage in the one-process builds after
    # the memory-corruption fault: the planted writes landed on it (seen: 3,410,189,454 breaker trips,
    # 3,021,722,724 detector restarts). Such a value (over 1e6) is left out and the trial is flagged.
    bad = 0
    for b in t["beds"].values():
        for c in ("qrsd_restarts", "breaker_trips"):
            if b.get(c, 0) > 1e6:
                b[c] = 0
                bad += 1
    if bad:
        s["qrsd_restarts"] = sum(b.get("qrsd_restarts", 0) for b in t["beds"].values())
        s["corrupted_counters"] = bad
    s["breaker_trips"] = sum(b.get("breaker_trips", 0) for b in t["beds"].values() if "blind_s" in b)
    trials[(t["build"], t["cls"], t["seed"])] = s

BUILDS = ("micro", "mono", "plain")
by_build = {b: sum(1 for k in trials if k[0] == b) for b in BUILDS}
out = {"trials": by_build["micro"] + by_build["mono"], "classes": {}}
if by_build["plain"]:
    out["trials_by_build"] = by_build


def paired(row, a, b, cls):
    """row[a_minus_b]: the mean and CI of a - b over the seeds both builds ran"""
    seeds = sorted(set(k[2] for k in trials if k[1] == cls and k[0] == b) &
                   set(k[2] for k in trials if k[1] == cls and k[0] == a))
    if seeds:
        diff = {}
        for k in ("blind_bed_s", "missed", "label_changed", "display_gap_s"):
            xs = [trials[(a, cls, s)][k] - trials[(b, cls, s)][k] for s in seeds]
            diff[k] = {"mean": mean(xs), "ci95": boot(xs)}
        row[f"{a}_minus_{b}"] = {"paired_seeds": len(seeds), **diff}


for cls in CLASSES:
    row = {}
    for build in BUILDS:
        ss = [(k[2], v) for k, v in trials.items() if k[0] == build and k[1] == cls]
        if not ss:
            continue
        d = {"n": len(ss), "seeds": sorted(x for x, _ in ss)}
        for k in KEYS:
            xs = [v.get(k, 0) for _, v in ss]
            d[k] = {"mean": mean(xs), "ci95": boot(xs), "min": min(xs), "max": max(xs), "sum": round(sum(xs), 2)}
        d["trials_any_blind"] = sum(1 for _, v in ss if v["blind_bed_s"] > 0)
        d["trials_missed_beats"] = sum(1 for _, v in ss if v["missed"] > 0)
        d["writable_kb"] = max((v["writable_kb"] or 0) for _, v in ss)
        d["writable_shared_kb"] = max((v["writable_shared_kb"] or 0) for _, v in ss)
        row[build] = d
    paired(row, "mono", "micro", cls)
    paired(row, "plain", "micro", cls)
    paired(row, "plain", "mono", cls)
    out["classes"][cls] = row
json.dump(out, sys.stdout, indent=1)
print()
