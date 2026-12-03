import sys
sys.path.insert(0, 'tools')
from eval_qrs import load_ref, WIN
rec = sys.argv[3]
ref, ex = load_ref(f"{sys.argv[1]}/{rec}.ref")
det = [int(l.split()[1]) for l in open(sys.argv[2]) if l.startswith(rec + ' ')]
ds = sorted(det)
import bisect
fn = [r for r in ref if not any(abs(d - r) <= WIN for d in ds[max(0, bisect.bisect_left(ds, r) - 2): bisect.bisect_left(ds, r) + 2])]
fp = [d for d in ds if not any(abs(d - r) <= WIN for r in ref)]
print('FN', fn[:30]); print('FP', fp[:30])
