#!/bin/bash
# The real-time campaign: both measurement builds x {control, freeze, flood} x seeds, at most
# JOBS QEMU at once; the two builds with the same class and seed are started side by side, so
# whatever else the host is doing at that moment hits both.
#   tools/rt_campaign.sh PRIO_IMAGE_DIR FLAT_IMAGE_DIR OUTDIR [FAULT_SEEDS] [CONTROL_SEEDS] [JOBS]
# PRIO_IMAGE_DIR: RT_TRACE=1 image/build.sh output; FLAT_IMAGE_DIR: RT_TRACE=1 FLAT_PRIO=1.
# Seeds are ranges for seq: "8" is 1..8, "9 16" is 9..16 (quote it). FAULTS (default "freeze flood")
# and CONTROLS (default "control"; also "control-busy") choose the classes run with each; FAULTS="storm"
# is the thread storm, and RT_OPTS passes rt_trial.py options to every trial (e.g. RT_OPTS="--threads 32").
# A_NAME and B_NAME (default prio and flat) label the two image directories' runs, for pairs of other
# builds (image/build.sh: NO_SPORADIC=1 is prio-nosp, FLAT_PRIO=1 flat-sp, FLAT_PRIO=1 NO_SPORADIC=1 flat).
set -u
prio="$1"; flat="$2"; out="$3"; seeds="${4:-8}"; cseeds="${5:-5}"; jobs="${6:-4}"
an="${A_NAME:-prio}"; bn="${B_NAME:-flat}"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$out"
{
  for s in $(seq $seeds); do
    for c in ${FAULTS:-freeze flood}; do echo "$prio $an $c $s"; echo "$flat $bn $c $s"; done
  done
  for s in $(seq $cseeds); do
    for c in ${CONTROLS:-control}; do echo "$prio $an $c $s"; echo "$flat $bn $c $s"; done
  done
} | RT_OPTS="${RT_OPTS:-}" xargs -P "$jobs" -L 1 bash -c '"$0"/rt_one.sh "$1" "$2" "$3" "$4" "'"$out"'" $RT_OPTS' "$here" | tee -a "$out/campaign.log"
