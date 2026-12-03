#!/usr/bin/env python3
"""Score beat classes from sbdetect output against MIT-BIH reference labels (AAMI
classes), end to end: a reference beat counts only if the detector found it
(within 150 ms); the classifier's label for that detection is compared.

Usage: eval_class.py <ref_dir> <detections.txt> [--split DS2] [--json out.json]
"""
import json
import sys
from collections import defaultdict

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from eval_qrs import SPLITS, WIN, load_ref  # noqa: E402

AAMI = {}
for c in "NLRej": AAMI[c] = "N"
for c in "AaJS": AAMI[c] = "S"
for c in "VE": AAMI[c] = "V"
AAMI["F"] = "F"
for c in "/fQ": AAMI[c] = "Q"
CL = "NSVFQ"


def main():
    ref_dir, det_path = sys.argv[1], sys.argv[2]
    split = sys.argv[sys.argv.index("--split") + 1] if "--split" in sys.argv else "DS2"
    recs = SPLITS[split]
    det = defaultdict(list)
    for line in open(det_path):
        p = line.split()
        if len(p) >= 4 and p[0].isdigit():
            det[p[0]].append((int(p[1]), p[3]))
    cm = {a: {b: 0 for b in CL + "-"} for a in CL}
    for rec in recs:
        ds = sorted(det[str(rec)])
        j = 0
        for line in open(f"{ref_dir}/{rec}.ref"):
            p = line.split()
            s, sym = int(p[0]), p[1]
            if sym not in AAMI:
                continue
            while j < len(ds) and ds[j][0] < s - WIN:
                j += 1
            got = "-"
            k = j
            best = None
            while k < len(ds) and ds[k][0] <= s + WIN:
                if best is None or abs(ds[k][0] - s) < best:
                    best, got = abs(ds[k][0] - s), ds[k][1]
                k += 1
            cm[AAMI[sym]][got] += 1
    res = {}
    for c in "NSV":
        tp = cm[c][c]
        fn = sum(cm[c].values()) - tp
        fp = sum(cm[a][c] for a in CL if a != c)
        res[c] = {"se": tp / (tp + fn) if tp + fn else 0, "ppv": tp / (tp + fp) if tp + fp else 0,
                  "tp": tp, "fn": fn, "fp": fp}
    print("confusion (rows=reference, cols=predicted, '-'=missed by detector)")
    print("    " + " ".join(f"{c:>6}" for c in CL + "-"))
    for a in CL:
        print(f"{a:>3} " + " ".join(f"{cm[a][b]:>6}" for b in CL + "-"))
    for c in "NSV":
        print(f"{c}: Se={res[c]['se']*100:.1f} +P={res[c]['ppv']*100:.1f}")
    if "--json" in sys.argv:
        json.dump({"split": split, "confusion": cm, "classes": res},
                  open(sys.argv[sys.argv.index("--json") + 1], "w"), indent=1)


if __name__ == "__main__":
    main()
