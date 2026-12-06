#!/usr/bin/env python3
"""
Aggregate recall-replay trials (tools/recall_one.sh output dirs, each with trial.json) into one
summary per (build, class): mean and 95% bootstrap CI over seeds, and the paired
mono - micro difference for the same seed.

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
    s["breaker_trips"] = sum(b.get("breaker_trips", 0) for b in t["beds"].values() if "blind_s" in b)
    trials[(t["build"], t["cls"], t["seed"])] = s

out = {"trials": len(trials), "classes": {}}
for cls in CLASSES:
    row = {}
    for build in ("micro", "mono"):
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
    seeds = sorted(set(k[2] for k in trials if k[1] == cls and k[0] == "micro") &
                   set(k[2] for k in trials if k[1] == cls and k[0] == "mono"))
    if seeds:
        diff = {}
        for k in ("blind_bed_s", "missed", "label_changed", "display_gap_s"):
            xs = [trials[("mono", cls, s)][k] - trials[("micro", cls, s)][k] for s in seeds]
            diff[k] = {"mean": mean(xs), "ci95": boot(xs)}
        row["mono_minus_micro"] = {"paired_seeds": len(seeds), **diff}
    out["classes"][cls] = row
json.dump(out, sys.stdout, indent=1)
print()
