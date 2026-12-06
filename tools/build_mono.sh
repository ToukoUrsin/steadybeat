#!/bin/bash
# Build stationd: the same components as threads of one process (the recall replay's baseline).
# Each component is compiled with its main() renamed, linked into one relocatable object with
# its own copy of the shared pipeline code, and every symbol but its main is made local, so
# the components keep their own globals exactly as they have them as separate processes.
#   tools/build_mono.sh   (qnxsdp-env.sh sourced)
set -euo pipefail
cd "$(dirname "$0")/.."
CC="qcc -Vgcc_ntox86_64"
CFLAGS="-O2 -Wall -Wextra -Wno-unused-parameter -Itarget/common -DSB_MONO"
o=build/qnx-mono/obj
mkdir -p $o
part() {   # part NAME MAINFILE [extra sources...]
  local name=$1 main=$2; shift 2
  local objs=()
  $CC $CFLAGS -Dmain=${name}_main -c -o $o/${name}-main.o "$main"
  objs+=($o/${name}-main.o)
  for s in "$@"; do
    local b=$o/${name}-$(basename "${s%.c}").o
    $CC $CFLAGS -c -o "$b" "$s"
    objs+=("$b")
  done
  ntox86_64-ld -r -o $o/${name}.r.o "${objs[@]}"
  ntox86_64-objcopy --keep-global-symbol=${name}_main $o/${name}.r.o
}
COMMON="target/common/qrs.c target/common/beatfeat.c target/common/beatnet.c"
part ecgd target/ecgd/ecgd.c
part alarmd target/alarmd/alarmd.c
part beatnet target/beatnet/beatnet_server.c target/common/beatnet.c
part gatewayd target/gatewayd/gatewayd.c
for b in 1 2 3 4; do part qrsd$b target/qrsd/qrsd.c target/common/pipeline.c $COMMON; done
$CC $CFLAGS -o build/qnx-mono/stationd target/stationd/stationd.c target/common/sbclient.c \
  $o/ecgd.r.o $o/alarmd.r.o $o/beatnet.r.o $o/gatewayd.r.o $o/qrsd1.r.o $o/qrsd2.r.o $o/qrsd3.r.o $o/qrsd4.r.o -lm -lsocket
# faultd is the same separate process in both builds
cp build/qnx/faultd build/qnx-mono/faultd
ls -la build/qnx-mono
