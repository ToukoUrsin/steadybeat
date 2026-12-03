#!/usr/bin/env python3
"""Record N seconds of the live gateway stream (via the web server's SSE) into web/replay.jsonl.
   record_replay.py http://localhost:8080 SECONDS OUT"""
import json, sys, time, urllib.request
url, secs, out = sys.argv[1], float(sys.argv[2]), sys.argv[3]
keep = {"ecg", "snap", "info", "status", "hello", "probe"}
r = urllib.request.urlopen(url + "/events")
t0, ev, lines = None, None, []
for raw in r:
    line = raw.decode().rstrip("\n")
    if line.startswith("event: "): ev = line[7:]
    elif line.startswith("data: ") and ev in keep:
        m = json.loads(line[6:])
        if m.get("t") == "snap": m["events"] = []
        now = time.time()
        if t0 is None: t0 = now
        lines.append({"ms": round((now - t0) * 1000), "m": m})
        if now - t0 > secs: break
with open(out, "w") as f:
    for l in lines: f.write(json.dumps(l, separators=(",", ":")) + "\n")
print(len(lines), "lines")
