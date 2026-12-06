#!/bin/bash
# Boot a fresh image, run one recall-replay trial against it, shut it down.
#   tools/recall_one.sh IMAGE_DIR BUILD CLASS SEED OUTDIR ECG_DIR
set -u
img="$1"; build="$2"; cls="$3"; seed="$4"; out="$5"; ecg="$6"
here="$(cd "$(dirname "$0")/.." && pwd)"
port=$(python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1])")
d="$out/$build-$cls-$seed"
rm -rf "$d"; mkdir -p "$d"
SERIAL_LOG="$d/serial.log" IMAGE_DIR="$img" QEMU_RESTORE=0 "$here/image/run-qemu.sh" "/tmp/sbr-$port.sock" "$port" &
qpid=$!
for i in $(seq 1 900); do
  grep -aq "gatewayd: listening" "$d/serial.log" 2>/dev/null && break
  kill -0 $qpid 2>/dev/null || { echo "QEMU exited before boot finished" > "$d/error.txt"; exit 1; }
  sleep 0.2
done
grep -aq "gatewayd: listening" "$d/serial.log" || { echo "QNX did not boot" > "$d/error.txt"; kill $qpid; exit 1; }
python3 "$here/tools/recall_trial.py" --port "$port" --cls "$cls" --seed "$seed" --out "$d/trial.json" --build "$build" \
  --sbreplay "$here/build/host/sbreplay" --ecg "$ecg" --serial "$d/serial.log" > "$d/trial.txt" 2>&1
rc=$?
kill $qpid; wait $qpid 2>/dev/null
rm -f "/tmp/sbr-$port.sock"
echo "$build $cls $seed rc=$rc $(tail -1 "$d/trial.txt")"
exit $rc
