import sys, os
import numpy as np
sys.path.insert(0, os.path.dirname(__file__))
import train_beatnet as T
DS2 = [100, 103, 105, 111, 113, 117, 121, 123, 200, 202, 210, 212, 213, 214, 219, 221, 222, 228, 231, 232, 233, 234]
fd = sys.argv[1]
X1, y1 = T.load(fd, T.DS1); X2, y2 = T.load(fd, DS2)
NM = 42
groups = {"rr": list(range(0, 5)), "width": [5, 6], "rel": list(range(7, 12)), "shape": list(range(12, 12 + NM)), "diff": list(range(12 + NM, 12 + 2 * NM))}
def run(cols, h1=32, h2=16, ep=15, l2=1e-3, binary=False):
    T.H1, T.H2 = h1, h2
    a, b = X1[:, cols], X2[:, cols]
    mu, sd = a.mean(0), a.std(0) + 1e-6
    P = T.train((a - mu) / sd, y1, 1, ep, 2e-3, 256, l2)
    x = (b - mu) / sd
    z1 = np.maximum(x @ P["W1"].T + P["b1"], 0); z2 = np.maximum(z1 @ P["W2"].T + P["b2"], 0)
    pr = (z2 @ P["W3"].T + P["b3"]).argmax(1)
    out = []
    for c in (1, 2):
        tp = ((pr == c) & (y2 == c)).sum(); fn = ((pr != c) & (y2 == c)).sum(); fp = ((pr == c) & (y2 != c)).sum()
        out.append(f"{'NSVFQ'[c]} Se={tp/(tp+fn)*100:.1f} +P={tp/max(tp+fp,1)*100:.1f}")
    return " ".join(out)
for name, gs in [("rr+width+rel", ["rr", "width", "rel"]), ("rr+width+rel+diff", ["rr", "width", "rel", "diff"]), ("all", list(groups)), ("rr+rel+shape", ["rr", "rel", "shape"])]:
    cols = sum((groups[g] for g in gs), [])
    for l2 in (1e-3, 1e-2):
        print(name, l2, run(cols, l2=l2), flush=True)
