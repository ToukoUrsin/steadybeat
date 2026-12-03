#!/bin/bash
# Boot the Steadybeat image in QEMU (TCG, or KVM when available).
#   image/run-qemu.sh [serial-socket] [gateway-port]
here="$(cd "$(dirname "$0")" && pwd)"
sock="${1:-/tmp/steadybeat-serial.sock}"
port="${2:-7070}"
accel=tcg
[ -w /dev/kvm ] && accel=kvm
mem="${QEMU_MEM:-128M}"
img="${IMAGE_DIR:-$here/vm/output}"
disk="$img/disk-qemu.vmdk"
[ -f "$img/disk-qemu.qcow2" ] && disk="$img/disk-qemu.qcow2"
snap="-snapshot"   # throw away disk writes
if [ -n "${QEMU_DISK:-}" ]; then
  disk=$QEMU_DISK; snap=""   # image/snapshot.sh: a writable copy
elif [ "${QEMU_RESTORE:-1}" = 1 ] && qemu-img snapshot -l "$disk" 2>/dev/null | grep -qw booted; then
  # cold start: resume the system saved by image/snapshot.sh, on a private copy of the disk
  run=$(mktemp /tmp/steadybeat-disk.XXXXXX)
  cp "$disk" "$run"
  disk=$run; snap="-loadvm booted"
  (sleep 30; rm -f "$run") &   # QEMU keeps its open file; nothing piles up in /tmp
fi
tcgopt=""
icount=""
if [ $accel = tcg ]; then
  tcgopt=",tb-size=${QEMU_TB_MB:-32}"
  # instruction-counted clock that sleeps when the guest idles: about a third less host
  # CPU on a 1/16-core Fly machine than free-running TCG (measured; see README)
  [ "${QEMU_ICOUNT:-1}" = 1 ] && icount="-icount shift=auto,sleep=on"
fi
exec qemu-system-x86_64 -accel $accel$tcgopt -m $mem -smp 1 -cpu "${QEMU_CPU:-max}" \
  -kernel "$img/ifs.bin" \
  -drive file="$disk",if=ide,id=drv0 $snap \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:${port}-:7070 \
  -device virtio-net-pci,netdev=net0 \
  -object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0 \
  -chardev socket,id=ser0,path="$sock",server=on,wait=off,logfile="${SERIAL_LOG:-/dev/null}" \
  -serial chardev:ser0 -display none -monitor none $icount ${QEMU_EXTRA:-}
