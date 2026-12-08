#!/usr/bin/env python3
"""
web/storm.json: one recorded thread-storm run per build, update by update, for the page's chart.

  make_storm.py evidence/realtime/runs web/storm.json

From campaign c4 (evidence/realtime, "Thread storm"): the prio and flat storm32 runs of one seed, the
seed whose flat run has the median number of missed deadlines. For each detector update in the
fault phase: when its 200 ms cycle was released (seconds from the start of the fault phase) and the time
from that release to the update reaching alarmd (ms). Over 200 ms is a missed deadline, counted exactly
as tools/rt_summary.py counts deadline_misses_fault (qrsd_cycle). Also each storm's injection and the
start of the replacement gatewayd.
Every time is from the target's own trace (QNX CLOCK_MONOTONIC), as in rt_summary.py.
"""
import gzip, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from rt_summary import QRS_WAKE, QRS_DONE, MARK, GW_START

def series(d):
    rt = json.load(gzip.open(os.path.join(d, "rt.json.gz"), "rt"))
    recs = sorted(rt["records"], key=lambda r: r[1])
    marks = [(r[1], r[4]) for r in recs if r[2] == MARK]
    f0 = next(t for t, v in marks if v == 1)
    f1 = next((t for t, v in marks if v == 2), recs[-1][1])
    inj = [t for t, v in marks if v == 3]
    gws = [r[1] for r in recs if r[2] == GW_START]
    hits = []
    for ti in inj:
        nxt = [g for g in gws if g > ti]
        hits.append([round((ti - f0) / 1e9, 3), round(((nxt[0] if nxt else f1) - f0) / 1e9, 3)])
    last_wake, pts = {}, {}
    late = 0
    for i, t, k, bed, a, b in recs:
        if k == QRS_WAKE:
            last_wake[bed] = (t, a)
        elif k == QRS_DONE and bed in last_wake:
            tw, due = last_wake[bed]
            if f0 <= tw <= f1:
                pts.setdefault(bed, []).append([round((due - f0) / 1e9, 3), round((t - due) / 1e6, 2)])
                late += t > due + 200000000
    return {"run": os.path.basename(d), "fault_s": round((f1 - f0) / 1e9, 1), "storms": hits,
            "updates": sum(len(p) for p in pts.values()), "late": late, "beds": {str(b): pts[b] for b in sorted(pts)}}

def main():
    root, out = sys.argv[1], sys.argv[2]
    seeds = sorted({n.rsplit("-", 1)[1] for n in os.listdir(root) if n.startswith("flat-storm-")}, key=int)
    flat = {s: series(os.path.join(root, "flat-storm-" + s)) for s in seeds}
    order = sorted(seeds, key=lambda s: (flat[s]["late"], int(s)))
    s = order[(len(order) - 1) // 2]
    prio = series(os.path.join(root, "prio-storm-" + s))
    doc = {"seed": int(s), "deadline_ms": 200, "threads": 32,
           "source": "evidence/realtime/runs/{prio,flat}-storm-" + s + "/rt.json.gz (campaign c4, QNX 8.0 in QEMU with KVM)",
           "flat_late_by_seed": {k: flat[k]["late"] for k in seeds},
           "runs": {"prio": prio, "flat": flat[s]}}
    json.dump(doc, open(out, "w"), separators=(",", ":"))
    print(f"seed {s}: prio {prio['late']} of {prio['updates']} late, flat {flat[s]['late']} of {flat[s]['updates']} late; "
          f"{len(prio['storms'])} / {len(flat[s]['storms'])} storms; {os.path.getsize(out)} bytes")

if __name__ == "__main__":
    main()
