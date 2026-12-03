#!/bin/bash
# Boot the Steadybeat image in QEMU (TCG, or KVM when available).
#   image/run-qemu.sh [serial-socket] [gateway-port]
here="$(cd "$(dirname "$0")" && pwd)"
sock="${1:-/tmp/steadybeat-serial.sock}"
port="${2:-7070}"
accel=tcg
[ -w /dev/kvm ] && accel=kvm
mem="${QEMU_MEM:-128M}"
tcgopt=""
[ $accel = tcg ] && tcgopt=",tb-size=${QEMU_TB_MB:-32}"
exec qemu-system-x86_64 -accel $accel$tcgopt -m $mem -smp 1 -cpu max \
  -kernel "$here/vm/output/ifs.bin" \
  -drive file="$here/vm/output/disk-qemu.vmdk",if=ide,id=drv0 \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:${port}-:7070 \
  -device virtio-net-pci,netdev=net0 \
  -object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0 \
  -chardev socket,id=ser0,path="$sock",server=on,wait=off,logfile="${SERIAL_LOG:-/dev/null}" \
  -serial chardev:ser0 -display none -monitor none
