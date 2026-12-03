#!/usr/bin/env python3
"""
Compare a campaign's beats with the uninterrupted reference by position, not by beat number.

  compare_pos.py [--json FILE] OUTDIR [OUTDIR...]   (each with campaign-beats-*.json from campaign.py)

campaign.py matches beats by number, which only makes sense when every restart resumes.
This one asks the plain question for any run, with or without checkpoints: of the beats
the reference finds, how many did the run on QNX also report (within 150 ms, the scoring
window of the detector evaluation), and with the same label?
"""
import glob, json, sys

WIN = 54   # 150 ms at 360 Hz

def compare(path):
    d = json.load(open(path))
    q = sorted((r, c) for _, r, c in d["qnx"])
    ref = sorted((r, c) for _, r, c in d["ref"])
    lo, hi = q[0][0], q[-1][0]
    ref = [x for x in ref if lo <= x[0] <= hi]
    i = matched = same = 0
    used = set()
    for r, c in ref:
        while i < len(q) and q[i][0] < r - WIN:
            i += 1
        best = None
        for j in range(i, len(q)):
            if q[j][0] > r + WIN:
                break
            if j not in used and (best is None or abs(q[j][0] - r) < abs(q[best][0] - r)):
                best = j
        if best is not None:
            used.add(best)
            matched += 1
            same += q[best][1] == c
    return {"bed": d["bed"], "ref_beats": len(ref), "found": matched, "missed": len(ref) - matched,
            "extra": len(q) - len(used), "same_label": same}

args = sys.argv[1:]
dest = None
if args[:1] == ["--json"]:
    dest, args = args[1], args[2:]
out = {}
for d in args:
    beds = [compare(p) for p in sorted(glob.glob(d + "/campaign-beats-*.json"))]
    tot = {k: sum(b[k] for b in beds) for k in ("ref_beats", "found", "missed", "extra", "same_label")}
    out[d] = {"beds": beds, "total": tot}
    print(d, json.dumps(tot))
if dest:
    json.dump(out, open(dest, "w"), indent=1)
