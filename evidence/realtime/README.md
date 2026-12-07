# Real-time evidence: Steadybeat's pipeline timing under the recall faults, with and without its priorities

Everything here is about **our own software**: when Steadybeat's own processes ran, measured by those
processes. The one variable is our own priority configuration. Nothing here measures or compares QNX
itself or any other operating system.

## Question

Judges asked for "sample-timing jitter under the flood fault, with and without priority, measured on
QNX". So: while a recall fault hits the network process (gatewayd), does the monitoring pipeline
(acquisition, detection, alarm rules) still run on time, and how much of that comes from the
priorities Steadybeat sets?

## Result

`summary.json` `headline`, made by tools/rt_summary.py from the runs below:

> While gatewayd spins in the freeze fault, a detector cycle takes 56 µs (p50) / 304 µs (p99) with
> Steadybeat's priorities and 8.0 ms / 17.0 ms when every process runs at gatewayd's priority;
> release-to-alarm-rules p99 1.6 ms vs 16.3 ms (11321 and 11330 cycles, 16 runs per build, 0 missed
> 200 ms deadlines in either).

Under a heavier load, 32 threads of gatewayd spinning at once, the flat build misses the 200 ms deadline
and the prio build does not: see [Thread storm](#thread-storm-many-threads-of-gatewayd-spinning-at-once).

Fault phase (60 s per run, every event in it pooled), in ms. "med run p99" is the median over runs
of each run's own p99; it is less affected by host noise than the pooled p99 (see Caveats).

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| freeze | prio | 16 | qrsd_cycle | 11321 | 0.06 | 0.30 | 7.84 | 0.17 |
| freeze | flat | 16 | qrsd_cycle | 11330 | 7.99 | 17.00 | 30.80 | 16.96 |
| freeze | prio | 16 | cycle_response | 11321 | 0.54 | 1.61 | 16.39 | 1.05 |
| freeze | flat | 16 | cycle_response | 11330 | 6.47 | 16.33 | 30.80 | 15.98 |
| freeze | prio | 16 | sample_to_rules | 11321 | 1.53 | 2.86 | 10.22 | 2.60 |
| freeze | flat | 16 | sample_to_rules | 11330 | 5.38 | 12.82 | 23.94 | 12.48 |
| freeze | prio | 16 | ecgd_tick_jitter | 2011 | 0.03 | 0.35 | 9.12 | 0.15 |
| freeze | flat | 16 | ecgd_tick_jitter | 2014 | 0.11 | 3.10 | 9.53 | 3.06 |
| freeze | prio | 16 | qrsd_wake_jitter | 20020 | 0.02 | 0.63 | 15.42 | 0.15 |
| freeze | flat | 16 | qrsd_wake_jitter | 20059 | 0.18 | 4.11 | 23.86 | 3.81 |
| freeze | prio | 16 | beat_to_rules | 5813 | 935 | 1544 | 1644 | 1542 |
| freeze | flat | 16 | beat_to_rules | 5820 | 947 | 1551 | 1651 | 1550 |
| flood | prio | 16 | qrsd_cycle | 11014 | 0.06 | 0.28 | 4.90 | 0.20 |
| flood | flat | 16 | qrsd_cycle | 11020 | 0.06 | 0.56 | 8.32 | 0.54 |
| flood | prio | 16 | cycle_response | 11014 | 0.61 | 2.03 | 9.45 | 1.30 |
| flood | flat | 16 | cycle_response | 11020 | 0.52 | 3.10 | 9.99 | 2.76 |
| flood | prio | 16 | ecgd_tick_jitter | 1947 | 0.04 | 0.84 | 7.69 | 0.20 |
| flood | flat | 16 | ecgd_tick_jitter | 1946 | 0.04 | 1.89 | 7.65 | 0.77 |
| flood | prio | 16 | qrsd_wake_jitter | 19457 | 0.03 | 1.48 | 8.98 | 0.21 |
| flood | flat | 16 | qrsd_wake_jitter | 19445 | 0.03 | 2.12 | 12.14 | 1.16 |
| control | prio | 10 | qrsd_cycle | 6777 | 0.06 | 0.21 | 0.92 | 0.21 |
| control | flat | 10 | qrsd_cycle | 6780 | 0.06 | 0.22 | 2.19 | 0.21 |
| control | prio | 10 | cycle_response | 6777 | 0.68 | 1.21 | 2.43 | 1.17 |
| control | flat | 10 | cycle_response | 6780 | 0.61 | 1.24 | 2.97 | 1.15 |
| control | prio | 10 | ecgd_tick_jitter | 1200 | 0.05 | 0.22 | 0.59 | 0.18 |
| control | flat | 10 | ecgd_tick_jitter | 1200 | 0.05 | 0.23 | 4.91 | 0.20 |
| control | prio | 10 | qrsd_wake_jitter | 12000 | 0.04 | 0.17 | 2.71 | 0.17 |
| control | flat | 10 | qrsd_wake_jitter | 12004 | 0.04 | 0.18 | 2.68 | 0.18 |
| control-busy | prio | 5 | qrsd_cycle | 3398 | 0.06 | 0.17 | 0.95 | 0.17 |
| control-busy | flat | 5 | qrsd_cycle | 3402 | 0.06 | 0.17 | 2.47 | 0.17 |
| control-busy | prio | 5 | qrsd_wake_jitter | 6000 | 0.02 | 0.06 | 2.41 | 0.05 |
| control-busy | flat | 5 | qrsd_wake_jitter | 6004 | 0.02 | 0.10 | 2.72 | 0.09 |

Only the time gatewayd was actually faulty ("hit" phase): freeze 653 s (prio) / 654 s (flat) over
288 injections each, all 288 ended by faultd's watchdog; flood 27.4 s / 27.0 s over 782 injections
each (gatewayd runs into its memory limit and crashes within about 35 ms). In the flood hit windows
qrsd_cycle p99 is 0.29 ms (prio) vs 5.93 ms (flat), cycle_response p99 6.0 vs 6.0 ms (n = 300 / 299).

**Deadline misses: 0 in every run of both builds** (no detector update reached alarmd after the next
200 ms cycle was due; no ecgd tick ran after the next 500 ms tick was due).

### What this means

- With the priorities, a gatewayd spinning at 100% CPU is invisible to the pipeline: freeze p50s
  and the median run p99s are at or below the no-fault control's.
- With every process at gatewayd's priority (SCHED_RR 10), each detector cycle waits behind
  gatewayd's round-robin time slices: cycle times cluster at 0 ms (cycles that ran
  before gatewayd's slice) and at about 8, 12 and 16 ms (whole 4 ms slices, mostly two or three), and the newest sample reaches the alarm rules 3.5x later (p50 5.4 vs 1.5 ms).
- Unfavourable to us: even flat, the worst cycle response is 31 ms against a 200 ms deadline, so on
  this load (one spinner, a single CPU) round-robin alone already keeps every deadline. The priorities
  buy a 10-100x smaller timing spread, not the difference between meeting and missing deadlines. The
  thread storm below is the heavier load: from 4 spinning threads on, the flat build misses deadlines.
- The flood barely matters to the pipeline in either build: gatewayd is faulty for only about 35 ms
  per injection.
- beat_to_rules (about 0.94 s p50, 1.55 s p99, both builds) is algorithmic: a beat is classified
  once the next beat and 450 ms after its R peak are known, plus the 200 ms detector cycle. No
  priority changes it. detect_to_rules (qrsd emitting the beat to alarmd running the beat rules) is
  0.02 ms p50 in every case.

## Thread storm: many threads of gatewayd spinning at once

The judge's question after the freeze result: is there a load where only the priorities keep the 200 ms
deadline? The freeze is one spinning thread. Here gatewayd has a fourth planted defect
(target/gatewayd/gatewayd.c, "thread storm"): a `find` request (which bed plays record 203?) runs on a
thread of its own, one thread per request, up to 64 at once, at gatewayd's own priority, with no bound
on its CPU time. Each worker reads its request with the same JSON reader as everything else, so a
request written with a `\u` escape (`"2\u00303"`) hits the freeze defect: a burst of N such requests is
N threads spinning at 100% CPU. gatewayd's main loop gets the CPU only in turn with them and then waits
for them, so gatewayd goes silent and faultd's watchdog kills it, as in the freeze.

**Thread count: 32.** 32 requests are 1.3 KB, one TCP segment, so gatewayd reads the burst at once and
starts exactly 32 threads (its own trace counts them: 32 in 260 of 273 prio injections, 25-31 in the
rest, 32 in all 80 flat ones). A larger flood does not start many more: in the pilot with 64 requests
per burst gatewayd started 26-42 threads before its own workers starved its reader and the watchdog
killed it. The stacks are 32 KB, so 32 workers use 1 MB of gatewayd's 16 MB memory headroom.

**Result (16 runs per build, campaign c4, 60 s fault phase each):**

> While 32 threads of gatewayd spin, with Steadybeat's priorities 0 of 11139 detector updates missed the
> 200 ms deadline (release to alarm rules p99 1.1 ms, max 2.1 ms). With every process at gatewayd's
> priority 1074 of 2560 updates missed it (p99 10.9 s), ecgd handled 1503 of its 500 ms acquisition ticks
> after the next was due, and alarmd raised DETECTOR DOWN 282 times.

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| storm32 | prio | 16 | qrsd_cycle | 11139 | 0.03 | 0.14 | 0.45 | 0.13 |
| storm32 | flat | 16 | qrsd_cycle | 2560 | 1.47 | 10240 | 10795 | 9869 |
| storm32 | prio | 16 | cycle_response | 11139 | 0.47 | 1.07 | 2.15 | 0.88 |
| storm32 | flat | 16 | cycle_response | 2335 | 33.1 | 10906 | 11418 | 10862 |
| storm32 | prio | 16 | sample_to_rules | 11139 | 1.64 | 2.88 | 3.46 | 2.79 |
| storm32 | flat | 16 | sample_to_rules | 2336 | 4.69 | 10197 | 10796 | 10089 |
| storm32 | prio | 16 | ecgd_tick_late | 1973 | 0.46 | 0.95 | 1.11 | 0.67 |
| storm32 | flat | 16 | ecgd_tick_late | 2063 | 3457 | 9874 | 10124 | 9862 |
| storm32 | prio | 16 | qrsd_wake_jitter | 19705 | 0.02 | 0.22 | 1.59 | 0.18 |
| storm32 | flat | 16 | qrsd_wake_jitter | 10295 | 2599 | 10445 | 11398 | 10211 |
| storm32 | prio | 16 | detect_to_rules | 5721 | 0.01 | 0.03 | 0.09 | 0.03 |
| storm32 | flat | 16 | detect_to_rules | 5958 | 0.99 | 5011 | 10446 | 4633 |
| storm32 | prio | 16 | beat_to_rules | 5721 | 941 | 1542 | 1647 | 1534 |
| storm32 | flat | 16 | beat_to_rules | 5958 | 5069 | 11758 | 12577 | 11846 |

All in ms, fault phase. What else happened in the fault phases (prio / flat):

- deadline misses: detector updates 0 / 1074 (every flat run: 43-112); ecgd ticks 0 / 1503 (every flat run: 92-96)
- injections 273 / 80; gatewayd faulty 656 s / 934 s of 986 s / 1029 s (faultd, which ends the fault, runs
  at gatewayd's priority in both builds; with the flat build it waits behind the pipeline as well, so
  each storm lasts about 12 s instead of 2.4 s)
- alarmd's DETECTOR DOWN (a detector silent for 1.5 s): 0 / 282; time with no alarm evaluation (update gaps
  over 500 ms, alarmd's own count, 4 beds): 0 / 3540 bed-seconds of 4117; detectors restarted by the
  watchdog: 0 / 190; alarmd killed by faultd's watchdog: 0 / 7
- arrhythmia alarms raised in the fault phases (16 V-TACH and 16 TACHY in each build), trigger sample to
  alarm: 0.58-0.94 s / 0.69-10.8 s (median 2.1 s; 4 over the 10 s alarm limit alarmd counts as on time)
- missed beats: 0 / 0 of 6720 (the R peaks every no-fault control run of campaigns c1 and c2 emitted, over
  the signal all runs cover, `missed_beats`): detectors that are late or restarted resume from their
  checkpoint and catch up, so beats reach the alarm rules late (beat_to_rules above), not never
- only the hit windows (each injection until the new gatewayd serves): qrsd_cycle p99 0.08 ms (prio) vs
  10.4 s (flat), cycle_response p99 1.0 ms vs 11.1 s

**Where misses start (sweep, 2 runs per build per count, same images):** flat build, release to alarm rules:

| threads | flat p99 | flat max | flat misses | prio p99 | prio misses |
|---|---|---|---|---|---|
| 1 | 15 ms | 19 ms | 0 | 1.3 ms | 0 |
| 2 | 32 ms | 39 ms | 0 | 1.2 ms | 0 |
| 4 | 125 ms | 206 ms | 2 | 0.9 ms | 0 |
| 8 | 928 ms | 1.1 s | 251 | 1.0 ms | 0 |
| 16 | 3.5 s | 3.7 s | 406 (+100 ecgd ticks) | 1.1 ms | 0 |
| 32 (pilot, 4 runs) | 11.0 s | 11.4 s | 286 (+372 ecgd ticks) | 1.1 ms | 0 |

One spinning thread (the freeze above, or storm1: 15 ms p99) costs the flat build 15-20 ms; each
waiting point of a detector cycle (reading /dev/ecg, beatnet per beat, alarmd) waits behind every
spinning thread's 4 ms round-robin slice, so the delay grows with the thread count. The first misses came
at 4 threads (2 updates, in one of the two runs); from 8 on, the flat build missed deadlines in every
run (125-214 per run). The prio build stayed at about
1 ms at every count: all its pipeline processes run above gatewayd's priority 10.

What does not favour us: faultd (the watchdog that ends the storm) runs at gatewayd's priority in both
builds, so with the priorities the storm still lasts 2.4 s per injection; nothing in the pipeline
depends on that, but a faultd above gatewayd would end it sooner. The prio maxima (2.1 ms release to
rules, 1.6 ms wake jitter) are of the size of the no-fault controls' maxima on the same images (two
control runs per build in the pilot: 2.5 ms / 1.1 ms prio, 7.8 ms / 6.1 ms flat), which we put down to
the shared host (see Caveats). The thread count is ours to choose; we did not pick
the count from the results (the sweep shows the whole curve).

## Method

**Builds.** One source tree, three image builds (image/build.sh):

| build | flags | ecgd | alarmd | qrsd x4 | beatnet | faultd | gatewayd |
|---|---|---|---|---|---|---|---|
| normal (shipped) | none | FIFO 30 | FIFO 28 | FIFO 25 | RR 20 | RR 10 | RR 10 |
| prio (measured) | RT_TRACE=1 | FIFO 30 | FIFO 28 | FIFO 25 | RR 20 | RR 10 | RR 10 |
| flat (measured) | RT_TRACE=1 FLAT_PRIO=1 | RR 10 | RR 10 | RR 10 | RR 10 | RR 10 | RR 10 |

The priorities in the table are the ones each process read back with pthread_getschedparam inside
the measured runs (`summary.json` `priorities`); RR 10 is what SLM gives every process it starts.
FLAT_PRIO=1 changes only one thing: no process raises its own priority (target/common/sbtrace.h
`sb_sched`), and the timer pulses of ecgd and alarmd, which use the process's priority, follow it.
RT_TRACE=1 adds the timestamps and nothing else. The normal build is unchanged: without the flags
every trace call compiles to nothing and `sb_sched` is the same pthread_setschedparam call as before.

**Trace.** Each process writes records into a 65536-entry ring in shared memory (`/steadybeat-rt`,
target/common/sbtrace.h) with CLOCK_MONOTONIC from its own code: ecgd's 500 ms acquisition tick
(handler start and nominal expiry), each qrsd's 200 ms cycle (the absolute time it slept until, wake-up,
update delivered to alarmd), every beat (R-peak sample index, emit time), alarmd's 200 ms tick, update
received and rules done, beat rules run, faultd's watchdog kills, gatewayd starts, gatewayd's find
worker threads (thread storm), and the runner's phase marks. gatewayd dumps the ring on the `{"cmd":"rt"}` request at the end of a run. No run
overflowed the ring (largest: 6999 records). Nothing is timed from the host.

**Runs.** tools/rt_one.sh boots a fresh image under QEMU/KVM with one virtual CPU (-smp 1; every
Steadybeat process shares one CPU, so priority alone decides who runs) and runs tools/rt_trial.py
against it: 15 s of monitoring with a client connected (as the page does), then a 60 s fault phase,
then 8 s, then the dump. In the fault phase the fault is injected again and again: inject, wait until
that gatewayd is gone and a new one serves, wait 1 s, inject again.
- **freeze**: the recall replay's planted defect (tools/recall_trial.py): one request with a `\u`
  escape makes gatewayd's parser loop forever at 100% CPU until faultd's watchdog kills it after 2 s
  without a heartbeat (its CPU-time count shows it spinning) and SLM restarts it.
- **flood**: 400 malformed requests in one write; gatewayd's planted leak runs it into its memory
  limit, it crashes and SLM restarts it.
- **storm** (reported as storm32, after the thread count): 32 `find` requests with a `\u` escape in one
  write (rt_trial.py --threads 32); gatewayd's thread-per-request defect starts 32 threads that spin
  until faultd's watchdog kills gatewayd (above).
- **control**: nothing injected, same 60 s.
- **control-busy**: as control, plus a busy loop at priority 1 (below every Steadybeat process in both
  builds) started from the serial shell, so the virtual CPU never idles. A check on the controls
  (see Caveats).

Same seeds (flood request contents) and the same ECG records on both builds. Each prio run was started
side by side with the flat run of the same class and seed, at most 4 QEMU at once, on a shared
12-core Linux host (oldomarchy). Three campaigns: c1 freeze/flood seeds 1-8 and control 1-5, c2 seeds
9-16 and control 6-10, c3 control-busy 1-5. 94 runs, all completed. A fourth, c4: storm, runs 1-16 per
build (the storm has no random content; the seed only numbers the run), 32 runs, all completed. Before
it, a pilot on the same images (storm with 64 and 32 requests, 4 runs per build each, 2 controls per
build) and the thread-count sweep (1, 2, 4, 8, 16 threads, 2 runs per build each); these are not in
`runs/`. c4 and the pilot ran at a host load of about 1.5-3.

c4's images were built later than c1-c3's: from the same tree plus the thread storm (gatewayd's find
command, one trace kind) and faultd's later watchdog rule (commit 23f20ca: it counts a server's CPU time
for a full second before calling it spinning). Nothing else in the target differs.

## Metrics (all from the target's trace; summary.json is in µs, numbers.json in ms)

- `ecgd_tick_late`, `alarmd_tick_late`, `qrsd_wake_late`: handler start or wake-up minus the nominal expiry
  (ecgd: armed time + k x 500 ms; alarmd: + k x 200 ms; qrsd: the absolute time it slept until).
  ecgd and alarmd stamp each tick with the nearest expiry, which is wrong once a tick is more than half
  a period late (only in the flat storm runs); rt_summary.py counts the expiries instead (each handler
  run serves the one after the previous run's: the flat storm runs handled as many ecgd ticks as
  expiries passed, and lateness was back at about 1 ms after the fault). For every run of c1-c3 both
  give the same numbers.
- `*_jitter`: the same lateness minus its smallest value in that run, per timer (per bed for qrsd),
  the minimum taken over the measured part of the run (10 s before the fault phase to its end).
  QNX expires timers on its 1 ms clock tick, so every timer has a constant 0-1 ms offset set by when
  it was armed; the jitter is what varies.
- `qrsd_cycle`: qrsd wake-up to its update delivered to alarmd (read /dev/ecg, detect, classify
  with beatnet, MsgSend to alarmd), for cycles that sent an update (one with new beats, or 250 ms
  after the last one; about 57% of cycles).
- `cycle_response`: the cycle's release (the time qrsd slept until) to alarmd having run every rule on
  that cycle's update. Its deadline is the next release, 200 ms later.
- `sample_to_rules`: the newest sample in an update, from the moment ecgd's front-end had it
  (t0 + ceil((i+1) x 1000/360) ms), to alarmd having run every rule on it.
- `beat_detect`: a beat's R-peak sample existing to qrsd emitting the beat. `detect_to_rules`: qrsd
  emitting it to alarmd running the beat rules on it. `beat_to_rules`: the two together.
- Deadline misses: `qrsd_cycle`, updates that reached alarmd after the next cycle was due;
  `ecgd_tick`, ticks handled more than 500 ms late.
- From the snapshots the runner receives (alarmd's own counters, not timing): alarms raised in the fault
  phase by type and, for arrhythmia alarms, alarmd's trigger-sample-to-alarm latency; the change over the
  fault phase of beat id gaps and duplicates, unclassified beats, blind time (update gaps over 500 ms)
  and detector starts.
- Missed beats: R peaks that every no-fault control run emitted and the run did not (within 2 samples),
  over the signal all runs cover. Every boot replays the same records from their start.

## summary.json fields

- `units`: "microseconds". `priorities`: per build, each process's policy and priority as it read them
  in the run. `headline`, `method_html`: text for the page, generated from the table.
- `table`["BUILD/CLASS/PHASE"]: `build` (prio|flat), `cls` (control|control-busy|freeze|flood),
  `phase` (fault: the 60 s fault phase; hit: from each injection until the replacement gatewayd
  started; pre: the 10 s before the fault phase), `runs`, `metrics`[metric] = {n, p50, p90, p99, p999,
  max, mean} over all events of all runs (nearest-rank percentiles). Fault rows also have:
  `run_max` and `run_p99` (per run, in the order of `runs`), `median_run_p99` (the middle value; the
  upper one of the two for an even count), `deadline_misses` {qrsd_cycle, ecgd_tick}, `injections`,
  `hit_s` (total faulty seconds), `fault_s`, `watchdog_kills` (faultd kills in the fault phase),
  `watchdog_kills_by` (per server), `deadline_misses_fault` (fault phase only), `missed_beats` {ref,
  missing, extra}, `workers` (storm: find threads running per injection, count of injections),
  `alarms_on` (alarms raised by type), `alarm_latency_ms`, `snap_delta` (alarmd's counters, summed).
  `headline_storm32`: the storm's headline.
- `runs`[]: per run `run` (directory name), `build`, `cls`, `seed`, `injections`, `fault_s`, `hit_s`,
  `procs`, `watchdog_kills`, `gatewayd_starts_in_fault`, `deadline_misses`, `records` (trace
  records), `ring_overrun` (false in all), `metrics`[metric] {fault, hit} distributions.

`runs/BUILD-CLASS-SEED/`: `rt.json.gz` (every trace record: [index, t_ns, kind, bed, a, b], kinds in
target/common/sbtrace.h, plus the ring end), `trial.json.gz` (the runner's settings and its log, host
clock), `serial.log.gz` (the QNX console).

## Caveats and results that do not favour us

- **Host noise sets the maxima.** The guest shares a 12-core host (load about 6-8 during the runs, up to
  4 VMs). Some runs show millisecond spikes in both builds in the same batch (the side-by-side runs of
  seeds 12 and 13: prio freeze maxima 7.8 ms qrsd_cycle and 15.4 ms qrsd_wake_jitter, flat 31 ms), while
  the no-fault controls stay at or below 3 ms (ecgd_tick_jitter 4.9 ms once, flat). Pooled p99s mix this
  in, so we also give the median run p99. We could not remove it from inside the guest.
- **The control jitter of the first campaign did not reproduce.** In the first campaign (before the
  current faultd watchdog) the controls had worse jitter than the prio freeze runs (qrsd_wake_jitter
  median run p99 1.7 ms vs 0.11 ms), and control-busy, run to test whether the host was slow to wake an
  idle virtual CPU, was worse still (3.5 ms in both builds); we reported it as unexplained, probably
  host-side. In this rerun (same seeds, same host) the controls show 0.17 ms (prio) / 0.18 ms (flat) and
  control-busy 0.05 / 0.09 ms, at or near the prio freeze runs (0.15 ms). The only code change since
  (faultd's watchdog) acts only on a server silent for over 1 s, which no control has, so the earlier
  millisecond jitter was most likely host-side noise during that campaign; idle wake-ups do not explain
  it either way.
- Timer lateness includes a constant 0-1 ms set by QNX's 1 ms tick; the jitter metrics subtract it.
- Under the freeze and the flood even the flat build met every deadline (above).
- Flood windows are short (about 1.7 s of hit time per run), so its hit-phase n is small.
- The measurement build differs from the shipped one: the trace ring (2 MB shared) shows up in
  gatewayd's probe as "writable 2708 KB (shared 2052 KB)"; gatewayd maps it before it sets its memory
  limit, so the flood hits the same limit.
- One prio smoke run before the campaign: faultd's watchdog killed gatewayd at boot, before any
  injection (blocked in REPLY). Seen before this work; not in the campaign runs.

## Product changes

None to behaviour, except one more planted defect: the thread storm's `find` request in gatewayd,
which is in the shipped build like the recall replay's defects. The dominant pipeline latency is the detector's algorithmic look-ahead (about
0.9-1.5 s, beat_to_rules), and with the priorities the scheduling part (sample_to_rules, 1.5 ms p50,
3.0 ms p99) does not change under either fault, so nothing here justified changing the monitor.
The code changes are measurement-only and compile away in the normal build:
target/common/sbtrace.h (new: trace ring and `sb_sched`), trace points in ecgd, qrsd, alarmd, beatnet,
faultd and gatewayd (plus gatewayd's `rt` and `rtmark` commands), and image/build.sh's RT_TRACE and
FLAT_PRIO flags.

## Reproduce

Builds (on the build box, one at a time; the normal build last so image/vm/output is the shipped one):

    source $QNX_SDP/qnxsdp-env.sh
    export QNX_SDP ECG_DIR      # the SDK and the MIT-BIH records
    RT_TRACE=1 nice -n 10 image/build.sh             && mkdir -p img/rt-prio && cp image/vm/output/{ifs.bin,disk-qemu.qcow2} img/rt-prio/
    RT_TRACE=1 FLAT_PRIO=1 nice -n 10 image/build.sh && mkdir -p img/rt-flat && cp image/vm/output/{ifs.bin,disk-qemu.qcow2} img/rt-flat/
    nice -n 10 image/build.sh

Runs (on a KVM host with tools/ and image/run-qemu.sh of this repo and the two image directories):

    tools/rt_campaign.sh img/rt-prio img/rt-flat out/c1 8 5 4
    tools/rt_campaign.sh img/rt-prio img/rt-flat out/c2 "9 16" "6 10" 4
    FAULTS=" " CONTROLS=control-busy tools/rt_campaign.sh img/rt-prio img/rt-flat out/c3 0 5 4
    FAULTS=storm RT_OPTS="--threads 32" tools/rt_campaign.sh img/rt-storm-prio img/rt-storm-flat out/c4 16 0 4

(img/rt-storm-prio and img/rt-storm-flat: the same two builds from the tree with the thread storm.)
The thread-count sweep, one count per directory: `FAULTS=storm RT_OPTS="--threads N" tools/rt_campaign.sh
img/rt-storm-prio img/rt-storm-flat out/sweepN 2 0 4`.

Collect and summarise (trial.json is gzipped here only to keep this directory small):

    for d in out/c*/*/; do n=$(basename $d); mkdir -p evidence/realtime/runs/$n
      cp $d/rt.json.gz $d/serial.log.gz evidence/realtime/runs/$n/; gzip -9c $d/trial.json > evidence/realtime/runs/$n/trial.json.gz; done
    python3 tools/rt_summary.py evidence/realtime/runs --out evidence/realtime/summary.json
    python3 tools/make_numbers.py EVAL_DIR web/numbers.json --realtime evidence/realtime/summary.json [other options] CAMPAIGN.json...
