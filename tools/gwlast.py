#!/usr/bin/env python3
"""gwlast.py PORT SECONDS [cmd...]: send commands (1/s from t=1 s), then print acks, probe, last snap/info/status."""
import json, socket, sys, time
port, secs = int(sys.argv[1]), float(sys.argv[2]); cmds = sys.argv[3:]
s = socket.create_connection(("127.0.0.1", port), timeout=5); s.settimeout(0.2)
buf, t0, sent, last = b"", time.time(), 0, {}
events = []
while time.time() - t0 < secs:
    if sent < len(cmds) and time.time() - t0 > 1 + sent:
        s.sendall((cmds[sent] + "\n").encode()); sent += 1
    try:
        d = s.recv(65536)
        if not d: break
        buf += d
    except socket.timeout: continue
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        m = json.loads(line); t = m["t"]
        if t == "ack": print("ACK", m)
        elif t == "snap":
            for e in m.get("events", []): events.append((m["b"], e))
            m = dict(m); m.pop("events", None); m["beats"] = len(m["beats"]); last[("snap", m["b"])] = m
        elif t in ("info",): last[("info", m["b"])] = m
        elif t == "status": last["status"] = m
for k in sorted(last, key=str): 
    v = last[k]
    if k == "status": print("STATUS", [(c["name"], c["bed"], c["starts"], c["crashes"], c["watchdog"]) for c in v["comp"]])
    else: print(k, json.dumps(v))
for b, e in events: print("EVENT bed", b, e)
