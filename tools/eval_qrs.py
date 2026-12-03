#!/usr/bin/env python3
"""Score detected beats against the MIT-BIH reference annotations.

Matching rule (as in ANSI/AAMI EC57): a detection within 150 ms (54 samples) of a
reference beat is a true positive; each reference beat matches at most one detection.
Reference beats are the beat-type annotations; non-beat annotations are ignored.
Ventricular flutter episodes (between '[' and ']' marks, record 207) are excluded
from scoring, as is customary for QRS detection.

Usage: eval_qrs.py <ref_dir> <detections.txt> [--json out.json]
"""
import json
import sys
from collections import defaultdict

BEAT = set("NLRBAaJSVrFejnE/fQ?")
# Inter-patient split of de Chazal et al. 2004 (paced records 102, 104, 107, 217 in neither).
SPLITS = {
    "DS1": [101, 106, 108, 109, 112, 114, 115, 116, 118, 119, 122, 124, 201, 203, 205, 207,
            208, 209, 215, 220, 223, 230],
    "DS2": [100, 103, 105, 111, 113, 117, 121, 123, 200, 202, 210, 212, 213, 214, 219, 221,
            222, 228, 231, 232, 233, 234],
}
WIN = 54


def load_ref(path):
    beats, excl, start = [], [], None
    for line in open(path):
        p = line.split()
        s, sym = int(p[0]), p[1]
        if sym == "[":
            start = s
        elif sym == "]" and start is not None:
            excl.append((start, s)); start = None
        elif sym in BEAT:
            beats.append(s)
    return beats, excl


def in_excl(x, excl):
    return any(a - WIN <= x <= b + WIN for a, b in excl)


def score(ref, det, excl):
    ref = [r for r in ref if not in_excl(r, excl)]
    det = sorted(d for d in det if not in_excl(d, excl))
    used = [False] * len(det)
    tp = 0
    j = 0
    for r in ref:
        while j < len(det) and det[j] < r - WIN:
            j += 1
        best, bk = None, None
        k = j
        while k < len(det) and det[k] <= r + WIN:
            if not used[k] and (best is None or abs(det[k] - r) < best):
                best, bk = abs(det[k] - r), k
            k += 1
        if bk is not None:
            used[bk] = True
            tp += 1
    fn = len(ref) - tp
    fp = len(det) - tp
    return tp, fp, fn


def main():
    ref_dir, det_path = sys.argv[1], sys.argv[2]
    det = defaultdict(list)
    meta = {}
    for line in open(det_path):
        p = line.split()
        if not p:
            continue
        if p[0] == "END":
            meta[p[1]] = {"beats": int(p[2]), "samples": int(p[3]), "us": float(p[4])}
        elif len(p) >= 2 and p[0].isdigit():
            det[p[0]].append(int(p[1]))
    rows = []
    T = F = N = 0
    only = None
    if "--split" in sys.argv:
        only = set(SPLITS[sys.argv[sys.argv.index("--split") + 1]])
    for rec in sorted(meta):
        if only is not None and int(rec) not in only:
            continue
        ref, excl = load_ref(f"{ref_dir}/{rec}.ref")
        tp, fp, fn = score(ref, det[rec], excl)
        T += tp; F += fp; N += fn
        se = tp / (tp + fn) if tp + fn else 1
        pp = tp / (tp + fp) if tp + fp else 1
        rows.append({"record": rec, "tp": tp, "fp": fp, "fn": fn, "se": se, "ppv": pp, **meta[rec]})
    tot = {"records": len(rows), "tp": T, "fp": F, "fn": N,
           "se": T / (T + N), "ppv": T / (T + F), "der": (F + N) / (T + N)}
    for r in rows:
        print(f"{r['record']} tp={r['tp']} fp={r['fp']} fn={r['fn']} se={r['se']*100:.2f} ppv={r['ppv']*100:.2f}")
    print(f"TOTAL records={tot['records']} beats={T+N} tp={T} fp={F} fn={N} "
          f"se={tot['se']*100:.3f} ppv={tot['ppv']*100:.3f} der={tot['der']*100:.3f}")
    if "--json" in sys.argv:
        json.dump({"total": tot, "records": rows}, open(sys.argv[sys.argv.index("--json") + 1], "w"), indent=1)


if __name__ == "__main__":
    main()
