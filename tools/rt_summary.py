#!/usr/bin/env python3
"""
Timing distributions from real-time trials (tools/rt_trial.py, tools/rt_one.sh).

  rt_summary.py RUNS_DIR [RUNS_DIR...] [--out summary.json]

Each RUNS_DIR holds one directory per trial (BUILD-CLASS-SEED/ with rt.json.gz and trial.json).
Every time below is from the target's own trace (QNX CLOCK_MONOTONIC, written by our
processes, target/common/sbtrace.h); nothing is timed from the host.

Metrics (all in microseconds, per event):
  ecgd_tick_late    ecgd's 500 ms acquisition timer: handler start - nominal expiry
  alarmd_tick_late  alarmd's 200 ms rule/watchdog timer: handler start - nominal expiry
  qrsd_wake_late    each detector's 200 ms cycle: wake-up - the absolute time it slept until
  *_jitter          the same lateness minus its smallest value in that run for that timer (per bed
                    for qrsd). QNX expires timers on its clock tick, so every timer has a fixed
                    offset of 0-1 ms that depends only on when it was armed; the jitter is what varies
  qrsd_cycle        wake-up to the update delivered to alarmd (read /dev/ecg, detect, classify
                    with beatnet, MsgSend to alarmd): the execution time of one cycle, waits included
  cycle_response    the cycle's release (the time qrsd slept until) to alarmd having run the rules on
                    that cycle's update: release-to-completion response time; its deadline is the
                    next release, 200 ms later
  sample_to_rules   newest sample in an update: when the front-end had it, to alarmd having run
                    every rule on it (the scheduling-dependent latency of the pipeline)
  beat_to_rules     each beat: when its R-peak sample existed, to alarmd running the beat rules on
                    it. Dominated by the detector's look-ahead (a beat is classified once the next
                    beat and 450 ms after its R peak are known) and the 200 ms cycle: algorithmic
                    delay that no priority changes. Reported so the size of each part is visible.
  beat_detect       each beat: when its R-peak sample existed, to qrsd emitting the beat
  detect_to_rules   each beat: qrsd emitting it to alarmd running the beat rules on it
Deadlines:
  qrsd cycle misses: cycles whose update reached alarmd after the next cycle was due (200 ms)
  ecgd tick misses:  ticks handled after the next tick was due (500 ms)
Windows:
  phase "fault"  from the runner's start mark to its end mark (control runs: the same 60 s)
  phase "pre"    the 10 s before the start mark (no fault yet, client connected)
  phase "hit"    only the time from each injection until the replacement gatewayd started
                 (freeze: gatewayd spinning until faultd's watchdog kills it; flood: gatewayd
                 leaking, crashing and being restarted by SLM)
"""
import argparse, collections, glob, gzip, json, math, os

FS = 360
POLICY = {1: "SCHED_FIFO", 2: "SCHED_RR", 3: "SCHED_OTHER", 4: "SCHED_SPORADIC"}
COMP = {1: "ecgd", 2: "qrsd", 3: "alarmd", 4: "beatnet", 5: "faultd", 6: "gatewayd"}
(PROC, ECG_TICK, QRS_WAKE, QRS_DONE, BEAT, AL_RECV, AL_DONE, AL_BEAT, T0, GW_START, GW_CMD, WD_KILL, AL_TICK, MARK) = range(1, 15)
METRICS = ["ecgd_tick_late", "ecgd_tick_jitter", "alarmd_tick_late", "alarmd_tick_jitter", "qrsd_wake_late", "qrsd_wake_jitter",
           "qrsd_cycle", "cycle_response", "sample_to_rules", "beat_detect", "detect_to_rules", "beat_to_rules"]


def t_avail(t0, i):
    """when sample i exists: ecgd's acquire() brings the ring up to floor(ms since t0) * 360 / 1000"""
    return t0 + math.ceil((i + 1) * 1000 / FS) * 1000000


def analyse(d):
    rt = json.load(gzip.open(os.path.join(d, "rt.json.gz"), "rt"))
    p = os.path.join(d, "trial.json")
    tr = json.load(open(p) if os.path.exists(p) else gzip.open(p + ".gz", "rt"))
    recs = sorted(rt["records"], key=lambda r: r[1])
    t0 = next(r[4] for r in recs if r[2] == T0)
    marks = [(r[1], r[4]) for r in recs if r[2] == MARK]
    f0 = next(t for t, v in marks if v == 1)
    f1 = next((t for t, v in marks if v == 2), recs[-1][1])
    injections = [t for t, v in marks if v == 3]
    gw_starts = [r[1] for r in recs if r[2] == GW_START]
    hits = []
    for ti in injections:
        nxt = [g for g in gw_starts if g > ti]
        hits.append((ti, nxt[0] if nxt else f1))
    procs = {}
    for r in recs:
        if r[2] == PROC:
            comp, bed = divmod(r[3], 10)
            name = COMP.get(comp, "?") + (str(bed) if bed else "")
            procs[name] = {"policy": POLICY.get(r[5] // 1000, str(r[5] // 1000)), "priority": r[5] % 1000}
    ev = collections.defaultdict(list)          # metric -> [(t, value_us)]
    misses = {"qrsd_cycle": 0, "ecgd_tick": 0}
    last_wake = {}
    beat_emit = {}
    lastrel = {}
    for r in recs:
        i, t, k, bed, a, b = r
        if k == ECG_TICK:
            ev["ecgd_tick_late"].append((t, (t - a) / 1000))
            misses["ecgd_tick"] += t - a > 500000000
        elif k == AL_TICK:
            ev["alarmd_tick_late"].append((t, (t - a) / 1000))
        elif k == QRS_WAKE:
            ev["qrsd_wake_late"].append((t, (t - a) / 1000))
            last_wake[bed] = (t, a)
        elif k == QRS_DONE and bed in last_wake:
            tw, due = last_wake[bed]
            ev["qrsd_cycle"].append((tw, (t - tw) / 1000))
            misses["qrsd_cycle"] += t > due + 200000000
        elif k == AL_DONE and a > 0:
            ev["sample_to_rules"].append((t, (t - t_avail(t0, a - 1)) / 1000))
            if bed in last_wake and lastrel.get(bed) != last_wake[bed][1]:
                lastrel[bed] = last_wake[bed][1]
                ev["cycle_response"].append((last_wake[bed][0], (t - last_wake[bed][1]) / 1000))
        elif k == BEAT:
            beat_emit[(bed, a)] = t
            ev["beat_detect"].append((t, (t - t_avail(t0, b)) / 1000))
        elif k == AL_BEAT:
            ev["beat_to_rules"].append((t, (t - t_avail(t0, b)) / 1000))
            if (bed, a) in beat_emit:
                ev["detect_to_rules"].append((t, (t - beat_emit[(bed, a)]) / 1000))
    # jitter: lateness minus the smallest lateness of the same timer in this run
    for name, kind in (("ecgd_tick", ECG_TICK), ("alarmd_tick", AL_TICK), ("qrsd_wake", QRS_WAKE)):
        streams = collections.defaultdict(list)
        for r in recs:
            if r[2] == kind:
                streams[r[3]].append((r[1], (r[1] - r[4]) / 1000))
        for xs in streams.values():
            win = [v for t, v in xs if f0 - 10e9 <= t <= f1]   # the timer's offset from the measured part of the run, not from boot
            if not win:
                continue
            lo = min(win)
            ev[name + "_jitter"] += [(t, v - lo) for t, v in xs]
    out = {"run": os.path.basename(d), "build": tr["build"], "cls": tr["cls"], "seed": tr["seed"], "injections": len(injections),
           "fault_s": round((f1 - f0) / 1e9, 1), "hit_s": round(sum(b - a for a, b in hits) / 1e9, 1), "procs": procs,
           "watchdog_kills": sum(1 for r in recs if r[2] == WD_KILL and f0 <= r[1] <= f1),
           "gatewayd_starts_in_fault": sum(1 for g in gw_starts if f0 <= g <= f1),
           "deadline_misses": misses, "records": len(recs), "ring_overrun": rt["end"]["next"] > rt["end"]["size"]}
    sel = {}
    for m in METRICS:
        sel[m] = {"fault": [v for t, v in ev[m] if f0 <= t <= f1],
                  "hit": [v for t, v in ev[m] if any(a <= t <= b for a, b in hits)],
                  "pre": [v for t, v in ev[m] if f0 - 10e9 <= t < f0]}
    return out, sel


def dist(v):
    if not v:
        return {"n": 0}
    v = sorted(v)
    q = lambda p: v[min(len(v) - 1, int(math.ceil(p * len(v))) - 1)]
    return {"n": len(v), "p50": round(q(0.5), 1), "p90": round(q(0.9), 1), "p99": round(q(0.99), 1), "p999": round(q(0.999), 1),
            "max": round(v[-1], 1), "mean": round(sum(v) / len(v), 1)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("runs", nargs="+")
    ap.add_argument("--out")
    a = ap.parse_args()
    runs, pooled = [], collections.defaultdict(lambda: collections.defaultdict(list))
    for d in sorted(x for r in a.runs for x in glob.glob(os.path.join(r, "*"))):
        if not os.path.exists(os.path.join(d, "rt.json.gz")):
            continue
        o, sel = analyse(d)
        o["metrics"] = {m: {ph: dist(sel[m][ph]) for ph in ("fault", "hit")} for m in METRICS}
        runs.append(o)
        for m in METRICS:
            for ph in ("fault", "hit", "pre"):
                pooled[(o["build"], o["cls"], ph)][m] += sel[m][ph]
    runs.sort(key=lambda r: (r["build"], r["cls"], r["seed"]))
    table = {}
    for (build, cls, ph), ms in sorted(pooled.items()):
        rs = [r for r in runs if r["build"] == build and r["cls"] == cls]
        if ph == "hit" and cls.startswith("control"):
            continue
        key = f"{build}/{cls}/{ph}"
        table[key] = {"build": build, "cls": cls, "phase": ph, "runs": len(rs),
                      "metrics": {m: dist(ms[m]) for m in METRICS}}
        if ph == "fault":
            table[key]["run_max"] = {m: [r["metrics"][m]["fault"].get("max") for r in rs] for m in METRICS}
            table[key]["run_p99"] = {m: [r["metrics"][m]["fault"].get("p99") for r in rs] for m in METRICS}
            table[key]["median_run_p99"] = {m: sorted(x for x in table[key]["run_p99"][m] if x is not None)[len(rs) // 2] for m in METRICS}
            table[key]["deadline_misses"] = {k: sum(r["deadline_misses"][k] for r in rs) for k in ("qrsd_cycle", "ecgd_tick")}
            table[key]["injections"] = sum(r["injections"] for r in rs)
            table[key]["hit_s"] = round(sum(r["hit_s"] for r in rs), 1)
            table[key]["fault_s"] = round(sum(r["fault_s"] for r in rs), 1)
            table[key]["watchdog_kills"] = sum(r["watchdog_kills"] for r in rs)
    builds = {}
    for r in runs:
        builds.setdefault(r["build"], r["procs"])
    res = {"units": "microseconds", "priorities": builds, "table": table, "runs": runs}
    fz = {b: table.get(f"{b}/freeze/fault") for b in ("prio", "flat")}
    if all(fz.values()):
        c = {b: fz[b]["metrics"]["qrsd_cycle"] for b in fz}
        r = {b: fz[b]["metrics"]["cycle_response"] for b in fz}
        ms = lambda us: f"{us / 1000:.1f} ms" if us >= 1000 else f"{us:.0f} µs"
        res["headline"] = (f"While gatewayd spins in the freeze fault, a detector cycle takes {ms(c['prio']['p50'])} (p50) / {ms(c['prio']['p99'])} (p99) "
                           f"with Steadybeat's priorities and {ms(c['flat']['p50'])} / {ms(c['flat']['p99'])} when every process runs at gatewayd's "
                           f"priority; release-to-alarm-rules p99 {ms(r['prio']['p99'])} vs {ms(r['flat']['p99'])} "
                           f"({c['prio']['n']} and {c['flat']['n']} cycles, {fz['prio']['runs']} runs per build, "
                           f"{fz['prio']['deadline_misses']['qrsd_cycle'] + fz['flat']['deadline_misses']['qrsd_cycle']} missed 200 ms deadlines in either).")
    res["method_html"] = ("Two measurement builds of the same source, identical except for one flag: <b>prio</b> (the priorities Steadybeat sets) and "
                          "<b>flat</b> (FLAT_PRIO=1: no process raises its priority, so all run at SCHED_RR 10, gatewayd's). Each trial boots a fresh "
                          "image in QEMU/KVM (1 vCPU), 15 s of monitoring with a client connected, then 60 s in which the fault is injected again "
                          "and again, then 8 s. Our own processes timestamp every timer expiry, detector cycle, beat and alarm-rule run with "
                          "CLOCK_MONOTONIC into a shared-memory ring; nothing is timed from the host. Same seeds and ECG records on both builds, "
                          "run side by side; no-fault controls for both.")
    if a.out:
        json.dump(res, open(a.out, "w"), indent=1)
    print(f"{'build/class/phase':28} {'metric':18} {'n':>6} {'p50':>9} {'p99':>9} {'max':>9}")
    for key, row in table.items():
        for m in METRICS:
            x = row["metrics"][m]
            if x["n"]:
                print(f"{key:28} {m:18} {x['n']:6} {x['p50']:9.1f} {x['p99']:9.1f} {x['max']:9.1f}")


if __name__ == "__main__":
    main()
