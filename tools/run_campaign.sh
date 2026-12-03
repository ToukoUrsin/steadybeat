#!/bin/bash
# Boot a fresh Steadybeat image in QEMU, run the fault-injection campaign against it, shut it down.
#   tools/run_campaign.sh OUTDIR MINUTES EVERY_S SEED ECG_DIR
set -u
out="$1"; minutes="$2"; every="$3"; seed="$4"; ecg="$5"
here="$(cd "$(dirname "$0")/.." && pwd)"
port=$((20000 + RANDOM % 20000))
mkdir -p "$out"
SERIAL_LOG="$out/serial.log" "$here/image/run-qemu.sh" "/tmp/sb-camp-$port.sock" "$port" &
qpid=$!
for i in $(seq 1 600); do
  grep -q "gatewayd: listening" "$out/serial.log" 2>/dev/null && break
  sleep 0.2
done
python3 "$here/tools/campaign.py" --port "$port" --minutes "$minutes" --every "$every" --seed "$seed" \
  --out "$out/campaign.json" --sbreplay "$here/build/host/sbreplay" --ecg "$ecg" > "$out/campaign.txt" 2>&1
rc=$?
kill $qpid; wait $qpid 2>/dev/null
exit $rc
