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
tcgopt=""
[ $accel = tcg ] && tcgopt=",tb-size=${QEMU_TB_MB:-32}"
exec qemu-system-x86_64 -accel $accel$tcgopt -m $mem -smp 1 -cpu "${QEMU_CPU:-max}" \
  -kernel "$img/ifs.bin" \
  -drive file="$disk",if=ide,id=drv0 -snapshot \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:${port}-:7070 \
  -device virtio-net-pci,netdev=net0 \
  -object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0 \
  -chardev socket,id=ser0,path="$sock",server=on,wait=off,logfile="${SERIAL_LOG:-/dev/null}" \
  -serial chardev:ser0 -display none -monitor none
