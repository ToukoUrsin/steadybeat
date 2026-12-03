#!/usr/bin/env python3
"""Run a shell command on the QNX serial console and print its output.
   qnxsh.py SOCKET 'command' [timeout_s]
The output is framed by unique markers so console noise before/after is dropped."""
import socket, sys, time, uuid
sock, cmd = sys.argv[1], sys.argv[2]
tmo = float(sys.argv[3]) if len(sys.argv) > 3 else 60
tag = uuid.uuid4().hex[:8]
s = socket.socket(socket.AF_UNIX); s.connect(sock); s.settimeout(0.5)
s.sendall(f"echo B{tag}E; {cmd}; echo E{tag}E\r".encode())
buf, t0 = b"", time.time()
while time.time() - t0 < tmo:
    try:
        d = s.recv(1 << 16)
        if not d: break
        buf += d
    except socket.timeout:
        pass
    if f"E{tag}E\r\n".encode() in buf or f"E{tag}E\n".encode() in buf:
        break
txt = buf.decode(errors="replace")
a = txt.find(f"B{tag}E\r\n")
if a < 0: a = txt.find(f"B{tag}E\n")
b = txt.rfind(f"E{tag}E")
sys.stdout.write(txt[a + len(tag) + 4:b] if a >= 0 and b > a else txt)
