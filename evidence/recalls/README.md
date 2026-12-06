# Recall replays

`runs/`: one directory per run, named build-class-seed. Each holds `trial.json` (alarmd's per-bed counters before and after, blind time, beats compared with an uninterrupted replay and with the MIT-BIH annotations, restarts, the writable memory of the internet-facing process from `DCMD_PROC_MAPINFO`) and the QNX console log.

`summary.json`: `tools/recall_summary.py runs`: per build and fault class, mean, 95% bootstrap interval, min and max of each measure, and the paired one-process minus nine-process difference.

Builds: `micro` is the normal image (9 processes); `mono` is `MONO=1 image/build.sh` (stationd: the same code, one process, one thread per component, same checkpoints, same SLM, same memory headroom). Runs: tools/recall_trial.py on QNX SDP 8.0 in QEMU with KVM, 10 runs per fault class and build plus 5 no-fault controls each.
