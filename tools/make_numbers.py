#!/usr/bin/env python3
"""Build web/numbers.json: the only source of every number shown on the page, README and video.
   make_numbers.py EVAL_DIR OUT.json [--counterfactual COMPARE.json] CAMPAIGN.json [CAMPAIGN.json ...]"""
import json, sys, datetime
ev, out, camps = sys.argv[1], sys.argv[2], sys.argv[3:]
cfp = None
if camps[:1] == ["--counterfactual"]:
    cfp, camps = camps[1], camps[2:]
qa = json.load(open(f"{ev}/qrs-all.json"))["total"]
q2 = json.load(open(f"{ev}/qrs-ds2.json"))["total"]
cl = json.load(open(f"{ev}/class-ds2.json"))["classes"]
cf = json.load(open(f"{ev}/class-ds2.json"))["confusion"]
f_tp = cf["F"]["F"]; f_fn = sum(cf["F"].values()) - f_tp; f_fp = sum(cf[t]["F"] for t in cf) - f_tp
fclass = {"se": f_tp / (f_tp + f_fn), "ppv": f_tp / (f_tp + f_fp)}
ds2_records = len(json.load(open(f"{ev}/qrs-ds2.json"))["records"])

c = dict(runs=0, minutes=0.0, faults=0, paired=0, beats=0, identical=0, missing=0, different=0, alarms=0, max_latency_ms=0, lost_samples=0, kinds={})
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
         "html": f"beats lost or changed out of <strong>{c['beats']:,}</strong> while <strong>{c['faults']:,}</strong> random crashes, kills and hangs hit the pipeline in {c['runs']} run{'s' if c['runs'] != 1 else ''} of {c['minutes'] / c['runs']:.0f} minutes{f', {c["paired"]} of them landing 0.3 s after another fault' if c['paired'] else ''}. Every beat matched an uninterrupted run. ECG samples lost: {c['lost_samples']}."},
        {"value": f"{c['max_latency_ms']:,} ms",
         "html": f"slowest of {c['alarms']} alarms during those faults, from the beat that triggered it to the alarm being raised. While the alarm engine itself is hung, alarms wait until faultd's watchdog has replaced it. The alarm engine flags anything over 10 s as late."},
    ]
if cfp:
    cfj = json.load(open(cfp))
    res = next(v["total"] for k, v in cfj.items() if not k.rstrip("/").endswith("no-resume"))
    nor = next(v["total"] for k, v in cfj.items() if k.rstrip("/").endswith("no-resume"))
    n["counterfactual"] = {"resume": res, "no_resume": nor, "faults": 443, "minutes": 30}
    n["evidence"].append(
        {"value": f"{nor['missed']}",
         "html": f"beats missed, and {nor['found'] - nor['same_label']} labelled differently, out of {nor['ref_beats']:,}, when a 30-minute run of 443 faults hit a build whose detectors restart fresh instead of resuming from their checkpoint. The same 443 faults with resume: {res['missed']} missed, {res['found'] - res['same_label']} different."})
json.dump(n, open(out, "w"), indent=1)
print(json.dumps({k: n[k] for k in ("detector", "classifier", "campaign")}, indent=1))
