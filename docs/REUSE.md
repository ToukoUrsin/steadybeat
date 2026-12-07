# What a monitor team can reuse from Steadybeat

For the software team of a patient-monitor maker, and the biomedical engineers who test its builds. Steadybeat is a research demo, not a certified product. What it gives you is a working QNX 8.0 layout for a monitor that must not stop, the code for each piece, and the tests that show the pieces hold apart. You keep the layout and replace the medical parts.

Line counts are `wc -l` of the files as they are in this repo. Paths are relative to the repo root.

## The pieces

| Piece | Files (lines) | QNX mechanism it relies on | What you replace |
|---|---|---|---|
| **ECG resource manager** (`ecgd`, publishes `/dev/ecg/1`..`4`) | [target/ecgd/ecgd.c](../target/ecgd/ecgd.c) (418); `io_read` and `io_devctl` are lines 216-305. Message and devctl contract: [target/common/steadybeat.h](../target/common/steadybeat.h) (252) | `resmgr_attach`, `iofunc_attr_init`, `io_read`/`io_devctl` handlers, `pulse_attach` + `timer_create` for the acquisition tick, `shm_open`/`mmap` for the sample ring, `SCHED_FIFO` | `front_end_sample()` and the record loading (`map_record()`, `load_record()`): they replay a recording. Your driver talks to your front-end. Keep the rule that the file offset is the absolute sample index and `SB_DCMD_SEEK` moves it. |
| **SLM configuration** | [image/snippets/slm.custom](../image/snippets/slm.custom) (93), [slm.builtin](../image/snippets/slm.builtin) (143, trimmed for a 128 MB target), [ifs_start.~30.builtin](../image/snippets/ifs_start.~30.builtin) (7), [image/build.sh](../image/build.sh) (77) | SLM: `<SLM:repair>restart`, `<SLM:depend state="stateless">`, `<SLM:waitfor wait="pathname">`; `slm -R 600/min` (default 2); `mkqnximage --type=qemu` | Component names, arguments and the board's built-in services. The 600-a-minute restart limit was set so fault campaigns cannot exhaust it; set your own. |
| **Checkpoint and resume** | [target/common/pipeline.c](../target/common/pipeline.c) (79) + [pipeline.h](../target/common/pipeline.h) (31); `sb_checkpoint_t` in steadybeat.h; `resume()` in [target/qrsd/qrsd.c](../target/qrsd/qrsd.c) (lines 121-161 of 280); in [target/alarmd/alarmd.c](../target/alarmd/alarmd.c) (458): the double-buffered store in `on_update()` (lines 186-189), `SB_MSG_RESUME` and `breaker()` (lines 313-332) | `MsgSend`/`MsgReply` to a `name_attach` server; the store lives in POSIX shared memory (`/steadybeat-alarm`); the reader seeks the resource manager with `devctl(SB_DCMD_SEEK)`. Generation numbers: ecgd bumps `gen` when a bed's source changes (ecgd.c line 159); a checkpoint from another generation is not resumed (qrsd.c line 140). | The detector state inside the checkpoint (`qrs_t`, `beatfeat_t`). It must hold all of your detector's state, or the resumed beats will differ. Keep the double buffer, `gen` and the crash-loop breaker. |
| **Watchdog with the kernel check** (`faultd`) | [target/faultd/faultd.c](../target/faultd/faultd.c) (369): `runnable()` lines 94-117, `watch_servers()` lines 178-209; heartbeat `sb_hello()` in [target/common/sbclient.c](../target/common/sbclient.c) (177; lines 87-130) | `devctl(DCMD_PROC_TIDSTATUS)` on `/proc/PID/as`: each thread's state (READY, RUNNING, SEND, REPLY are spared) and `sutime` (CPU time). Silent and using more than a quarter of the CPU: spinning, killed after 2 s. Silent and blocked on anything else: stuck, killed after 3 s. After the first hello, which is a message, each heartbeat is a pulse (`MsgSendPulse`, priority 16) and never waits for faultd; faultd's own 500 ms timer pulse runs at a fixed priority 15. | Remove the demo's fault injector from faultd (the SIGSEGV, SIGKILL and hang modes of `crash()`, `ecgctl()`, the clock warp); keep the watchdog, including `crash()`'s watchdog mode, which alarmd uses for hung detectors. Set the 2 s, 3 s and 10 s limits from your own hazard analysis. |
| **Least-privilege network process** (`gatewayd`) | [target/gatewayd/gatewayd.c](../target/gatewayd/gatewayd.c) (1,008): memory limit and privilege drop lines 920-930, `probe()` lines 470-517; memory limit and map in sbclient.c (`sb_limit_memory()`, `sb_maps()`) | `setuid`/`setgid` to uid 101, then `procmgr_ability(0, PROCMGR_ADN_ROOT \| PROCMGR_ADN_NONROOT \| PROCMGR_AOP_DENY \| PROCMGR_AOP_LOCK \| PROCMGR_AID_EOL)`; `RLIMIT_AS` at what it maps plus 16 MB; `DCMD_PROC_MAPINFO` to report what it can write | The JSON protocol to the web page: your gateway speaks your network protocol. Delete the blocks marked `PLANTED DEFECT`. Keep `probe()` as a start-up self-test if you want the proof in your logs. |
| **CPU budget and bounded waits** (`gatewayd`) | gatewayd.c block "Scheduling" (lines 89-175) and block "Couriers" (lines 176-412); `sb_send_timeout()` in sbclient.c (lines 55-77) | `SCHED_SPORADIC` on every thread (4 ms per 40 ms; find workers 1 ms per 200 ms; low priority 2); `TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND \| _NTO_TIMEOUT_REPLY, ...)` armed right before `MsgSend`, 250 ms | The budgets: measure your gateway's real load first. |
| **Recall-replay harness** | [tools/recall_one.sh](../tools/recall_one.sh) (24), [recall_trial.py](../tools/recall_trial.py) (273), [recall_summary.py](../tools/recall_summary.py) (89), [fda_recalls.py](../tools/fda_recalls.py) (39), [make_twin.py](../tools/make_twin.py) (114); reference replay [target/sbreplay/sbreplay.c](../target/sbreplay/sbreplay.c) (58); one-process baseline [target/stationd/stationd.c](../target/stationd/stationd.c) (102), [tools/build_mono.sh](../tools/build_mono.sh) (36), [image/mono/slm.custom](../image/mono/slm.custom) (21) | A fresh `mkqnximage` image booted per run; faults arrive through the network port, the way the recalled failures did | The five fault classes (flood, rollover, freeze, scribble, loop): pick the ones from your own complaint and recall history. The reference: your detector run uninterrupted on the host. |
| **Fault campaign and timing runs** | [tools/run_campaign.sh](../tools/run_campaign.sh) (21), [campaign.py](../tools/campaign.py) (191), [compare_pos.py](../tools/compare_pos.py) (51); timing: [tools/rt_one.sh](../tools/rt_one.sh) (30), [rt_campaign.sh](../tools/rt_campaign.sh) (24), [rt_trial.py](../tools/rt_trial.py) (214), [rt_summary.py](../tools/rt_summary.py) (350), [rt_hangcheck.py](../tools/rt_hangcheck.py) (136), trace ring [target/common/sbtrace.h](../target/common/sbtrace.h) (107) | Real signals (SIGSEGV, SIGKILL, a hang) sent by faultd, SLM restarts, `CLOCK_MONOTONIC` timestamps in a shared-memory trace ring | The beat comparison: score your own outputs against your own uninterrupted run. |

What stays yours entirely: the detector ([target/common/qrs.c](../target/common/qrs.c) 232 + qrs.h 86), the classifier (beatfeat.c 104 + beatfeat.h 42, beatnet.c 36 + beatnet.h 17 + weights) and the alarm rules (`beat_rules()`, `on_update()` in alarmd.c).

## Segregation evidence (IEC 62304 §5.3.5)

IEC 62304 clause 5.3.5 (a class C requirement) asks the manufacturer to identify the segregation between software items that is "necessary for RISK CONTROL" and to state how it makes sure that segregation is effective. (Wording checked against public quotations of the 2015 consolidated edition 1.1; check it against your own copy of the standard.) This table is the form such a statement can take. It is a starting point for your architecture document, not a claim of compliance.

| Software item | Process | Privileges | Memory it can write | Measured result |
|---|---|---|---|---|
| ECG acquisition | `ecgd` | root (started by SLM; not narrowed here), `SCHED_FIFO` 30 | Its own, plus the sample rings (`/steadybeat-ecg`, mode 0600). Recordings are mapped read-only after loading. Size not measured. | 159 ecgd faults (82 SIGKILL, 77 SIGSEGV) in 2 runs of 30 min: 0 ECG samples lost, all 20,427 beats identical to an uninterrupted replay ([s51](../evidence/campaigns/s51/), [s52](../evidence/campaigns/s52/)) |
| Beat detection, one per bed | `qrsd` x4 | root, `SCHED_FIFO` 25 | Its own only; `/dev/ecg/N` is opened read-only. Size not measured. | 520 qrsd faults (166 hang, 186 SIGKILL, 168 SIGSEGV) in the same runs, same result. The crash-loop replay on one bed: 0.0 bed-s blind, 1.7 beats missed per run, on that bed ([evidence/recalls/](../evidence/recalls/)) |
| Beat classification | `beatnet` | root, `SCHED_RR` 20 | Its own only (stateless). Size not measured. | 171 beatnet faults (90 SIGKILL, 81 SIGSEGV), same result ([s51](../evidence/campaigns/s51/), [s52](../evidence/campaigns/s52/)) |
| Alarm engine | `alarmd` | root, `SCHED_FIFO` 28 | Its own, plus alarm state and checkpoints (`/steadybeat-alarm`, mode 0600). Size not measured. | 259 alarmd faults (98 hang, 70 SIGKILL, 91 SIGSEGV), same result; slowest of 46 alarms 2,509 ms. Hung 5 times with a page connected: the ECG kept reaching the page, longest gap 0.46 s ([evidence/realtime/hang/](../evidence/realtime/hang/)) |
| Watchdog (and, in the demo, fault injector) | `faultd` | root; the only process that sends signals | Its own only. Size not measured. | Not faulted itself: the campaigns use it to inject. Its watchdog replaced alarmd after each of the 98 alarmd hangs (98 `faultd: watchdog alarmd` lines in the two console logs) and never had to replace the network process, which the faults starved but did not stop ([s51](../evidence/campaigns/s51/), [s52](../evidence/campaigns/s52/)) |
| Network gateway | `gatewayd` | uid 101, every ability denied and locked; `SCHED_SPORADIC` 4 ms per 40 ms at priority 10; memory limit: what it maps + 16 MB | **744 KB, 0 KB of it shared** (kernel map, `DCMD_PROC_MAPINFO`). The same code as one process: 5,812 KB, 380 KB of it ECG rings and alarm state ([summary.json](../evidence/recalls/summary.json) `writable_kb`) | 40 recall replays (flood, rollover, freeze, scribble; 10 each): 0.0 bed-s blind, 0 beats missed; scribble harmed 0 of 10 runs (one process: 7 of 10). SIGKILL to alarmd EPERM, open `/dev/ecg/1` for writing EACCES, `fork()` EPERM. Thread storm: 0 of 11,193 detector updates missed the 200 ms deadline ([evidence/recalls/](../evidence/recalls/), [evidence/realtime/](../evidence/realtime/)) |

Gaps a product must close: every process but gatewayd runs as root, so the address-space boundary stops stray writes but not code that opens another process's shared memory on purpose; give each its own uid and drop abilities the same way. faultd is not tested by the campaigns. Writable memory is measured only for gatewayd; `probe()` can measure the others the same way.

## Moving a one-process monitor to this layout

The repo already holds both layouts of the same code. [tools/build_mono.sh](../tools/build_mono.sh) compiles each component with its `main()` renamed and links all of them into one process, [target/stationd/stationd.c](../target/stationd/stationd.c) (102 lines). Going from your monolith to processes is that build run backwards. The steps, in the order that keeps the system working after each one:

1. **Write the contract.** Every message, the checkpoint struct and the devctl codes in one header: [target/common/steadybeat.h](../target/common/steadybeat.h) (252 lines).
2. **Move acquisition into a resource manager** with its state in shared memory: [target/ecgd/ecgd.c](../target/ecgd/ecgd.c) (418). [docs/CODELAB.md](CODELAB.md) walks through it.
3. **Make every client reconnect** after a server restart: `sb_connect()` and `sb_send()` in [target/common/sbclient.c](../target/common/sbclient.c) (`name_open` + `MsgSend`, one retry).
4. **Checkpoint the detector with each update** and resume from it: pipeline.c/.h (110), `resume()` in qrsd.c, the store and breaker in alarmd.c.
5. **Hand restarts to SLM**: [image/snippets/](../image/snippets/) (243 lines in three files).
6. **Add the watchdog** with the kernel thread-state and CPU-time check: `runnable()` and `watch_servers()` in faultd.c.
7. **Fence off the network process**: uid, `procmgr_ability`, memory limit, `SCHED_SPORADIC`, couriers with `TimerTimeout` (gatewayd.c).
8. **Set priorities**: `sb_sched()` in [target/common/sbtrace.h](../target/common/sbtrace.h): ecgd FIFO 30, alarmd FIFO 28, detectors FIFO 25, beatnet RR 20, gatewayd 10.
9. **Keep the one-process build as your baseline and measure both** with the recall harness and the campaign (`MONO=1 image/build.sh`).

What it took here, from `git log` (52 commits, 2026-12-03 to 2026-12-07). Built by one person with AI agents, so read these as this repo's history, not as an estimate for your team.

| Component | Lines now | Commits | First and last commit |
|---|---|---|---|
| ecgd | 418 | 6 | 2026-12-03, 2026-12-06 |
| qrsd | 280 | 8 | 2026-12-03, 2026-12-06 |
| alarmd | 458 | 13 | 2026-12-03, 2026-12-07 |
| beatnet server | 65 | 3 | 2026-12-03, 2026-12-06 |
| faultd | 369 | 12 | 2026-12-03, 2026-12-07 |
| gatewayd | 1,008 | 11 | 2026-12-03, 2026-12-07 |
| target/common (contract, client, checkpoint, detector, classifier) | 1,191 | 9 | 2026-12-03, 2026-12-07 |
| stationd (one-process build) | 102 | 2 | 2026-12-06, 2026-12-07 |
| image/snippets (SLM) | 243 | 2 | 2026-12-03, 2026-12-03 |
| recall harness (recall_one.sh, recall_trial.py) | 297 | 1 and 3 | 2026-12-06 |

Single commits that match the steps above (lines added and removed in target/, image/ and tools/):

- `4b86760` (2026-12-03): the first version of all six QNX programs, the image and the fault campaign, +2,323.
- `efa5295` (2026-12-03): faultd's watchdog for alarmd and ecgd with the kernel check, +40 -1.
- `89b9e07` (2026-12-06): the planted recall defects, the crash-loop breaker and the one-process build, +817 -38.
- `8ca2438` (2026-12-07): spin detection from kernel CPU time, +24 -9.
- `5c20cc4` (2026-12-07): `SCHED_SPORADIC` on every gatewayd thread and the `TimerTimeout` couriers, +480 -24.
- `dca12ff` (2026-12-07): heartbeats to faultd as pulses, faultd's timer pulse at a fixed priority, and gatewayd reporting a hung alarmd only when the kernel shows alarmd holding its request, +219 -32.
