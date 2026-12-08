# Steadybeat

**A four-bed ECG central station on QNX 8.0 that replays the kinds of software fault behind real FDA patient-monitor recalls against itself, live: only the failed process restarts, and the beat detectors resume from their checkpoints.**

Live demo: https://hk-qnx.fly.dev (QNX SDP 8.0 x86_64 running in QEMU; press SIGSEGV, SIGKILL or Hang on any process and watch it come back)

Built by AI agents (Claude), run by Touko Ursin.

Video (2 min): https://youtu.be/3_qOf7-0vBw

![The live station: four beds, the Break it buttons, the event feed](docs/screenshot.png)

> Not a medical device. A research demo whose alarm rules are modelled on IEC 60601-2-27. It has not been tested or certified against that standard.

## The problem

A bedside or central-station ECG monitor is software that must not stop. If the beat detector crashes, a patient on the ward can go into ventricular tachycardia with nobody alerted. In a monolithic monitor one bad pointer in any part (the display, the network stack, the classifier) can take the whole thing down. This is the case a microkernel was made for: put every part in its own address space, let the OS restart the part that failed, and design the parts so that a restart loses nothing.

Steadybeat is that design, built on QNX 8.0 and tested by crashing it hundreds of times.

## Who it is for

- **Teams building patient monitors and other devices that must not stop.** IEC 62304 lets a manufacturer argue that a failure in one software item cannot affect another only if the items are really segregated. Separate QNX processes with their own address spaces, supervised by SLM, are that segregation; Steadybeat is a working, measured template for it: a driver that survives its own restart, clients that resume from a checkpoint, a watchdog, and a network process with no power over the rest.
- **Anyone learning QNX.** [docs/CODELAB.md](docs/CODELAB.md) walks through writing the crash-proof driver and client step by step, and the live page lets you break each process and read the console while QNX recovers it.
- **Reviewers who want proof, not a slide.** Every claim on the page is a measurement you can rerun (see below).

**For a monitor maker's software team:** [docs/REUSE.md](docs/REUSE.md) lists what to take from this repo (the `/dev/ecg` resource manager, the SLM configuration, the checkpoint protocol, the watchdog, the locked-down network process, the test harnesses), with files, line counts, the QNX calls each relies on and what you replace. It also has a segregation table for IEC 62304 §5.3.5 and the steps for moving a one-process monitor to this layout.

## What it does

Four beds each play back a real ECG recording from the MIT-BIH Arrhythmia Database in real time, at 360 Hz. Six QNX programs, run as nine processes (one `qrsd` per bed), turn the signal into beats, beat labels and alarms:

| Process | Job | QNX features it uses |
|---|---|---|
| `ecgd` | ECG "driver": publishes `/dev/ecg/1`..`/dev/ecg/4` | resource manager (`resmgr_attach`, `io_read`, `io_devctl`), timer pulses, `SCHED_FIFO`, sample ring in POSIX shared memory |
| `qrsd` x4 | one beat detector per bed (streaming Pan-Tompkins-style QRS detector) | reads `/dev/ecg/N`, `MsgSend` to beatnet and alarmd, checkpoint and resume |
| `beatnet` | beat classifier (small neural network, AAMI classes N/S/V/F/Q) | `name_attach` server, `MsgReceive`/`MsgReply` |
| `alarmd` | alarm engine: heart rate, BRADY, TACHY, V-TACH, ASYSTOLE, technical alarms, watchdog | `name_attach` server, state in shared memory, 200 ms timer |
| `faultd` | fault injector, process registry, watchdog for alarmd and ecgd | sends real signals; tracks pids that SLM restarts; timer pulse; thread states from `/proc` |
| `gatewayd` | the only process on the network: streams JSON to the web page | runs as uid 101 with every `procmgr_ability` denied and locked; every thread `SCHED_SPORADIC` with a CPU budget; sends to alarmd and faultd with a 250 ms kernel timeout (`TimerTimeout`) |

All of them are started and supervised by QNX's System Launch and Monitor (SLM, [image/snippets/slm.custom](image/snippets/slm.custom)). When one dies, SLM starts a new one.

### Alarm rules

Simplified from the alarm categories of IEC 60601-2-27; the thresholds are common monitor defaults, not a certified implementation ([target/alarmd/alarmd.c](target/alarmd/alarmd.c), `beat_rules()` and `on_update()`).

| Alarm | Raised when | Cleared when |
|---|---|---|
| ASYSTOLE | no QRS for 4 s while the lead is on | a new QRS, or the lead comes off |
| V-TACH | 4 V beats in a row faster than 100 bpm (the alarm shows the run's rate) | 8 non-V beats in a row, 10 s without such a run, or the lead comes off |
| BRADY | heart rate (mean of the last 8 RR intervals) below 50 bpm | 55 bpm or more and on for at least 10 s, or the lead comes off |
| TACHY | heart rate above 140 bpm | 130 bpm or less and on for at least 10 s, or the lead comes off |
| LEAD OFF (technical) | the signal has been flat for 1 s | the signal moves again, measured over at least 1 s of the current detector |
| CLASSIFIER DOWN (technical) | the beat classifier (beatnet) did not answer for a beat; the detector labels that beat `?` after waiting | beatnet answers again |
| DETECTOR DOWN (technical) | a detector has not reported for 1.5 s | it reports again (faultd has killed it and SLM restarted it) |
| SIGNAL DOWN (technical) | the detector reports, but no new samples have reached it for 2 s | new samples arrive |

### Why a restart loses nothing

- **ecgd** keeps its sample ring and sample clock in a shared memory object, not in the process. A new ecgd maps the same ring and back-fills the gap from the simulated front-end's 30 s DMA ring. Samples older than that are really gone: ecgd counts them, zeroes them and logs the range (`ecgd: bed N lost samples A-B`); the page shows the count per bed as "Samples lost". The recordings themselves are also kept in shared memory objects (`/steadybeat-rec-NAME`), so a restarted ecgd does not reread them from disk.
- **qrsd** sends alarmd a checkpoint of its complete detector state with every update. A restarted qrsd asks alarmd for the last checkpoint (`SB_MSG_RESUME`), seeks `/dev/ecg/N` back to that sample (`SB_DCMD_SEEK`) and re-reads the samples it missed. The beats it then produces are the same beats, with the same numbers, as an uninterrupted run.
- **beatnet** is stateless. While it is down, qrsd holds each beat for up to 3 s and retries; after that the beat is reported as unclassified ('?') rather than lost.
- **alarmd** keeps active alarms, beat history and checkpoints in shared memory and picks them up again on restart.
- **A hung detector** is caught by alarmd's watchdog: no update for 1.5 s raises DETECTOR DOWN and asks faultd to SIGKILL it, so SLM restarts it. Before killing, faultd asks the QNX kernel for the state of every thread of that process (`DCMD_PROC_TIDSTATUS` on `/proc/PID/as`). A detector that is only waiting for CPU or blocked on a server that is itself restarting (READY, RUNNING, SEND or REPLY) is spared for up to 10 s; only a really stuck one is killed. On a slow machine this is the difference between one restart and a cascade of needless ones.
- **A hung alarmd, ecgd or gatewayd** is caught by faultd's own watchdog: each says hello to faultd once a second (after the first hello, a pulse, which never waits for faultd), and after 3 s of silence faultd applies the same kernel check and kills it. It also reads each thread's CPU time from the kernel: a silent process that used more than a quarter of the CPU since it went quiet is spinning in a loop, not waiting, and is killed after 2 s. One that is only waiting for the CPU or for another process uses none and is spared. The page has a Hang button for alarmd: the detectors wait on it, SLM starts a new one about 3 s later, and the new one picks up the shared-memory state with no beat missing. gatewayd stops waiting for it after 250 ms, so the ECG on the page keeps moving in the meantime.

### The internet-facing process cannot hurt a patient

`gatewayd` drops to uid 101 and calls `procmgr_ability()` to deny and lock every ability before it touches the network. On every client connection it then tries, on purpose, to SIGKILL alarmd, to open `/dev/ecg/1` for writing and to `fork()`. All three are refused (EPERM, EACCES, EPERM), and the result is shown live on the page. The first two would fail for any ordinary user; `fork()` is allowed to every user and fails only because gatewayd locked away its spawn ability ([target/gatewayd/gatewayd.c](target/gatewayd/gatewayd.c), `probe()`). What the page can still do, it asks `faultd` for, and `faultd` accepts only the demo's faults and patient controls. A product image would leave `faultd` out, and with it the only path from the network to a signal.

gatewayd cannot hog the CPU or get stuck waiting on the others either. Every one of its threads runs under `SCHED_SPORADIC` at its normal priority with a CPU budget: the main loop and its two courier threads get 4 ms per 40 ms, each `find` worker 1 ms per 200 ms. A thread that has used up its budget drops to priority 2, below every Steadybeat process, until the budget comes back. And gatewayd never sends to alarmd or faultd from its main loop: a courier thread does, with a 250 ms kernel timeout (`TimerTimeout`), and the main loop waits for it no longer than that. A request alarmd has taken but not yet answered counts as alarmd not answering only after 2 s, and only while the kernel shows alarmd still holding it: a late reply is not a missing one. So a hung alarmd no longer stops the ECG stream to the page ([target/gatewayd/gatewayd.c](target/gatewayd/gatewayd.c), blocks "Scheduling" and "Couriers"; measured below).

## Replay a real recall

The case for a microkernel here is not hypothetical. The FDA's recall database lists patient monitors and central stations whose software froze, restarted or silenced a monitor, a display or a whole central station. In the FDA's words: GE Dash 4000 monitors "may simultaneously restart ... if ... a network overload occurs for a prolonged time"; a Mindray Panorama central station "may ... spontaneously restart. This may occur after about 49 days of continuous operation. On restart, monitoring will be lost for about 2.5 minutes"; a Mindray BeneVision DMS "may intermittently freeze and require a manual reboot"; on Dräger's Infinity Acute Care System "cybersecurity vulnerabilities may cause device to reboot, lose alarm functionality"; Philips IntelliVue Information Center iX stations "will enter a reboot loop". [web/recalls.json](web/recalls.json) holds 14 such recalls with the FDA's full text and a link to each FDA record; [tools/fda_recalls.py](tools/fda_recalls.py) fetches them from the openFDA API.

Steadybeat replays each kind of fault against itself, live on the page (press **Replay on QNX** on a card) and in a measured campaign. The defects are planted on purpose and marked `PLANTED DEFECT` in the source:

| Fault (FDA recalls) | Planted in | What happens |
|---|---|---|
| flood: network overload, memory exhaustion (5) | `gatewayd` | it keeps a 64 KB copy of every request it cannot parse and never frees it; the replay sends 400 malformed requests, more than it takes: after a couple of hundred, gatewayd has used up its memory limit (what it maps at start + 16 MB, the same headroom in both builds) and it crashes |
| rollover: a 32-bit millisecond clock wraps after 49.7 days (3) | `gatewayd` | its uptime clock is set to 3 s before the wrap; an assert that does not allow for the wrap aborts it |
| freeze (2) | `gatewayd` | its JSON parser loops forever on a `\u` escape; faultd hears no heartbeat, sees from the kernel's CPU-time count that it is spinning, and kills it after 2 s |
| scribble: memory corruption, an exploited network process (2) | `gatewayd` | a fault model, not an exploit: 1,000 random 8-byte writes into every writable mapping of the process |
| loop: crash loop from saved state (2) | `qrsd` (one bed) | its 32-bit monitoring clock is part of the checkpoint it resumes from; set to 3 s before the wrap, it aborts, resumes the same clock, aborts again |

**The fair baseline** is the same code built as one process ([target/stationd/stationd.c](target/stationd/stationd.c), `MONO=1 image/build.sh`): every component becomes a thread of one process, with the same checkpoints in shared memory, started and restarted by the same SLM, with the same 16 MB memory headroom. Only faultd, the fault injector and watchdog, stays a separate process. Nothing else differs.

**Measured** (10 runs per fault and build, different seeds, QNX 8.0 in QEMU with KVM; [evidence/recalls/](evidence/recalls/)): 20 s of monitoring, the fault, then 45 s. *Blind*: time the alarm engine got no update from a bed's detector for more than 0.5 s (normally one arrives every 0.4 s), summed over the 4 beds. *Missed*: MIT-BIH reference beats (the cardiologists' annotations, not this build's output) with no detected beat within 150 ms, from the fault to the end of the run.

| Fault (mean per run) | 9 processes: blind bed-s | missed | labelled differently | 1 process: blind bed-s | missed | labelled differently | station restarts |
|---|---|---|---|---|---|---|---|
| flood (400 requests) | 0.0 | 0.0 | 0.0 | 4.8 | 0.0 | 0.0 | 1.0 |
| rollover (gatewayd) | 0.0 | 0.0 | 0.0 | 4.8 | 0.0 | 0.0 | 1.0 |
| freeze (gatewayd) | 0.0 | 0.0 | 0.0 | 5.0 | 0.0 | 0.0 | 1.0 |
| scribble (1,000 writes) | 0.0 | 0.0 | 0.0 | 1.9 | 11.6 | 1.0 | 0.4 |
| loop (one bed) | 0.0 | 1.7 | 4.7 | 12.5 | 5.8 | 5.0 | 3.0 |
| no fault (5 runs each) | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0 |

*Labelled differently*: beat class differs from an uninterrupted replay of the same recording.

A third build, **one process without checkpoint resume** (`MONO=1 NO_RESUME=1`, a plain monolith; same 55 runs, [evidence/recalls/README.md](evidence/recalls/README.md)): every flood, rollover and freeze restarts the station as above, and the detectors then start fresh, so each restart costs 6 to 12 missed beats and 16 to 19 relabelled ones (mean per fault class): 551 of 11,401 beats missed over the 50 fault runs (nine processes: 17). Its blind time is lower than the checkpointed one-process build's (217.7 vs 290.9 bed-s) because without resume the crash loop does not repeat.

What the numbers say, and what they do not:
- With one process, a fault in the network code restarts the ECG driver, the four detectors, the classifier and the alarm engine with it: every bed goes without a detector for about a second each time. The restart is fast and loses no beats because of this project's own checkpoints, which the one-process build also has. A monitor without them would lose much more (see the counterfactual below).
- Memory corruption is the worst case for one process: it harmed 7 of 10 runs. 4 crashed the whole station. In 2 there was no crash and no gap in the detectors' updates, yet one bed's detector silently stopped finding beats for the rest of the run: in one, 49 beats were missed and no alarm at all was raised; in the other, 67 were missed, the alarm engine raised a false ASYSTOLE, and that bed's TACHY and V-TACH alarms never came. In 1 run 6 beats were labelled differently and nothing told anyone. The plain monolith (the third build above) was harmed in 6 of 10: 2 station crashes (one of them cost 22 beats and raised DETECTOR DOWN after a bed went 12.3 s without an update); one run in which two beds' detectors stopped finding beats (66 and 49 missed, a false ASYSTOLE on each, and on one TACHY and V-TACH never came); and 3 runs in which 3 beats each were labelled differently, with no crash. Corruption is random, so what it hits varies between campaigns. In the nine-process build the network process can write 744 KB, all of it its own (from QNX's own map of the process, `DCMD_PROC_MAPINFO`), and no run changed a beat; in the one-process build the same code can write 5,812 KB, 380 KB of it the ECG rings and alarm state.
- Separate processes do not fix a crash loop whose cause is in the saved state: the detector resumes the bad clock every time. What ends it is alarmd's crash-loop breaker: after 3 resumes within 30 s from the same few seconds of signal it refuses the checkpoint, and the detector starts fresh from the live signal, which costs that one bed a few beats (1.7 on average). With one process the same breaker trips, but every loop iteration restarts the whole station.
- The page itself is served by gatewayd, so a fault in gatewayd also pauses the data reaching the page, in both builds. Longest pause (mean per run, 9 processes vs 1 process): flood 0.0 vs 1.9 s, rollover 0.0 vs 2.0 s, freeze 2.2 vs 3.9 s, scribble 0.4 vs 0.7 s, loop 0.0 vs 3.9 s. A frozen gatewayd is replaced by faultd's watchdog after 2 s without a heartbeat; the beds inside QNX are monitored throughout in the nine-process build, and the page says so while it waits.

## Measured, not claimed

Every number below is produced by scripts in this repo and collected in [web/numbers.json](web/numbers.json). Every run was measured on images built from commit dca12ff, all builds from one tree; later commits change no file under target/ or image/. Logs are in [evidence/](evidence/). All of them measure our own software; none of them is a performance measurement of QNX.

| What | Result | Source |
|---|---|---|
| Replays of the faults behind 14 FDA patient-monitor recalls, 50 runs per build (see [Replay a real recall](#replay-a-real-recall)) | **0.0 bed-s without a working detector; 17 of 11,470 annotated beats missed**. The same code as one process, same checkpoints: 290.9 bed-s, 174 of 11,415 missed. As one process without our checkpoints (a plain monolith): 217.7 bed-s, 551 of 11,401 missed, 749 labelled differently | [evidence/recalls/](evidence/recalls/) |
| Patient data the internet-facing process can write | 0 KB (it can write 744 KB, all its own); one process: 5,812 KB, 380 KB of it ECG rings and alarm state | [evidence/recalls/summary.json](evidence/recalls/summary.json) |
| Beat detection on QNX, all 48 MIT-BIH records (109,494 annotated beats, 150 ms match window) | sensitivity 99.77%, positive predictivity 99.74% | [evidence/qnx-detector/qrs-all.json](evidence/qnx-detector/qrs-all.json) |
| Same, the 22 DS2 records only | sensitivity 99.78%, positive predictivity 99.75% | [qrs-ds2.json](evidence/qnx-detector/qrs-ds2.json) |
| Ventricular (V) beats, classifier trained on DS1, scored on DS2 | sensitivity 90.0%, positive predictivity 81.2% | [class-ds2.json](evidence/qnx-detector/class-ds2.json) |
| Supraventricular (S) beats, same split | sensitivity 33.3%, positive predictivity 30.8% (weak; no alarm uses S) | [class-ds2.json](evidence/qnx-detector/class-ds2.json) |
| Fusion (F) beats, same split | sensitivity 27.6%, positive predictivity 6.7% (weak: most F labels are given to normal beats; no alarm uses F) | [class-ds2.json](evidence/qnx-detector/class-ds2.json) `confusion` |
| Fault campaign on the final build: 2 fresh boots, 30 min each, a random SIGSEGV, SIGKILL or hang every 4 s, and a quarter of them joined 0.3 s later by a second fault on another process | **1,109 faults (223 paired); all 20,427 beats identical** to an uninterrupted replay (4 beds, the same 4 recordings in both runs): none missed, none labelled differently; 0 ECG samples lost. faultd's watchdog never had to replace the network process: starved by the faults, it was waiting, not spinning, and was spared. Faults are external signals, not memory corruption; the replayed front-end keeps a 30 s ring, so a driver back within that loses no samples by design | [evidence/campaigns/s51](evidence/campaigns/s51/), [s52](evidence/campaigns/s52/) |
| Counterfactual: 443 faults (seed 41, one at a time, 30 min, the final build) on detectors that restart fresh (`qrsd -n`) instead of resuming | **501 of 10,214 beats missed** and 631 labelled differently; the same 443 faults with resume: 0 missed, 0 different | [evidence/campaigns/cf41/](evidence/campaigns/cf41/) |
| Faults by target | alarmd hang 98, alarmd kill 70, alarmd segv 91, beatnet kill 90, beatnet segv 81, ecgd kill 82, ecgd segv 77, qrsd hang 166, qrsd kill 186, qrsd segv 168 | campaign.json `faults_by_kind` |
| Alarm delay while being crashed | slowest of 46 alarms: 2,509 ms from the triggering beat to the alarm (alarms wait while alarmd itself is hung, until faultd's watchdog replaces it) | campaign.json `alarm_latencies_ms` |
| Pipeline timing while the network process spins at 100% CPU (the freeze fault, 16 runs per build, 60 s each), timed by our own processes with CLOCK_MONOTONIC on QNX under KVM; the only change between builds is our own scheduling setup | **Detector cycle p99 0.17 ms** with Steadybeat's priorities (ecgd FIFO 30, alarmd FIFO 28, detectors FIFO 25, gatewayd 10 with its CPU budget) against **16.0 ms** with every process at gatewayd's priority (but for faultd's watchdog tick, 15, and the heartbeat pulses to faultd, 16) and no budget; newest sample to the alarm rules p99 3.0 vs 11.1 ms. No 200 ms deadline missed in either build: with one runaway process on one CPU, round-robin alone was enough; the priorities buy a tighter spread | [evidence/realtime/](evidence/realtime/) |
| Thread storm: 32 threads of the network process spin at once (a planted defect, 16 runs per build, 60 s each) | **0 of 11,193 detector updates missed the 200 ms deadline** with Steadybeat's priorities; with every process at gatewayd's priority (but for faultd's watchdog tick, 15, and the heartbeat pulses to faultd, 16) and no CPU budget **5,735 of 10,344** did (starved detectors ran fewer cycles). No detector was silent long enough for DETECTOR DOWN (1.5 s) in either build, but in the flat build the alarm rules went without a detector update for 1,076 of 3,989 bed-seconds (prio: 0). Newest sample to the alarm rules p99 3.0 ms vs 350.6 ms. No beat was lost in either build (6,736 each): a late detector catches up on the samples waiting in the driver's 30 s ring. The page plots one storm run of each build update by update (web/storm.json, tools/make_storm.py). Sweep (2 runs per count), flat build: no miss at 1 to 8 threads, 782 at 16; the prio build missed none at any count | [evidence/realtime/](evidence/realtime/) |
| CPU budget alone: the same thread storm with every process at gatewayd's priority (but for faultd's watchdog tick, 15, and the heartbeat pulses to faultd, 16), with and without gatewayd's SCHED_SPORADIC budget (16 runs per build, run side by side) | **0 of 11,161 detector updates missed** with the budget; without it 5,749 of 10,343 did; neither build raised DETECTOR DOWN. Newest sample to the alarm rules p99 4.8 ms vs 348.5 ms. Sweep of 4 to 64 spinning threads (2 runs per count): with the budget no miss at any count; without it, misses from 8 threads (1, then 805, 735 and 714 at 16, 32 and 64). With the priorities as well, the budget changes nothing measurable (4 runs each: 0 misses, detector cycle p99 0.09 ms with it, 0.10 ms without) | [evidence/realtime/budget/](evidence/realtime/budget/) |
| alarmd hung 5 times on the normal image with a page connected (tools/rt_hangcheck.py), against an earlier build, which had no send timeout | **The ECG kept reaching the page**: at least 16 messages per second (19.6 on average without a hang), longest gap 0.46 s; the earlier build: down to 0 per second, longest gap 3.24 s. Within 0.46 s of each hang the page was told the alarm state was stale, until faultd had replaced alarmd (2.74 to 3.99 s). gatewayd restarted in neither | [evidence/realtime/hang/](evidence/realtime/hang/) |
| Earlier runs (single faults, before the alarmd watchdog) | 886 faults; 20,426 of 20,426 beats identical | [evidence/campaigns/s41](evidence/campaigns/s41/), [s42](evidence/campaigns/s42/) |
| Least privilege (gatewayd, uid 101, abilities dropped) | SIGKILL to alarmd: EPERM; open /dev/ecg/1 for writing: EACCES; fork(): EPERM | campaign.json `probe`, live on the page |

## What QNX provides here

Each result depends on a QNX mechanism. Every comparison is with the same code on the same QNX, built another way; none is a measurement of QNX itself.

- **One address space per process** (the QNX process model): the network process can write 744 KB, all its own; memory corruption in it harmed 0 of 10 recall replays (one process: 7 of 10).
- **SLM** ([image/snippets/slm.custom](image/snippets/slm.custom), `slm -R 600/min`): restarts only the process that failed. 1,109 faults, all 20,427 beats identical.
- **Resource managers** (`resmgr_attach`, `io_read`, `io_devctl`): `/dev/ecg/N`, whose file offset is the sample index, so a restarted detector seeks back and rereads. 443 faults with resume: 0 beats missed; detectors that restart fresh: 501 of 10,214 missed.
- **`MsgSend`/`MsgReceive` with `name_attach`, and `TimerTimeout`**: clients reconnect to a restarted server; gatewayd waits at most 250 ms. alarmd hung 5 times: the ECG kept reaching the page, longest gap 0.46 s (3.24 s on an earlier build without the timeout).
- **`procmgr_ability`** (and uid 101): SIGKILL to alarmd EPERM, open `/dev/ecg/1` for writing EACCES, `fork()` EPERM.
- **`DCMD_PROC_MAPINFO`**: the kernel's map of the network process, the source of the 744 KB and 5,812 KB figures.
- **`DCMD_PROC_TIDSTATUS`** (thread states and CPU time): faultd kills a spinning gatewayd after 2 s and spares a process that is only waiting; in the campaign it never had to replace the network process.
- **`SCHED_FIFO` priorities**: thread storm, 0 of 11,193 detector updates missed the 200 ms deadline (every process at gatewayd's priority but for faultd's tick and heartbeat pulses, no budget: 5,735 of 10,344); freeze fault, detector cycle p99 0.17 ms vs 16.0 ms.
- **`SCHED_SPORADIC`**: the CPU budget alone, 0 of 11,161 missed (without it: 5,749 of 10,343).
- **`mkqnximage`**: one tree, three images (nine processes, one process, one process without resume); every run measured on images built from commit dca12ff.

## Where to see QNX doing the work (for reviewers)

- Resource manager: [target/ecgd/ecgd.c](target/ecgd/ecgd.c): `resmgr_attach` for each `/dev/ecg/N`, `io_read` (the file offset is the absolute sample index), `io_devctl` (INFO, SEEK, SET_RECORD, NOISE), `pulse_attach` + `timer_create` acquisition tick.
- Message passing: [target/common/sbclient.c](target/common/sbclient.c) (`name_open` + `MsgSend` with reconnect after a server restart), servers in [target/beatnet/beatnet_server.c](target/beatnet/beatnet_server.c), [target/alarmd/alarmd.c](target/alarmd/alarmd.c), [target/faultd/faultd.c](target/faultd/faultd.c). The message contract is [target/common/steadybeat.h](target/common/steadybeat.h).
- Checkpoint and resume: [target/qrsd/qrsd.c](target/qrsd/qrsd.c) and `SB_MSG_RESUME` in alarmd.
- SLM supervision and boot customisation: [image/snippets/](image/snippets/) (`slm.custom` with every component, `slm.builtin` trimmed for a 128 MB target, `ifs_start.~30.builtin` raising SLM's restart limit).
- Least privilege: `setuid` + `procmgr_ability` in [target/gatewayd/gatewayd.c](target/gatewayd/gatewayd.c).
- Output from the QNX target: [evidence/](evidence/) (detector run on QNX over all 48 records; fault-campaign console logs with SLM restart messages; [a shell session on the target](evidence/shell-session.txt) with `uname`, `pidin` and a detector killed by hand).

## Build and run

Tested with **QNX SDP 8.0** (QNX Everywhere, non-commercial licence), target **x86_64 in QEMU** (`mkqnximage --type=qemu`), toolchain **qcc** (`-Vgcc_ntox86_64`, GCC 12 from SDP 8.0), host Ubuntu 24.04.

```sh
# 1. ECG data: MIT-BIH Arrhythmia Database from PhysioNet, converted to .sbe files
pip install wfdb numpy
python3 tools/mitdb_convert.py MITDB_DIR data/sbe  # MITDB_DIR: PhysioNet mitdb 1.0.0, downloaded; writes data/sbe/*.sbe

# 2. QNX image (runs make qnx, stages binaries and records, calls mkqnximage)
source ~/qnx800/qnxsdp-env.sh
QNX_SDP=~/qnx800 ECG_DIR=data/sbe image/build.sh

# 3. Boot it. The console is on the socket; gatewayd is forwarded to localhost:7070
image/run-qemu.sh /tmp/steadybeat.sock 7070

# 4. Web station (Node 18+, no dependencies). It starts QEMU itself:
node server/server.js                               # http://localhost:8080
```

Host-side tools (no QNX needed): `make host` builds `sbdetect` (the same detector and classifier as on the target, for scoring) and `sbreplay` (the uninterrupted reference used by the fault campaign).

Reproduce the numbers:

```sh
tools/run_campaign.sh out/s1 30 4 1 data/sbe 0.25   # 30 min, a random fault every 4 s, 25% paired
python3 tools/eval_qrs.py ...                       # see the script headers for arguments
python3 tools/make_numbers.py EVAL_DIR web/numbers.json [--counterfactual CMP.json] out/*/campaign.json
# web/numbers.json as committed, from the evidence in this repo (make_numbers.py also reads evidence/realtime/budget/summary.json and the sweeps' summaries):
python3 tools/rt_summary.py evidence/realtime/runs --out evidence/realtime/summary.json
python3 tools/rt_summary.py evidence/realtime/budget --out evidence/realtime/budget/summary.json
python3 tools/make_numbers.py evidence/qnx-detector web/numbers.json --counterfactual evidence/campaigns/cf41/compare.json --recalls evidence/recalls/summary.json data/recalls.json --realtime evidence/realtime/summary.json --hang evidence/realtime/hang/hang-new.json evidence/realtime/hang/hang-old.json evidence/campaigns/s51/campaign.json evidence/campaigns/s52/campaign.json

# the counterfactual: same seed, detectors without checkpoint resume
NO_RESUME=1 QNX_SDP=... ECG_DIR=... image/build.sh && tools/run_campaign.sh out/nr41 30 4 41 data/sbe
python3 tools/compare_pos.py --json out/cmp.json out/r41 out/nr41

# timing builds and runs (RT_TRACE=1 plus FLAT_PRIO=1 and NO_SPORADIC=1): see evidence/realtime/README.md
```

The live site runs the same image in QEMU (TCG, no KVM) on a single shared-CPU Fly.io machine with 512 MB: see [Dockerfile](Dockerfile) and [fly.toml](fly.toml). While QNX boots, the page plays a recording of an earlier session and says so.

### Running a QNX system on a sixteenth of a CPU

A shared Fly CPU guarantees a sixteenth of one core. Emulated without KVM, the first version needed more than that with a browser connected and fell apart under the cap: detectors starved, the watchdog killed them, and restarts cost more CPU than the system had. What fixed it:

- **Less work while idle:** io-sock at `kern.hz=100` ([image/io-sock.conf](image/io-sock.conf)), no USB stack, 200 to 500 ms timer ticks in the components, and QEMU's `-icount shift=auto,sleep=on` so an idle guest costs the host almost nothing.
- **Cheaper restarts:** recordings kept in shared memory objects and one read per tick make each restart much cheaper.
- **The kernel-state check in the watchdog** described above, so a detector that is merely slow is not killed.
- **Cold start from a snapshot:** the Docker build boots QNX once and saves a QEMU snapshot ([image/snapshot.sh](image/snapshot.sh)); a cold Fly machine resumes it instead of booting, so the station is live seconds after the first request. The console says so on its first line.

## Data and honesty notes

- ECG: MIT-BIH Arrhythmia Database (Moody GB, Mark RG. The impact of the MIT-BIH Arrhythmia Database. IEEE Eng in Med and Biol 20(3):45-50, 2001; Goldberger AL et al. PhysioBank, PhysioToolkit, and PhysioNet. Circulation 101(23):e215-e220, 2000), Open Data Commons Attribution License v1.0.
- There is no ECG hardware here: each bed is a simulated front-end replaying a recording. The `/dev/ecg/N` interface is the one a real front-end driver would publish.
- The classifier is trained on the DS1 records only (de Chazal et al., 2004) and scored on DS2. The feature set was revised once after looking at DS2 errors, so DS2 is not a pristine hold-out. It is weak on supraventricular (S) beats, and no alarm here depends on S beats.
- The beats on the page are 1.5 s behind real time so the trace can be drawn smoothly; alarms are raised by alarmd in signal time.

## Layout

```
target/      QNX programs (C): ecgd, qrsd, beatnet, alarmd, faultd, gatewayd; host tools sbdetect, sbreplay
image/       mkqnximage build script, SLM and startup snippets, QEMU launcher
server/      Node web server: boots QEMU, bridges gatewayd and the console to browsers
web/         the station page, numbers.json, a recorded session for boot time
tools/       data conversion, scoring, fault campaign, numbers
train/       classifier training (numpy), exports target/common/beatnet_weights.h
evidence/    logs and results from runs on the QNX target
docs/        CODELAB.md: build a crash-proof QNX device driver and client
```

## Licence

Apache License 2.0, see [LICENSE](LICENSE). QNX SDP itself is not included and is licensed separately by BlackBerry QNX.
