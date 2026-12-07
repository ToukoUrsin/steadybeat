# Evidence from the QNX target

## qnx-detector/
The beat detector and classifier (`target/sbdetect`, same code as `qrsd` + `beatnet`) run **on QNX SDP 8.0 x86_64 in QEMU** over all 48 MIT-BIH records stored on the image's data partition.

- `boot-console.txt`: the start of the QNX serial console for that run (SLM bringing up the system and the Steadybeat components).
- `sbdetect-qnx.txt`: every detected beat, one line each: `record sample searchback class`, and an `END record beats samples` line per record. The same program built for the host produces byte-identical output.
- `qrs-all.json`, `qrs-ds1.json`, `qrs-ds2.json`: detection scored against the reference annotations by `tools/eval_qrs.py` (150 ms match window).
- `class-ds2.json`: classification of the DS2 records (inter-patient split of de Chazal et al. 2004) by `tools/eval_class.py`.

## campaigns/
Fault-injection campaigns (`tools/run_campaign.sh`): a fresh QNX boot in QEMU (with KVM for every run in this folder), a random fault every 4 s (SIGSEGV, SIGKILL, or a hang that only the alarmd watchdog can catch) for 30 minutes, then every beat compared with an uninterrupted replay of the same recording on the host (`target/sbreplay`).

- `*/campaign.json`: faults, acknowledgements, per-bed comparison, alarms and their latencies, final status of every process.
- `*/serial.log`: the full QNX console: every SLM restart (`slm: Component 'sb-...' terminated by uncaught signal N`) and every resume.

These measure our own software. Nothing here is a performance measurement of QNX.

## realtime/
Pipeline timing under the freeze, flood and thread-storm faults, traced by our own processes (`RT_TRACE=1`, `target/common/sbtrace.h`), on four builds of the same tree: Steadybeat's priorities with and without gatewayd's CPU budget (`NO_SPORADIC=1`), and every process at gatewayd's priority (`FLAT_PRIO=1`; faultd still handles its watchdog tick at 15 and heartbeat pulses at 16, as in every build) with and without that budget. `runs/`: 126 runs on QEMU/KVM (campaigns c1-c4, priorities vs flat); `budget/`: 50 runs (c5-c7, the budget with and without the priorities, each pair side by side); `sweep/` and `sweep-budget/`: 40 runs over 1 to 64 spinning threads; `hang/`: the ECG stream to the page while alarmd hangs (`tools/rt_hangcheck.py`), on the normal image and on an earlier build's, before the 250 ms message timeouts. `tools/rt_summary.py` makes each summary.json. See realtime/README.md.
