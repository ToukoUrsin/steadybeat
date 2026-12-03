#!/bin/bash
# Boot a fresh Steadybeat image in QEMU, run the fault-injection campaign against it, shut it down.
#   tools/run_campaign.sh OUTDIR MINUTES EVERY_S SEED ECG_DIR [PAIRS]
set -u
out="$1"; minutes="$2"; every="$3"; seed="$4"; ecg="$5"; pairs="${6:-0}"
here="$(cd "$(dirname "$0")/.." && pwd)"
port=$(python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1])")
mkdir -p "$out"
SERIAL_LOG="$out/serial.log" "$here/image/run-qemu.sh" "/tmp/sb-camp-$port.sock" "$port" &
qpid=$!
for i in $(seq 1 600); do
  grep -q "gatewayd: listening" "$out/serial.log" 2>/dev/null && break
  kill -0 $qpid 2>/dev/null || { echo "QEMU exited before boot finished" >&2; exit 1; }
  sleep 0.2
done
grep -q "gatewayd: listening" "$out/serial.log" || { echo "QNX did not boot" >&2; kill $qpid; exit 1; }
python3 "$here/tools/campaign.py" --port "$port" --minutes "$minutes" --every "$every" --seed "$seed" --pairs "$pairs" \
  --out "$out/campaign.json" --sbreplay "$here/build/host/sbreplay" --ecg "$ecg" --serial "$out/serial.log" > "$out/campaign.txt" 2>&1
rc=$?
kill $qpid; wait $qpid 2>/dev/null
exit $rc
