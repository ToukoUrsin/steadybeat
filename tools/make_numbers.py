#!/usr/bin/env python3
"""Build web/numbers.json: the only source of every number shown on the page, README and video.
   make_numbers.py EVAL_DIR OUT.json [--counterfactual COMPARE.json] [--recalls SUMMARY.json RECALLS.json] [--realtime RT_SUMMARY.json] [--hang NEW.json OLD.json] CAMPAIGN.json [...]
   --realtime: tools/rt_summary.py output (evidence/realtime/summary.json); adds a "realtime" block. Thread-count sweeps
   are read from evidence/realtime/sweep/threads-N/summary.json (prio vs flat) and sweep-budget/threads-N/summary.json
   (flat-sp vs flat) next to it, when present
   --hang: tools/rt_hangcheck.py output for the current normal image and for the previous one; adds a "hang" block
   --recalls: tools/recall_summary.py output and data/recalls.json (tools/fda_recalls.py); also writes
   web/recalls.json next to OUT.json, the FDA records the page quotes"""
import json, os, sys, datetime, glob, re
ev, out, camps = sys.argv[1], sys.argv[2], sys.argv[3:]
cfp = rsp = rdp = rtp = hnp = hop = None
while camps[:1] in (["--counterfactual"], ["--recalls"], ["--realtime"], ["--hang"]):
    if camps[0] == "--counterfactual":
        cfp, camps = camps[1], camps[2:]
    elif camps[0] == "--realtime":
        rtp, camps = camps[1], camps[2:]
    elif camps[0] == "--hang":
        hnp, hop, camps = camps[1], camps[2], camps[3:]
    else:
        rsp, rdp, camps = camps[1], camps[2], camps[3:]
qa = json.load(open(f"{ev}/qrs-all.json"))["total"]
q2 = json.load(open(f"{ev}/qrs-ds2.json"))["total"]
cl = json.load(open(f"{ev}/class-ds2.json"))["classes"]
cf = json.load(open(f"{ev}/class-ds2.json"))["confusion"]
f_tp = cf["F"]["F"]; f_fn = sum(cf["F"].values()) - f_tp; f_fp = sum(cf[t]["F"] for t in cf) - f_tp
fclass = {"se": f_tp / (f_tp + f_fn), "ppv": f_tp / (f_tp + f_fp)}
ds2_records = len(json.load(open(f"{ev}/qrs-ds2.json"))["records"])

c = dict(runs=0, minutes=0.0, faults=0, paired=0, gateway_restarts=0, beats=0, identical=0, missing=0, different=0, alarms=0, max_latency_ms=0, lost_samples=0, kinds={})
for p in camps:
    j = json.load(open(p))
    s = j["summary"]
    c["runs"] += 1; c["minutes"] += j["minutes"]; c["faults"] += j["faults"]; c["paired"] += j.get("paired_faults", 0)
    for k in ("beats", "identical", "missing", "different"): c[k] += s[k]
    c["max_latency_ms"] = max(c["max_latency_ms"], s["max_alarm_latency_ms"])
    for b in j["beds"].values():
        c["alarms"] += len(b["alarm_latencies_ms"])
        c["lost_samples"] += b.get("lost_samples", 0)
    for k, v in j["faults_by_kind"].items(): c["kinds"][k] = c["kinds"].get(k, 0) + v
    # gatewayd is never a fault target here; every extra start of it is faultd's watchdog replacing a starved or stuck one
    sl = os.path.join(os.path.dirname(p), "serial.log")
    if os.path.exists(sl):
        c["gateway_restarts"] += max(0, open(sl, errors="replace").read().count("gatewayd: listening on") - 1)
probe = json.load(open(camps[-1])).get("probe") if camps else None

pct = lambda x: f"{100 * x:.2f}%"
pct1 = lambda x: f"{100 * x:.1f}%"
beats = qa["tp"] + qa["fn"]
n = {
    "generated": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d"),
    "detector": {"records": qa["records"], "beats": beats, "se": qa["se"], "ppv": qa["ppv"], "der": qa["der"],
                 "ds2": {"records": ds2_records, "se": q2["se"], "ppv": q2["ppv"]},
                 "where": "qrsd's detector, run on QNX SDP 8.0 (x86_64, QEMU), match window 150 ms"},
    "classifier": {"split": "DS2", "records": ds2_records,
                   "V": {k: cl["V"][k] for k in ("se", "ppv")}, "N": {k: cl["N"][k] for k in ("se", "ppv")},
                   "S": {k: cl["S"][k] for k in ("se", "ppv")}, "F": fclass},
    "campaign": c,
    "probe": probe,
}
n["evidence"] = [
    {"value": pct(qa["se"]),
     "html": f"of the <strong>{beats:,}</strong> annotated beats in all {qa['records']} MIT&#8209;BIH records were found by the detector running on QNX. {pct(qa['ppv'])} of its detections were real beats."},
    {"value": pct1(cl["V"]["se"]),
     "html": f"of ventricular beats were labelled V by beatnet on the {ds2_records} DS2 records it was not trained on (its features were revised once after seeing DS2 errors); {pct1(cl['V']['ppv'])} of its V labels were right. It is weak on supraventricular beats, which drive no alarm here."},
]
if c["runs"]:
    n["evidence"] += [
        {"value": f"{c['beats'] - c['identical']}",
         "html": f"beats lost or changed out of <strong>{c['beats']:,}</strong> while <strong>{c['faults']:,}</strong> random crashes, kills and hangs hit the pipeline in {c['runs']} run{'s' if c['runs'] != 1 else ''} of {c['minutes'] / c['runs']:.0f} minutes{f', {c["paired"]} of them landing 0.3 s after another fault' if c['paired'] else ''}. {'Every beat matched an uninterrupted run.' if c['identical'] == c['beats'] else f"{c['identical']:,} of {c['beats']:,} matched an uninterrupted run; {c['missing']} missed, {c['different']} labelled differently."} ECG samples lost: {c['lost_samples']}."},
        {"value": f"{c['max_latency_ms']:,} ms",
         "html": f"slowest of {c['alarms']} alarms during those faults, from the beat that triggered it to the alarm being raised. While the alarm engine itself is hung, alarms wait until faultd's watchdog has replaced it. The alarm engine flags anything over 10 s as late."},
    ]
if cfp:
    cfj = json.load(open(cfp))
    res = next(v["total"] for k, v in cfj.items() if not k.rstrip("/").endswith("no-resume"))
    nor = next(v["total"] for k, v in cfj.items() if k.rstrip("/").endswith("no-resume"))
    rk = next(k for k in cfj if not k.rstrip("/").endswith("no-resume"))
    cj = json.load(open(os.path.join(rk, "campaign.json")))
    cf_faults, cf_min = cj["faults"], round(cj["minutes"])
    n["counterfactual"] = {"resume": res, "no_resume": nor, "faults": cf_faults, "minutes": cf_min}
    n["evidence"].append(
        {"value": f"{nor['missed']}",
         "html": f"beats missed, and {nor['found'] - nor['same_label']} labelled differently, out of {nor['ref_beats']:,}, when a {cf_min}-minute run of {cf_faults} faults hit a build whose detectors restart fresh instead of resuming from their checkpoint. The same {cf_faults} faults with resume: {res['missed']} missed, {res['found'] - res['same_label']} different."})
if rsp:
    rs, rd = json.load(open(rsp)), json.load(open(rdp))
    KEEP = ("blind_bed_s", "beds_blind", "missed", "extra", "label_changed", "station_restarts", "qrsd_restarts", "display_gap_s",
            "max_gap_ms", "breaker_trips", "late_alarms", "beds_no_data", "ann_beats", "ann_missed")
    cls_out = {}
    for cls, row in rs["classes"].items():
        o = {}
        for build in ("micro", "mono", "plain"):   # plain: the extra baseline, one process without checkpoint resume
            if build in row:
                b = row[build]
                o[build] = {"n": b["n"], **{k: b[k]["mean"] for k in KEEP}, "blind_ci95": b["blind_bed_s"]["ci95"],
                            "blind_max": b["blind_bed_s"]["max"], "missed_max": b["missed"]["max"],
                            "trials_any_blind": b["trials_any_blind"], "trials_missed_beats": b["trials_missed_beats"]}
        if "mono_minus_micro" in row:
            o["diff_blind_ci95"] = row["mono_minus_micro"]["blind_bed_s"]["ci95"]
        if "plain" in o and "plain_minus_micro" in row:   # paired plain - micro, kept inside the plain block
            o["plain"]["diff_blind_ci95"] = row["plain_minus_micro"]["blind_bed_s"]["ci95"]
            o["plain"]["diff_missed_ci95"] = row["plain_minus_micro"]["missed"]["ci95"]
        cls_out[cls] = o
    faults = [c for c in cls_out if c != "control"]
    tot = lambda build, k: round(sum(cls_out[c][build][k] * cls_out[c][build]["n"] for c in faults), 1)
    ntr = lambda build: sum(cls_out[c][build]["n"] for c in faults)
    expo = {b: {"writable_kb": max(rs["classes"][c][b]["writable_kb"] for c in faults),
                "writable_shared_kb": max(rs["classes"][c][b]["writable_shared_kb"] for c in faults)} for b in ("micro", "mono")}
    tbuilds = ("micro", "mono") + (("plain",) if all("plain" in cls_out[c] for c in faults) else ())
    n["recalls"] = {
        "trials": rs["trials"], "fda_recalls": len(rd["recalls"]), "classes": cls_out, "exposure": expo,
        "total": {b: {"runs": ntr(b), "blind_bed_s": tot(b, "blind_bed_s"), "missed": tot(b, "missed"),
                      "label_changed": tot(b, "label_changed"), "ann_beats": tot(b, "ann_beats"), "ann_missed": tot(b, "ann_missed")} for b in tbuilds},
        "method_html": ("Measured: each fault class replayed " + str(cls_out["flood"]["micro"]["n"]) + " times (different seeds) on each build in QEMU, 20 s of monitoring, the fault, then 45 s. "
                        "<em>Blind</em>: time the alarm engine got no update from a bed's detector for more than 0.5 s, summed over the 4 beds. "
                        "Beats missed (on the cards): scored against the MIT-BIH cardiologists' annotations. Beats relabelled, and the counts on the run tiles: compared by position with an uninterrupted replay of the same recordings. The one-process build runs the same code, "
                        "with the same checkpoints and the same QNX restart (SLM), as one process with one thread per component. "
                        "The defects are planted on purpose and marked in the source; scribble is a fault model, not an exploit."),
    }
    # per incident, not only sums: the network faults (the ones that hit gatewayd and crash it), the mean of their
    # per-class means (each class 10 runs), per bed where a bed lost its detector
    NET = [c for c in ("flood", "rollover", "freeze") if c in cls_out]
    def per_fault(build):
        rows = [cls_out[c][build] for c in NET if build in cls_out[c]]
        if not rows: return None
        mean = lambda xs: round(sum(xs) / len(xs), 2)
        return {"runs": sum(r["n"] for r in rows),
                "blind_bed_s": mean([r["blind_bed_s"] for r in rows]),
                "beds_blind": mean([r["beds_blind"] for r in rows]),
                "blind_per_bed_s": mean([r["blind_bed_s"] / r["beds_blind"] if r["beds_blind"] else 0 for r in rows]),
                "missed": mean([r["ann_missed"] for r in rows]), "label_changed": mean([r["label_changed"] for r in rows]),
                "station_restarts": mean([r["station_restarts"] for r in rows]),
                "runs_missed_beats": sum(r["trials_missed_beats"] for r in rows)}
    n["recalls"]["per_fault"] = {"classes": NET, **{b: per_fault(b) for b in tbuilds}}
    # where this station's own missed beats were: annotated beats missed, summed per class
    n["recalls"]["micro_missed_by_class"] = {c: rs["classes"][c]["micro"]["ann_missed"]["sum"] for c in faults
                                             if rs["classes"][c]["micro"]["ann_missed"]["sum"]}
    # memory corruption, run by run (evidence/recalls/runs next to the summary). Each run is one of: the station crashed
    # (a station restart); one or more beds' detectors kept running but stopped finding beats (no blind time, 20 or more
    # annotated beats missed: nothing told anyone the detector had stopped); beats only missed or relabelled; no effect.
    # For a stalled bed: the alarms it raised, whether ASYSTOLE was false (MIT-BIH has beats there, and the same seed's
    # nine-process run did not raise it), and which alarms the nine-process run of the same seed raised on that bed and
    # this run never did
    rdir = os.path.join(os.path.dirname(os.path.abspath(rsp)), "runs")
    TECH = ("LEAD OFF", "CLASSIFIER DOWN", "DETECTOR DOWN", "SIGNAL DOWN")
    def scribble_runs(build, cls):
        out_ = []
        for p_ in sorted(glob.glob(os.path.join(rdir, f"{build}-{cls}-*", "trial.json")), key=lambda x: int(x.split(os.sep)[-2].rsplit("-", 1)[1])):
            t = json.load(open(p_)); run = p_.split(os.sep)[-2]; s = t["summary"]
            ref = os.path.join(rdir, f"micro-{cls}-{t['seed']}", "trial.json")
            refb = json.load(open(ref))["beds"] if os.path.exists(ref) else {}
            beds = []
            for b, v in t["beds"].items():
                on = [a["type"] for a in v.get("alarms", []) if a.get("on", 1)]
                if v.get("blind_s", 0) == 0 and v.get("ann_missed", 0) >= 20:
                    ron = [a["type"] for a in refb.get(b, {}).get("alarms", []) if a.get("on", 1)]
                    beds.append({"run": run, "bed": int(b), "record": v.get("record"), "ann_missed": v["ann_missed"], "ann_beats": v.get("ann_beats"),
                                 "ann_found": v.get("ann_found"), "alarms": sorted(set(on)), "asystole": "ASYSTOLE" in on,
                                 "false_asystole": "ASYSTOLE" in on and "ASYSTOLE" not in ron, "vtach_missing": "V-TACH" in ron and "V-TACH" not in on,
                                 "alarms_missing": sorted({a for a in ron if a not in on and a not in TECH}),
                                 "tech_alarms": sorted({a for a in on if a in TECH})})
            kind = ("crash" if s.get("station_restarts", 0) > 0 else "stalled" if beds else
                    "changed" if s.get("ann_missed", 0) or s.get("missed", 0) or s.get("label_changed", 0) else "none")
            out_.append({"run": run, "seed": t["seed"], "kind": kind, "ann_missed": s.get("ann_missed", 0), "label_changed": s.get("label_changed", 0),
                         "blind_bed_s": s.get("blind_bed_s", 0), "stalled_beds": beds})
        return out_
    def stalled(build, cls):
        return [b for r in scribble_runs(build, cls) if r["kind"] == "stalled" for b in r["stalled_beds"]]
    # alarm delay with no fault (the nine-process control runs): why a live alarm comes most of a second after its beat
    lat = {}
    for p_ in glob.glob(os.path.join(rdir, "micro-control-*", "trial.json")):
        for v in json.load(open(p_))["beds"].values():
            for a in v.get("alarms", []):
                if a.get("latency_ms", -1) >= 0: lat.setdefault(a["type"], []).append(a["latency_ms"])
    if lat:
        n["recalls"]["control_latency_ms"] = {k: {"min": min(v), "max": max(v), "n": len(v)} for k, v in sorted(lat.items())}
        why = ("the detector confirms a beat only after up to 0.62 s more signal (its T-wave check and 150 ms integration window), "
               "the classifier labels a beat only once the next beat and 0.45 s after its R wave have arrived, and the detector reads the ECG every 0.2 s")
        n["recalls"]["latency_why"] = why
        ex = next((e for e in n["evidence"] if e["html"].startswith("slowest of")), None)
        if ex:
            ex["html"] += (" With no fault, in the " + str(len(glob.glob(os.path.join(rdir, "micro-control-*")))) + " control runs: "
                           + ", ".join(f"{k} {v['min'] / 1000:.2f}-{v['max'] / 1000:.2f} s" for k, v in n["recalls"]["control_latency_ms"].items())
                           + " after the beat: " + why + ". Rate alarms need 8 beats, V-TACH 4 V beats in a row.")
    if os.path.isdir(rdir) and "scribble" in cls_out:
        sc = cls_out["scribble"]
        by = {b: scribble_runs(b, "scribble") for b in ("micro", "mono", "plain") if b in sc}
        n["recalls"]["scribble"] = {"runs": sc["mono"]["n"], "mono_stalled": stalled("mono", "scribble"),
                                    "plain_stalled": stalled("plain", "scribble") if "plain" in by else [],
                                    "mono_runs_missed_beats": sc["mono"]["trials_missed_beats"],
                                    "mono_station_crash_runs": sum(r["kind"] == "crash" for r in by["mono"]),
                                    "micro_runs_missed_beats": sc["micro"]["trials_missed_beats"],
                                    # per build: how many runs crashed the station, had a stalled detector, only missed or relabelled beats, or none
                                    "kinds": {b: {k: sum(r["kind"] == k for r in rr) for k in ("crash", "stalled", "changed", "none")} for b, rr in by.items()},
                                    "by_run": {b: [{k: r[k] for k in ("run", "kind", "ann_missed", "label_changed", "blind_bed_s")} for r in rr] for b, rr in by.items()}}
    tm, to = n["recalls"]["total"]["micro"], n["recalls"]["total"]["mono"]
    tp = n["recalls"]["total"].get("plain")
    pf = n["recalls"]["per_fault"]
    pfo, pfp = pf.get("mono"), pf.get("plain")
    FN = {"flood": "network flood", "rollover": "clock rollover", "freeze": "frozen process"}
    per = (f"Per fault in the network process ({', '.join(FN.get(c, c) for c in pf['classes'])}; 10 replays each): this station kept every detector running and missed {pf['micro']['missed']:g} beats. "
           f"As one process, all {pfo['beds_blind']:g} beds went without a detector for about {pfo['blind_per_bed_s']:.1f} s each"
           + (f"; without our checkpoints it also missed about {pfp['missed']:.0f} beats and relabelled about {pfp['label_changed']:.0f}" if pfp else "")
           + f". Summed over every fault: <strong>{tm['blind_bed_s']:g} bed-s</strong> ") if pfo else ""
    n["evidence"].insert(0, {"value": f"{tm['blind_bed_s']:g} s",
        "html": per + f"without a working detector over <strong>{tm['runs']}</strong> replays of the software faults behind {len(rd['recalls'])} FDA patient-monitor recalls "
                f"(memory exhaustion, a 49.7-day clock rollover, a frozen process, memory corruption, a crash loop); {tm['ann_missed']:g} of {tm['ann_beats']:,.0f} beats annotated in MIT-BIH missed. "
                f"The same faults in a one-process build of the same code, with the same checkpoints: <strong>{to['blind_bed_s']:g} bed-s</strong> blind, {to['ann_missed']:g} of {to['ann_beats']:,.0f} beats missed, in {to['runs']} replays."
                + (f" Without our checkpoints, as a plain one-process monitor: {tp['ann_missed']:g} of {tp['ann_beats']:,.0f} beats missed and {tp['label_changed']:g} labelled differently, {tp['blind_bed_s']:g} bed-s blind." if tp else "")})
    n["evidence"].insert(1, {"value": f"{expo['micro']['writable_shared_kb']} KB",
        "html": f"of patient data the internet-facing process can write: it can write {expo['micro']['writable_kb']:,} KB, all its own. "
                f"In the one-process build the same code can write {expo['mono']['writable_kb']:,} KB, {expo['mono']['writable_shared_kb']:,} KB of it the ECG rings and alarm state."})
    web = [{"class": r["class"], "number": r["product_res_number"], "firm": r["recalling_firm"], "date": r.get("event_date_initiated", ""),
            "product": r.get("product_description", "")[:200], "reason": r["reason_for_recall"], "fda_url": r["fda_url"]} for r in rd["recalls"]]
    json.dump({"source": rd["source"], "fetched": rd["fetched"], "recalls": web},
              open(os.path.join(os.path.dirname(os.path.abspath(out)), "recalls.json"), "w"), indent=1)
if rtp:
    rt = json.load(open(rtp))
    ms = lambda d: {k: (round(d[k] / 1000, 2) if k != "n" else d[k]) for k in ("n", "p50", "p99", "max") if k in d}
    RTM = ("qrsd_wake_jitter", "qrsd_cycle", "cycle_response", "ecgd_tick_jitter", "alarmd_tick_jitter", "sample_to_rules", "beat_to_rules")
    def mkrows(table):
      rows = {}
      for key, row in table.items():
        if row["phase"] != "fault":
            continue
        rows.setdefault(row["cls"], {})[row["build"]] = {
            "runs": row["runs"], "injections": row.get("injections", 0), "hit_s": row.get("hit_s", 0),
            "deadline_misses": row.get("deadline_misses", {}), "deadline_misses_fault": row.get("deadline_misses_fault", {}),
            "missed_beats": row.get("missed_beats"), "alarms_on": row.get("alarms_on", {}), "fault_s": row.get("fault_s"),
            "blind_s": round(row.get("snap_delta", {}).get("blind_ms", 0) / 1000, 1), "watchdog_kills_by": row.get("watchdog_kills_by", {}),
            **{m: ms(row["metrics"][m]) for m in RTM},
            "median_run_p99": {m: round(row["median_run_p99"][m] / 1000, 2) for m in RTM if row.get("median_run_p99", {}).get(m) is not None}}
      return rows
    rows = mkrows(rt["table"])
    n["realtime"] = {
        "units": "ms", "builds": rt["priorities"], "classes": rows, "headline": rt.get("headline", ""),
        **{k: v for k, v in rt.items() if k.startswith("headline_")},
        "method_html": rt.get("method_html", ""),
    }
    # the flat builds: no process raises its priority, but in every build faultd's watchdog timer pulse runs at 15 and the
    # heartbeat pulses to faultd at 16 (target/common/steadybeat.h, SB_FAULTD_TICK_PRIO, SB_HELLO_PRIO)
    FLATX = "but for faultd's watchdog tick, 15, and the heartbeat pulses to faultd, 16"
    msx = lambda v: f"{v:.1f} ms" if v < 1000 else f"{v / 1000:.1f} s"   # a time in ms, as ms or s
    PF = ("prio", "flat")   # the items below compare these two; prio-nosp and flat-sp (gatewayd's CPU budget) are in "budget"
    at = 2                  # where the next realtime item goes in n["evidence"]
    storm_item = None
    if all(b in rows.get("freeze", {}) for b in PF):
        fp, ff = rows["freeze"]["prio"], rows["freeze"]["flat"]
        one = [c for c in rows if not c.startswith("storm")]   # one runaway process (the recall faults and controls)
        miss = sum(sum(rows[c][b]["deadline_misses"].values()) for c in one for b in rows[c] if b in PF)
        cyc = sum(rows[c][b]["qrsd_cycle"]["n"] for c in one for b in rows[c] if b in PF)
        n["evidence"].insert(at, {"value": f"{fp['qrsd_cycle']['p99']:g} ms",
            "html": f"p99 time for a beat detector's cycle while the network process spins at 100% CPU (the freeze fault, {fp['runs']} runs, {fp['qrsd_cycle']['n']:,} cycles), with Steadybeat's priorities: detectors SCHED_FIFO 25, gatewayd 10 with its CPU budget. "
                    f"The same build with every process at gatewayd's priority ({FLATX}) and no CPU budget: <strong>{ff['qrsd_cycle']['p99']:.1f} ms</strong>; newest sample to the alarm rules p99 {fp['sample_to_rules']['p99']:.1f} vs {ff['sample_to_rules']['p99']:.1f} ms. "
                    f"{miss} of {cyc:,} cycles missed the 200 ms deadline in either build: with one runaway process, round-robin alone was enough here; the priorities make the timing {round(ff['qrsd_cycle']['p99'] / fp['qrsd_cycle']['p99'])}x tighter{'; with 32 runaway threads it was not (below)' if 'storm32' in rows else ''}. "
                    "Timed by our own processes (CLOCK_MONOTONIC on QNX, KVM). <a href=\"https://github.com/ToukoUrsin/steadybeat/tree/main/evidence/realtime\" target=\"_blank\" rel=\"noopener\">evidence/realtime</a>"})
        at += 1
    if "storm32" in rows and all(b in rows["storm32"] for b in ("prio", "flat")):
        sp, sf = rows["storm32"]["prio"], rows["storm32"]["flat"]
        mp, mf = sp["deadline_misses_fault"].get("qrsd_cycle", 0), sf["deadline_misses_fault"].get("qrsd_cycle", 0)
        lost = [r["missed_beats"] for r in (sp, sf) if r.get("missed_beats")]
        nolost = len(lost) == 2 and all(x["missing"] == 0 for x in lost)
        storm_item = {"value": f"{mp} of {sp['qrsd_cycle']['n']:,}",
            "html": f"detector updates missed the 200 ms deadline while 32 threads of the network process spun at once (a thread-storm fault, {sp['runs']} runs of 60 s), with Steadybeat's priorities and gatewayd's CPU budget. "
                    f"The same build with every process at gatewayd's priority ({FLATX}) and no CPU budget: <strong>{mf:,} of {sf['qrsd_cycle']['n']:,}</strong> updates missed it (starved detectors ran fewer cycles), "
                    + (f"DETECTOR DOWN was raised {sf['alarms_on'].get('DETECTOR DOWN', 0)} times (prio: {sp['alarms_on'].get('DETECTOR DOWN', 0)}), " if sf['alarms_on'].get('DETECTOR DOWN', 0) or sp['alarms_on'].get('DETECTOR DOWN', 0) else "no detector was silent long enough for DETECTOR DOWN (1.5 s) in either build, ")
                    + f"and the alarm rules went without a detector update for {sf['blind_s']:,.0f} of {4 * sf['fault_s']:,.0f} bed-seconds (prio: {sp['blind_s']:,.0f}). "
                    f"Newest sample to the alarm rules p99: {msx(sp['sample_to_rules']['p99'])} vs {msx(sf['sample_to_rules']['p99'])}."
                    + (f" No beat was lost in either build ({lost[0]['ref']:,} each): a late detector catches up on the samples waiting in the driver's 30 s ring." if nolost else "")}
        n["evidence"].insert(at, storm_item)
    def sweep(name):   # thread-count sweep: evidence/realtime/NAME/threads-N/summary.json, one rt_summary.py output per count
        sw = {}
        for sp_ in sorted(glob.glob(os.path.join(os.path.dirname(os.path.abspath(rtp)), name, "threads-*", "summary.json"))):
            nt = int(sp_.split("threads-")[1].split(os.sep)[0])
            for row in json.load(open(sp_))["table"].values():
                if row["phase"] == "fault":
                    sw.setdefault(nt, {})[row["build"]] = {"runs": row["runs"], "misses": row.get("deadline_misses_fault", {}).get("qrsd_cycle", 0),
                                                          "sample_to_rules_p99_ms": round(row["metrics"]["sample_to_rules"]["p99"] / 1000, 1)}
        return sw
    sw = sweep("sweep")   # prio vs flat, 2 runs per build and count
    first0 = None         # where the flat build first missed in that sweep; the budget sweep below says both
    if sw:
        n["realtime"]["sweep"] = {str(k): sw[k] for k in sorted(sw)}
        first = next((k for k in sorted(sw) if sw[k].get("flat", {}).get("misses", 0) > 0), None)
        n["realtime"]["sweep_first_flat_miss_threads"] = first
        first0 = first
        n["realtime"]["sweep_prio_misses"] = sum(v.get("prio", {}).get("misses", 0) for v in sw.values())
        if storm_item and first:
            storm_item["html"] += f" In a sweep of 1 to {max(sw)} spinning threads (2 runs each), the flat build first missed a deadline at {first} threads; the build with priorities missed {n['realtime']['sweep_prio_misses']}."
    # gatewayd's CPU budget (SCHED_SPORADIC on every gatewayd thread): the 32-thread storm in each build that ran it
    # evidence/realtime/budget: the four builds run in side-by-side pairs (flat-sp with flat, prio with prio-nosp); else the main runs
    bsp = os.path.join(os.path.dirname(os.path.abspath(rtp)), "budget", "summary.json")
    if os.path.exists(bsp):
        brt = json.load(open(bsp))
        st32, bsched = mkrows(brt["table"]).get("storm32", {}), brt.get("gatewayd_sched", {})
    else:
        st32, bsched = rows.get("storm32", {}), rt.get("gatewayd_sched", {})
    if "flat-sp" in st32:
        n["realtime"]["budget"] = {b: {"runs": st32[b]["runs"], "cycles": st32[b]["qrsd_cycle"].get("n", 0),
                                       "misses": st32[b]["deadline_misses_fault"].get("qrsd_cycle", 0),
                                       "sample_to_rules_p99_ms": st32[b]["sample_to_rules"].get("p99"),
                                       "qrsd_cycle_p99_ms": st32[b]["qrsd_cycle"].get("p99"),
                                       "detector_down": st32[b]["alarms_on"].get("DETECTOR DOWN", 0),
                                       "missed_beats": (st32[b]["missed_beats"] or {}).get("missing")}
                                   for b in ("prio", "prio-nosp", "flat-sp", "flat") if b in st32}
        if bsched:   # as gatewayd reported it on each run's console
            n["realtime"]["gatewayd_sched"] = bsched
        bs, bf = n["realtime"]["budget"]["flat-sp"], n["realtime"]["budget"].get("flat")
        if storm_item and bf:
            gs = bsched.get("flat-sp", {})
            how = f"SCHED_SPORADIC, {gs['worker_budget_ms']} ms per {gs['worker_period_ms']} ms per worker" if gs.get("policy") == "SCHED_SPORADIC" else "SCHED_SPORADIC"
            runs = f"{bs['runs']} runs each" if bs["runs"] == bf["runs"] else f"{bs['runs']} and {bf['runs']} runs"
            storm_item["html"] += (f" With a CPU budget on every network thread ({how}), the build with flat priorities missed {bs['misses']:,} of {bs['cycles']:,} "
                                   f"instead of {bf['misses']:,} of {bf['cycles']:,} ({runs})"
                                   + (f", and raised DETECTOR DOWN {bs['detector_down']} times instead of {bf['detector_down']}." if bs['detector_down'] or bf['detector_down'] else "; neither raised DETECTOR DOWN."))
    swb = sweep("sweep-budget")   # flat-sp vs flat
    ks = [k for k in sorted(swb) if "flat-sp" in swb[k]]
    if ks:
        n["realtime"]["sweep_budget"] = {str(k): swb[k] for k in sorted(swb)}
        clean = None   # the most spinning threads up to which the budgeted flat build missed no deadline
        for k in ks:
            if swb[k]["flat-sp"]["misses"]:
                break
            clean = k
        n["realtime"]["sweep_budget_flat_sp_clean_threads"] = clean
        nxt = next((k for k in ks if swb[k]["flat-sp"]["misses"]), None)
        ff_ = next((k for k in sorted(swb) if swb[k].get("flat", {}).get("misses", 0) > 0), None)
        n["realtime"]["sweep_budget_first_flat_miss_threads"] = ff_
        if storm_item:
            rn = {swb[k]["flat-sp"]["runs"] for k in ks}
            storm_item["html"] += (f" In a sweep of {ks[0]} to {ks[-1]} spinning threads{f' ({rn.pop()} runs each)' if len(rn) == 1 else ''}, the budgeted flat build missed "
                                   + ("no deadline at any count" if nxt is None else f"none up to {clean} threads and {swb[nxt]['flat-sp']['misses']:,} at {nxt}" if clean else f"{swb[nxt]['flat-sp']['misses']:,} already at {nxt} threads")
                                   + ((f"; without the budget, the same flat build first missed at {ff_} threads in this sweep ({swb[ff_]['flat']['misses']:,} miss{'' if swb[ff_]['flat']['misses'] == 1 else 'es'} in 2 runs) and at {first0} in the first one"
                                       f" ({sw[first0]['flat']['misses']} misses at {first0} threads there, {swb[first0]['flat']['misses'] if first0 in swb and 'flat' in swb[first0] else 'not run'} here; 2 runs per count)."
                                       if first0 and first0 != ff_ else f"; without the budget, the first miss came at {ff_} threads.") if ff_ else "."))
if hnp:
    def hang(p):
        """tools/rt_hangcheck.py output: the ECG stream gatewayd sent while alarmd hung"""
        j = json.load(open(p))
        hs, b, con = j["hangs"], j["baseline"], j.get("console") or []
        whole = lambda w: [x for k, x in enumerate(w["ecg_per_s"]) if k + 1 <= w["s"]]   # whole seconds only: the last one is cut short by the window's end
        full = [x for h in hs for x in whole(h)]
        bad = [h["snap_bad_s"] for h in hs if h.get("snap_bad_s") is not None]
        first = [h["first_not_ok_s"] for h in hs if h.get("first_not_ok_s") is not None]
        to = [int(m.group(1)) for m in (re.search(r"gatewayd: alarmd did not answer in (\d+) ms", l) for l in con) if m]
        return {"hangs": len(hs),
                "ecg_per_s_min": min(full) if full else None,
                "ecg_per_s_mean": round(sum(sum(h["ecg_per_s"]) for h in hs) / sum(h["s"] for h in hs), 1) if hs else None,
                "baseline_ecg_per_s": round(sum(b["ecg_per_s"]) / b["s"], 1) if b["s"] else None,
                "baseline_ecg_per_s_min": min(whole(b)) if whole(b) else None,
                "max_ecg_gap_s": max((h["max_ecg_gap_s"] for h in hs), default=None),
                "baseline_max_ecg_gap_s": b["max_ecg_gap_s"],
                "snap_not_ok_s": {"min": min(bad), "max": max(bad), "mean": round(sum(bad) / len(bad), 2)} if bad else None,   # from the hang to the first ok snapshot again
                "first_not_ok_s": {"min": min(first), "max": max(first)} if first else None,
                "not_ok_snapshots": sum(h["not_ok"] for h in hs), "recovered": len(bad),
                "gatewayd_restarts": sum(h["drops"] for h in hs),   # the page's connection broke: gatewayd was restarted
                "alarmd_replaced": sum(1 for l in con if l.startswith("faultd: watchdog alarmd")),
                "gatewayd_send_timeout_ms": to[0] if to else None}
    hn, ho = hang(hnp), hang(hop)
    n["hang"] = {"new": hn, "old": ho}
    if hn["hangs"] and ho["hangs"]:
        bad = hn["snap_not_ok_s"]
        rate = (f"at least {hn['ecg_per_s_min']} messages per second" + (f", {hn['baseline_ecg_per_s']:g} without a hang" if hn["baseline_ecg_per_s"] else "")) if hn["ecg_per_s_min"] is not None else ""
        why = f", because gatewayd now gives up on alarmd after {hn['gatewayd_send_timeout_ms']} ms" if hn["gatewayd_send_timeout_ms"] else ""
        rst = ("Neither build restarted gatewayd." if hn["gatewayd_restarts"] == ho["gatewayd_restarts"] == 0 else
               f"gatewayd restarts: {hn['gatewayd_restarts']} (the earlier build: {ho['gatewayd_restarts']}).")
        span = f", {bad['min']:g}-{bad['max']:g} s each until the alarm state was current again" if bad else ""
        hung = f"hung ({hn['hangs']} times{span})"
        ex = next((e for e in n["evidence"] if e["html"].startswith("of patient data the internet-facing process")), None)
        if ex:   # the least-privilege item: what the internet-facing process can and cannot do to the rest
            ex["html"] += (f" While alarmd {hung}, the page's ECG kept arriving ({rate + '; ' if rate else ''}longest gap {hn['max_ecg_gap_s']:g} s; "
                           f"an earlier build, before the {hn['gatewayd_send_timeout_ms'] or 250} ms message timeouts: {ho['max_ecg_gap_s']:g} s){why}. {rst}")
        else:
            n["evidence"].append({"value": f"{hn['max_ecg_gap_s']:g} s",
                "html": f"longest gap in the ECG stream to the page while alarmd {hung}; an earlier build, before the message timeouts: {ho['max_ecg_gap_s']:g} s. "
                        + (f"The stream kept {rate}{why}. " if rate else "") + rst})
json.dump(n, open(out, "w"), indent=1)
print(json.dumps({k: n[k] for k in ("detector", "classifier", "campaign")}, indent=1))
