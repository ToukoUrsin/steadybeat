#!/bin/bash
# Boot a fresh measurement image, run one real-time trial against it, shut it down.
#   tools/rt_one.sh IMAGE_DIR BUILD CLASS SEED OUTDIR [rt_trial.py options...]
# IMAGE_DIR holds ifs.bin and disk-qemu.qcow2 of an RT_TRACE=1 build (FLAT_PRIO=1 or not).
set -u
img="$1"; build="$2"; cls="$3"; seed="$4"; out="$5"; shift 5
here="$(cd "$(dirname "$0")/.." && pwd)"
port=$(python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1])")
d="$out/$build-$cls-$seed"
rm -rf "$d"; mkdir -p "$d"
SERIAL_LOG="$d/serial.log" IMAGE_DIR="$img" QEMU_RESTORE=0 "$here/image/run-qemu.sh" "/tmp/sbrt-$port.sock" "$port" &
qpid=$!
for i in $(seq 1 900); do
  grep -aq "gatewayd: listening" "$d/serial.log" 2>/dev/null && break
  kill -0 $qpid 2>/dev/null || { echo "QEMU exited before boot finished" > "$d/error.txt"; exit 1; }
  sleep 0.2
done
grep -aq "gatewayd: listening" "$d/serial.log" || { echo "QNX did not boot" > "$d/error.txt"; kill $qpid; exit 1; }
if [ "$cls" = control-busy ]; then
  # a busy loop at priority 1, below every Steadybeat process in both builds: the guest CPU never idles
  sleep 1
  python3 "$here/tools/qnxsh.py" "/tmp/sbrt-$port.sock" '(on -p 1 sh -c "while true; do :; done" &)' 5 > "$d/busy.txt" 2>&1
fi
python3 "$here/tools/rt_trial.py" --port "$port" --cls "$cls" --seed "$seed" --out "$d" --build "$build" "$@" > "$d/trial.txt" 2>&1
rc=$?
kill $qpid; wait $qpid 2>/dev/null
rm -f "/tmp/sbrt-$port.sock"
gzip -f "$d/serial.log"
echo "$build $cls $seed rc=$rc $(tail -1 "$d/trial.txt")"
exit $rc
