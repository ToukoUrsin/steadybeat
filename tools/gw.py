#!/usr/bin/env python3
"""Talk to gatewayd: print messages for a while, optionally send commands.
   gw.py PORT SECONDS ['{"cmd":...}' ...]   (commands are sent after 2 s, 3 s, ...)"""
import json, socket, sys, time
port, secs = int(sys.argv[1]), float(sys.argv[2])
cmds = sys.argv[3:]
s = socket.create_connection(("127.0.0.1", port), timeout=5)
s.settimeout(0.2)
buf, t0, sent = b"", time.time(), 0
counts = {}
while time.time() - t0 < secs:
    if sent < len(cmds) and time.time() - t0 > 2 + sent:
        s.sendall((cmds[sent] + "\n").encode()); sent += 1
    try:
        d = s.recv(65536)
        if not d: break
        buf += d
    except socket.timeout:
        continue
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        try: m = json.loads(line)
        except Exception: print("BAD", line[:200]); continue
        t = m.get("t"); counts[t] = counts.get(t, 0) + 1
        if t == "ecg":
            continue
        if t == "snap":
            m = dict(m); m["beats"] = len(m["beats"]); 
            if not m["events"]: del m["events"]
        print(json.dumps(m)[:600])
print("COUNTS", counts)
