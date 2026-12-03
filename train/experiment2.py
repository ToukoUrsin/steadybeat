import sys, os
import numpy as np
sys.path.insert(0, os.path.dirname(__file__))
import train_beatnet as T
from sklearn.discriminant_analysis import LinearDiscriminantAnalysis as LDA
from sklearn.linear_model import LogisticRegression
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.preprocessing import StandardScaler
DS2 = [100, 103, 105, 111, 113, 117, 121, 123, 200, 202, 210, 212, 213, 214, 219, 221, 222, 228, 231, 232, 233, 234]
fd = sys.argv[1]
def loadr(recs):
    X, y, r = [], [], []
    for rec in recs:
        a, b = T.load(fd, [rec]); X.append(a); y.append(b); r += [rec] * len(b)
    return np.vstack(X), np.concatenate(y), np.array(r)
X1, y1, r1 = loadr(T.DS1); X2, y2, r2 = loadr(DS2)
NM = 42
G = {"rr": list(range(0, 5)), "width": [5, 6], "rel": list(range(7, 12)), "shape": list(range(12, 12 + NM)), "diff": list(range(12 + NM, 12 + 2 * NM))}
def rep(pr, tag):
    out = []
    for c in (1, 2):
        tp = ((pr == c) & (y2 == c)).sum(); fn = ((pr != c) & (y2 == c)).sum(); fp = ((pr == c) & (y2 != c)).sum()
        out.append(f"{'NSVFQ'[c]} Se={tp/(tp+fn)*100:.1f} +P={tp/max(tp+fp,1)*100:.1f}")
    print(tag, " ".join(out), flush=True)
    return pr
for gs in (["rr", "width", "rel", "diff"], ["rr", "width", "rel", "shape"], list(G)):
    cols = sum((G[g] for g in gs), [])
    a, b = X1[:, cols], X2[:, cols]
    sc = StandardScaler().fit(a); a, b = sc.transform(a), sc.transform(b)
    rep(LDA().fit(a, y1).predict(b), f"LDA {gs}")
    T.H1, T.H2 = 32, 16
    P = T.train(a, y1, 1, 15, 2e-3, 256, 1e-3)
    z1 = np.maximum(b @ P["W1"].T + P["b1"], 0); z2 = np.maximum(z1 @ P["W2"].T + P["b2"], 0)
    rep((z2 @ P["W3"].T + P["b3"]).argmax(1), f"MLP {gs}")
    pr = rep(HistGradientBoostingClassifier(max_iter=200, class_weight="balanced").fit(a, y1).predict(b), f"HGB-bal {gs}")
# where do V false positives come from (last model)
fp = (pr == 2) & (y2 != 2)
import collections
print("V FP by record", collections.Counter(r2[fp]).most_common(8))
fn = (pr != 2) & (y2 == 2)
print("V FN by record", collections.Counter(r2[fn]).most_common(8))
