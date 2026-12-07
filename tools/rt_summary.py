#!/usr/bin/env python3
"""
Timing distributions from real-time trials (tools/rt_trial.py, tools/rt_one.sh).

  rt_summary.py RUNS_DIR [RUNS_DIR...] [--out summary.json]

Each RUNS_DIR holds one directory per trial (BUILD-CLASS-SEED/ with rt.json.gz and trial.json).
Every time below is from the target's own trace (QNX CLOCK_MONOTONIC, written by our
processes, target/common/sbtrace.h); nothing is timed from the host.

Metrics (all in microseconds, per event):
  ecgd_tick_late    ecgd's 500 ms acquisition timer: handler start - nominal expiry (of the expiry it
                    served: tick_due)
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
Deadlines (deadline_misses: the whole run; deadline_misses_fault: the fault phase only):
  qrsd cycle misses: cycles whose update reached alarmd after the next cycle was due (200 ms)
  ecgd tick misses:  ticks handled after the next tick was due (500 ms)
Missed beats (missed_beats, when the runs include no-fault controls): R peaks that every control run
  emitted and this run did not (within 2 samples), over the signal every run covers. Every boot
  replays the same records from their start, so the beats are the same unless a detector loses some.
Windows:
  phase "fault"  from the runner's start mark to its end mark (control runs: the same 60 s)
  phase "pre"    the 10 s before the start mark (no fault yet, client connected)
  phase "hit"    only the time from each injection until the replacement gatewayd started
                 (freeze: gatewayd spinning until faultd's watchdog kills it; flood: gatewayd
                 leaking, crashing and being restarted by SLM; storm: gatewayd's find threads
                 spinning until faultd's watchdog kills it)
Class "storm" is reported as "stormN", N the find requests per injection (rt_trial.py --threads);
"workers" is how many threads gatewayd was waiting for at each injection (its own trace).
From the snapshots the runner received (alarmd's counters, not timing): "alarms_on" counts each
alarm raised in the fault phase by type (DETECTOR DOWN: a detector silent for 1.5 s), and
"snap_delta" the change of alarmd's per-bed counters over the fault phase, summed over beds
(beat id gaps and duplicates, unclassified beats, ms without a detector, detector starts).
"""
import argparse, collections, glob, gzip, json, math, os, re

FS = 360
POLICY = {1: "SCHED_FIFO", 2: "SCHED_RR", 3: "SCHED_OTHER", 4: "SCHED_SPORADIC"}
COMP = {1: "ecgd", 2: "qrsd", 3: "alarmd", 4: "beatnet", 5: "faultd", 6: "gatewayd"}
(PROC, ECG_TICK, QRS_WAKE, QRS_DONE, BEAT, AL_RECV, AL_DONE, AL_BEAT, T0, GW_START, GW_CMD, WD_KILL, AL_TICK, MARK, GW_WORKER) = range(1, 16)
SNAP_DELTA = ("beats_total", "gaps", "dups", "unclassified", "blind_ms", "qrsd_starts")
METRICS = ["ecgd_tick_late", "ecgd_tick_jitter", "alarmd_tick_late", "alarmd_tick_jitter", "qrsd_wake_late", "qrsd_wake_jitter",
           "qrsd_cycle", "cycle_response", "sample_to_rules", "beat_detect", "detect_to_rules", "beat_to_rules"]


def t_avail(t0, i):
    """when sample i exists: ecgd's acquire() brings the ring up to floor(ms since t0) * 360 / 1000"""
    return t0 + math.ceil((i + 1) * 1000 / FS) * 1000000


def tick_due(recs, kind, tick_ns):
    """ring index -> the expiry each run of a periodic timer handler (ecgd, alarmd) served. The process
    stamps a tick with its nearest expiry (a), which is wrong once a tick is more than half a period
    late. The timer's pulses are handled in order, one per expiry (in the thread storm runs the flat
    build handled as many ecgd ticks as expiries passed), so each run serves the expiry after the one
    the run before it served. A new arming (the process restarted) starts again from its stamp."""
    due, prev_e, prev_set = {}, None, None
    for r in recs:
        if r[2] != kind:
            continue
        t, a, b = r[1], r[4], r[5]
        st = a - b * tick_ns
        if prev_set is None or abs(st - prev_set) > 2000000:
            prev_e, prev_set = None, st
        e = b if prev_e is None else prev_e + 1
        if st + e * tick_ns > t + 2000000:   # not yet due: cannot be what this run served
            e = b
        due[r[0]] = st + e * tick_ns
        prev_e = e
    return due


GW_SCHED = re.compile(r"gatewayd: SCHED_SPORADIC priority (\d+) \(low (\d+)\): ([^;]+); budget (\d+) ms per (\d+) ms, find workers (\d+) ms per (\d+) ms")


def gw_sched(d):
    """gatewayd's scheduling as it reported it on the console at start (serial.log), None in logs from
    before it said so"""
    for p in (os.path.join(d, "serial.log"), os.path.join(d, "serial.log.gz")):
        if os.path.exists(p):
            log = (gzip.open(p, "rt", errors="replace") if p.endswith(".gz") else open(p, errors="replace")).read()
            m = GW_SCHED.search(log)
            if m:
                pr, lo, st, b, per, wb, wper = m.groups()
                return {"policy": "SCHED_SPORADIC" if st.strip() == "set" else "not sporadic: " + st.strip(), "priority": int(pr), "low_priority": int(lo),
                        "budget_ms": int(b), "period_ms": int(per), "worker_budget_ms": int(wb), "worker_period_ms": int(wper)}
            if "gatewayd: NO_SPORADIC build" in log:
                return {"policy": "NO_SPORADIC"}
            return None
    return None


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
    misses_fault = {"qrsd_cycle": 0, "ecgd_tick": 0}   # the same, fault phase only (qrsd: cycles that woke in it)
    rpeaks = collections.defaultdict(set)             # bed -> R-peak sample indices of every beat emitted
    last_wake = {}
    beat_emit = {}
    lastrel = {}
    tdue = {**tick_due(recs, ECG_TICK, 500000000), **tick_due(recs, AL_TICK, 200000000)}
    for r in recs:
        i, t, k, bed, a, b = r
        if k == ECG_TICK:
            ev["ecgd_tick_late"].append((t, (t - tdue[i]) / 1000))
            misses["ecgd_tick"] += t - tdue[i] > 500000000
            misses_fault["ecgd_tick"] += t - tdue[i] > 500000000 and f0 <= t <= f1
        elif k == AL_TICK:
            ev["alarmd_tick_late"].append((t, (t - tdue[i]) / 1000))
        elif k == QRS_WAKE:
            ev["qrsd_wake_late"].append((t, (t - a) / 1000))
            last_wake[bed] = (t, a)
        elif k == QRS_DONE and bed in last_wake:
            tw, due = last_wake[bed]
            ev["qrsd_cycle"].append((tw, (t - tw) / 1000))
            misses["qrsd_cycle"] += t > due + 200000000
            misses_fault["qrsd_cycle"] += t > due + 200000000 and f0 <= tw <= f1
        elif k == AL_DONE and a > 0:
            ev["sample_to_rules"].append((t, (t - t_avail(t0, a - 1)) / 1000))
            if bed in last_wake and lastrel.get(bed) != last_wake[bed][1]:
                lastrel[bed] = last_wake[bed][1]
                ev["cycle_response"].append((last_wake[bed][0], (t - last_wake[bed][1]) / 1000))
        elif k == BEAT:
            beat_emit[(bed, a)] = t
            rpeaks[bed].add(b)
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
                streams[r[3]].append((r[1], (r[1] - tdue.get(r[0], r[4])) / 1000))
        for xs in streams.values():
            win = [v for t, v in xs if f0 - 10e9 <= t <= f1]   # the timer's offset from the measured part of the run, not from boot
            if not win:
                continue
            lo = min(win)
            ev[name + "_jitter"] += [(t, v - lo) for t, v in xs]
    cls = tr["cls"] + (str(tr.get("threads", 64)) if tr["cls"] == "storm" else "")
    workers = []                                  # per injection: the most find worker threads running at once
    for ti, te in hits:
        workers.append(max([r[4] for r in recs if r[2] == GW_WORKER and ti <= r[1] <= te], default=0))
    hm = {m: t for t, m in tr["log"] if m in ("mark 1", "mark 2")}
    in_fault = [a for a in tr.get("alarms", []) if a[4] and hm.get("mark 1", 1e9) <= a[2] <= hm.get("mark 2", -1)]
    alarms_on = collections.Counter(a[3] for a in in_fault)
    # arrhythmia alarms raised in the fault phase: trigger sample to alarm raised, as alarmd measures it
    alarm_latency = sorted(a[5] for a in in_fault if len(a) > 5 and a[5] >= 0)
    c0, c1 = (tr.get("counters") or {}).get("start"), (tr.get("counters") or {}).get("end")
    snap_delta = {k: sum((c1[b].get(k) or 0) - (c0[b].get(k) or 0) for b in c1 if b in c0) for k in SNAP_DELTA} if c0 and c1 else None
    # find workers' scheduling as gatewayd read it back (policy*1000 + priority; 0 in traces from before it was recorded)
    worker_sched = collections.Counter(f"{POLICY.get(r[5] // 1000, str(r[5] // 1000))} {r[5] % 1000}" for r in recs if r[2] == GW_WORKER and r[5])
    out = {"run": os.path.basename(d), "build": tr["build"], "cls": cls, "seed": tr["seed"], "injections": len(injections),
           "workers": workers, "worker_sched": dict(worker_sched), "alarms_on": dict(alarms_on), "alarm_latency_ms": alarm_latency, "snap_delta": snap_delta,
           "fault_s": round((f1 - f0) / 1e9, 1), "hit_s": round(sum(b - a for a, b in hits) / 1e9, 1), "procs": procs,
           "watchdog_kills": sum(1 for r in recs if r[2] == WD_KILL and f0 <= r[1] <= f1),
           "watchdog_kills_by": dict(collections.Counter(("alarmd", "ecgd", "gatewayd")[r[3]] for r in recs
                                                         if r[2] == WD_KILL and f0 <= r[1] <= f1 and 0 <= r[3] <= 2)),
           "gatewayd_starts_in_fault": sum(1 for g in gw_starts if f0 <= g <= f1),
           "deadline_misses": misses, "deadline_misses_fault": misses_fault, "records": len(recs), "ring_overrun": rt["end"]["next"] > rt["end"]["size"]}
    sel = {}
    for m in METRICS:
        sel[m] = {"fault": [v for t, v in ev[m] if f0 <= t <= f1],
                  "hit": [v for t, v in ev[m] if any(a <= t <= b for a, b in hits)],
                  "pre": [v for t, v in ev[m] if f0 - 10e9 <= t < f0]}
    sel["_rpeaks"] = rpeaks
    sel["_gw"] = gw_sched(d)
    return out, sel


def missed_beats(rp, refs):
    """beats of the no-fault controls (R peaks every control run emitted) that this run did not emit
    (within 2 samples), over the part of the signal every run covers, without its first 10 s and last 5 s"""
    res = {"ref": 0, "missing": 0, "extra": 0}
    for bed in rp:
        if not all(r.get(bed) for r in refs):
            continue
        lo = max([min(rp[bed])] + [min(r[bed]) for r in refs]) + 10 * FS
        hi = min([max(rp[bed])] + [max(r[bed]) for r in refs]) - 5 * FS
        ref = set.intersection(*[{x for x in r[bed] if lo <= x <= hi} for r in refs])
        mine = {x for x in rp[bed] if lo <= x <= hi}
        near = lambda x, s: any(x + k in s for k in range(-2, 3))
        res["ref"] += len(ref)
        res["missing"] += sum(1 for x in ref if not near(x, mine))
        res["extra"] += sum(1 for x in mine if not near(x, ref))
    return res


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
    rpeaks, gws = {}, collections.defaultdict(collections.Counter)
    for d in sorted(x for r in a.runs for x in glob.glob(os.path.join(r, "*"))):
        if not os.path.exists(os.path.join(d, "rt.json.gz")):
            continue
        o, sel = analyse(d)
        rpeaks[o["run"]] = sel.pop("_rpeaks")
        g = sel.pop("_gw")
        if g:
            gws[o["build"]][json.dumps(g, sort_keys=True)] += 1
        o["metrics"] = {m: {ph: dist(sel[m][ph]) for ph in ("fault", "hit")} for m in METRICS}
        runs.append(o)
        for m in METRICS:
            for ph in ("fault", "hit", "pre"):
                pooled[(o["build"], o["cls"], ph)][m] += sel[m][ph]
    runs.sort(key=lambda r: (r["build"], r["cls"], r["seed"]))
    refs = [rpeaks[r["run"]] for r in runs if r["cls"] == "control"]
    for r in runs:
        if refs and r["cls"] != "control":
            r["missed_beats"] = missed_beats(rpeaks[r["run"]], refs)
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
            med = lambda xs: (xs[len(rs) // 2] if len(xs) > len(rs) // 2 else xs[len(xs) // 2]) if xs else None   # runs without the metric: the median of those with it
            table[key]["median_run_p99"] = {m: med(sorted(x for x in table[key]["run_p99"][m] if x is not None)) for m in METRICS}
            table[key]["deadline_misses"] = {k: sum(r["deadline_misses"][k] for r in rs) for k in ("qrsd_cycle", "ecgd_tick")}
            table[key]["deadline_misses_fault"] = {k: sum(r["deadline_misses_fault"][k] for r in rs) for k in ("qrsd_cycle", "ecgd_tick")}
            if all("missed_beats" in r for r in rs):
                table[key]["missed_beats"] = {k: sum(r["missed_beats"][k] for r in rs) for k in ("ref", "missing", "extra")}
            table[key]["injections"] = sum(r["injections"] for r in rs)
            table[key]["hit_s"] = round(sum(r["hit_s"] for r in rs), 1)
            table[key]["fault_s"] = round(sum(r["fault_s"] for r in rs), 1)
            table[key]["watchdog_kills"] = sum(r["watchdog_kills"] for r in rs)
            table[key]["watchdog_kills_by"] = dict(sum((collections.Counter(r["watchdog_kills_by"]) for r in rs), collections.Counter()))
            table[key]["workers"] = collections.Counter(w for r in rs for w in r["workers"]) if cls.startswith("storm") else None
            table[key]["worker_sched"] = dict(sum((collections.Counter(r["worker_sched"]) for r in rs), collections.Counter()))
            table[key]["alarms_on"] = dict(sum((collections.Counter(r["alarms_on"]) for r in rs), collections.Counter()))
            table[key]["alarm_latency_ms"] = sorted(x for r in rs for x in r["alarm_latency_ms"])
            if all(r["snap_delta"] for r in rs):
                table[key]["snap_delta"] = {k: sum(r["snap_delta"][k] for r in rs) for k in SNAP_DELTA}
    builds = {}
    for r in runs:
        builds.setdefault(r["build"], r["procs"])
    res = {"units": "microseconds", "priorities": builds, "table": table, "runs": runs}
    if gws:   # only runs whose gatewayd said how it is scheduled (the builds with SCHED_SPORADIC or NO_SPORADIC)
        res["gatewayd_sched"] = {b: {**json.loads(c.most_common(1)[0][0]), "runs": sum(c.values())} for b, c in sorted(gws.items())}
    fz = {b: table.get(f"{b}/freeze/fault") for b in ("prio", "flat")}
    if all(fz.values()):
        c = {b: fz[b]["metrics"]["qrsd_cycle"] for b in fz}
        r = {b: fz[b]["metrics"]["cycle_response"] for b in fz}
        ms = lambda us: f"{us / 1000:.1f} ms" if us >= 1000 else f"{us:.0f} µs"
        res["headline"] = (f"While gatewayd spins in the freeze fault, a detector cycle takes {ms(c['prio']['p50'])} (p50) / {ms(c['prio']['p99'])} (p99) "
                           f"with Steadybeat's priorities and {ms(c['flat']['p50'])} / {ms(c['flat']['p99'])} when every process runs at gatewayd's "
                           f"priority (but for faultd's watchdog tick and heartbeat pulses); release-to-alarm-rules p99 {ms(r['prio']['p99'])} vs {ms(r['flat']['p99'])} "
                           f"({c['prio']['n']} and {c['flat']['n']} cycles, {fz['prio']['runs']} runs per build, "
                           f"{fz['prio']['deadline_misses']['qrsd_cycle'] + fz['flat']['deadline_misses']['qrsd_cycle']} missed 200 ms deadlines in either).")
    for st in sorted({k.split("/")[1] for k in table if k.split("/")[1].startswith("storm")}):
        sr = {b: table.get(f"{b}/{st}/fault") for b in ("prio", "flat")}
        if not all(sr.values()):
            continue
        r = {b: sr[b]["metrics"]["cycle_response"] for b in sr}
        s = {b: sr[b]["metrics"]["sample_to_rules"] for b in sr}
        miss = {b: sr[b]["deadline_misses_fault"]["qrsd_cycle"] for b in sr}
        n = {b: sr[b]["metrics"]["qrsd_cycle"]["n"] for b in sr}
        ms = lambda us: f"{us / 1000:.1f} ms" if us >= 1000 else f"{us:.0f} µs"
        res["headline_" + st] = (f"While {st[5:]} threads of gatewayd spin at once (thread storm), detector updates reach the alarm rules "
                                 f"{ms(r['prio']['p99'])} (p99) after release with Steadybeat's priorities and {ms(r['flat']['p99'])} when every "
                                 f"process runs at gatewayd's priority (but for faultd's watchdog tick and heartbeat pulses); {miss['prio']} of {n['prio']} vs {miss['flat']} of {n['flat']} updates "
                                 f"missed the 200 ms deadline; newest sample to alarm rules p99 {ms(s['prio']['p99'])} vs {ms(s['flat']['p99'])} "
                                 f"({sr['prio']['runs']} runs per build).")
    res["method_html"] = ("Two measurement builds of the same source, identical except for one flag: <b>prio</b> (the priorities Steadybeat sets) and "
                          "<b>flat</b> (FLAT_PRIO=1: no process raises its priority, so all run at SCHED_RR 10, gatewayd's; in every build faultd handles its watchdog timer pulse at priority 15 and the once-a-second heartbeat pulses at 16). Each trial boots a fresh "
                          "image in QEMU/KVM (1 vCPU), 15 s of monitoring with a client connected, then 60 s in which the fault is injected again "
                          "and again, then 8 s. Our own processes timestamp every timer expiry, detector cycle, beat and alarm-rule run with "
                          "CLOCK_MONOTONIC into a shared-memory ring; nothing is timed from the host. Same seeds and ECG records on both builds, "
                          "run side by side; no-fault controls for both.")
    extra = [b for b in ("prio-nosp", "flat-sp") if b in builds]
    if extra:   # the builds that separate gatewayd's CPU budget (SCHED_SPORADIC) from the priorities
        desc = {"prio-nosp": "<b>prio-nosp</b> (NO_SPORADIC=1: the priorities without the budget)",
                "flat-sp": "<b>flat-sp</b> (FLAT_PRIO=1: the budget without the priorities)"}
        res["method_html"] += (" Since gatewayd got a CPU budget (SCHED_SPORADIC on every gatewayd thread), prio has it and flat (FLAT_PRIO=1 NO_SPORADIC=1, the earlier flat build) does not, and "
                               + ("two more builds separate" if len(extra) == 2 else "one more build separates") + " the budget from the priorities: "
                               + " and ".join(desc[b] for b in extra) + ".")
    if a.out:
        json.dump(res, open(a.out, "w"), indent=1)
    print(f"{'build/class/phase':28} {'metric':18} {'n':>6} {'p50':>9} {'p99':>9} {'max':>9}")
    for key, row in table.items():
        if row["phase"] == "fault":
            print(f"{key:28} misses {row['deadline_misses']} in fault {row['deadline_misses_fault']} missed_beats {row.get('missed_beats')} injections {row['injections']} hit_s {row['hit_s']} "
                  f"wd_kills {row['watchdog_kills_by']} workers {dict(row['workers'] or {})} worker_sched {row['worker_sched']} alarms_on {row['alarms_on']} "
                  f"alarm_latency_ms {row['alarm_latency_ms']} "
                  f"snap_delta {row.get('snap_delta')}")
        for m in METRICS:
            x = row["metrics"][m]
            if x["n"]:
                print(f"{key:28} {m:18} {x['n']:6} {x['p50']:9.1f} {x['p99']:9.1f} {x['max']:9.1f}")


if __name__ == "__main__":
    main()
