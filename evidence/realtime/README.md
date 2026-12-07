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

> While gatewayd spins in the freeze fault, a detector cycle takes 51 µs (p50) / 230 µs (p99) with
> Steadybeat's priorities and 8.0 ms / 17.0 ms when every process runs at gatewayd's priority;
> release-to-alarm-rules p99 1.6 ms vs 16.0 ms (11166 and 11209 cycles, 16 runs per build, 0 missed
> 200 ms deadlines in either).

Under a heavier load, 32 threads of gatewayd spinning at once, the flat build misses the 200 ms deadline
and the prio build does not: see [Thread storm](#thread-storm-many-threads-of-gatewayd-spinning-at-once).

Fault phase (60 s per run, every event in it pooled), in ms. "med run p99" is the median over runs
of each run's own p99; it is less affected by host noise than the pooled p99 (see Caveats).

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| freeze | prio | 16 | qrsd_cycle | 11166 | 0.05 | 0.23 | 3.35 | 0.20 |
| freeze | flat | 16 | qrsd_cycle | 11209 | 7.99 | 16.98 | 149.37 | 16.02 |
| freeze | prio | 16 | cycle_response | 11166 | 0.52 | 1.59 | 8.58 | 1.00 |
| freeze | flat | 16 | cycle_response | 11209 | 6.70 | 16.02 | 38.79 | 15.75 |
| freeze | prio | 16 | sample_to_rules | 11166 | 1.29 | 3.02 | 3.55 | 2.59 |
| freeze | flat | 16 | sample_to_rules | 11209 | 5.49 | 13.13 | 22.60 | 12.84 |
| freeze | prio | 16 | ecgd_tick_jitter | 1986 | 0.03 | 1.01 | 4.73 | 0.20 |
| freeze | flat | 16 | ecgd_tick_jitter | 1992 | 0.11 | 3.16 | 26.04 | 3.03 |
| freeze | prio | 16 | qrsd_wake_jitter | 19755 | 0.02 | 0.94 | 8.44 | 0.19 |
| freeze | flat | 16 | qrsd_wake_jitter | 19836 | 1.00 | 4.04 | 15.31 | 3.11 |
| freeze | prio | 16 | beat_to_rules | 5731 | 934 | 1542 | 1645 | 1543 |
| freeze | flat | 16 | beat_to_rules | 5754 | 945 | 1552 | 1654 | 1548 |
| flood | prio | 16 | qrsd_cycle | 10962 | 0.06 | 0.23 | 5.05 | 0.20 |
| flood | flat | 16 | qrsd_cycle | 10964 | 0.06 | 0.54 | 7.38 | 0.56 |
| flood | prio | 16 | cycle_response | 10962 | 0.65 | 2.66 | 10.31 | 1.15 |
| flood | flat | 16 | cycle_response | 10964 | 0.60 | 3.00 | 174.44 | 2.24 |
| flood | prio | 16 | ecgd_tick_jitter | 1943 | 0.04 | 1.42 | 6.95 | 0.14 |
| flood | flat | 16 | ecgd_tick_jitter | 1943 | 0.04 | 1.66 | 132.60 | 1.30 |
| flood | prio | 16 | qrsd_wake_jitter | 19394 | 0.03 | 1.87 | 11.11 | 0.18 |
| flood | flat | 16 | qrsd_wake_jitter | 19385 | 0.03 | 2.13 | 171.56 | 0.82 |
| control | prio | 10 | qrsd_cycle | 6778 | 0.04 | 0.29 | 3.25 | 0.12 |
| control | flat | 10 | qrsd_cycle | 6797 | 0.04 | 0.30 | 8.08 | 0.12 |
| control | prio | 10 | cycle_response | 6778 | 0.53 | 2.92 | 7.09 | 1.17 |
| control | flat | 10 | cycle_response | 6797 | 0.82 | 2.81 | 10.26 | 1.28 |
| control | prio | 10 | ecgd_tick_jitter | 1201 | 0.05 | 1.78 | 6.62 | 0.21 |
| control | flat | 10 | ecgd_tick_jitter | 1200 | 0.05 | 2.13 | 5.61 | 0.35 |
| control | prio | 10 | qrsd_wake_jitter | 11999 | 0.04 | 2.17 | 6.39 | 0.32 |
| control | flat | 10 | qrsd_wake_jitter | 12006 | 0.04 | 2.08 | 7.85 | 0.29 |
| control-busy | prio | 5 | qrsd_cycle | 3401 | 0.05 | 0.23 | 3.62 | 0.28 |
| control-busy | flat | 5 | qrsd_cycle | 3399 | 0.05 | 0.28 | 5.17 | 0.26 |
| control-busy | prio | 5 | qrsd_wake_jitter | 6003 | 0.01 | 1.82 | 6.80 | 1.57 |
| control-busy | flat | 5 | qrsd_wake_jitter | 6011 | 0.01 | 1.70 | 6.45 | 1.49 |

Only the time gatewayd was actually faulty ("hit" phase): freeze 667 s (prio) / 668 s (flat) over
265 / 268 injections, all ended by faultd's watchdog (265 / 268 kills); flood 24.2 s / 23.7 s over 781
injections each (gatewayd runs into its memory limit and crashes within about 30 ms). In the flood hit
windows qrsd_cycle p99 is 0.43 ms (prio) vs 3.41 ms (flat), cycle_response p99 5.45 vs 169.25 ms
(n = 273 / 279; the flat p99 and its four largest values, 168-174 ms, all come from one run, flat flood
seed 10, see Caveats).

**Deadline misses: 0 in every run of both builds** (no detector update reached alarmd after the next
200 ms cycle was due; no ecgd tick ran after the next 500 ms tick was due).

### What this means

- With the priorities, a gatewayd spinning at 100% CPU barely shows in the pipeline's timing: freeze
  p50s and median run p99s are at or below the no-fault control's for every metric in the table except
  qrsd_cycle (p50 0.05 vs 0.04 ms, median run p99 0.20 vs 0.12 ms) and the median run p99 of
  beat_to_rules (1543 vs 1531 ms, which is algorithmic, see below).
- With every process at gatewayd's priority (SCHED_RR 10), each detector cycle waits behind
  gatewayd's round-robin time slices: cycle times cluster at 0 ms (cycles that ran
  before gatewayd's slice) and at about 8, 12 and 16 ms (whole 4 ms slices, mostly two or three), and the newest sample reaches the alarm rules 4.3x later (p50 5.5 vs 1.3 ms).
- Unfavourable to us: even flat, every update met the 200 ms deadline. The worst flat cycle response
  was 39 ms under the freeze and 174 ms under the flood (one stall in one run, flat flood seed 10), so
  on this load (one spinner, a single CPU) round-robin alone already kept every deadline. The priorities
  make the timing tighter (freeze median run p99: qrsd_cycle 0.20 vs 16.02 ms, cycle_response 1.00 vs
  15.75 ms, qrsd_wake_jitter 0.19 vs 3.11 ms), not the difference between meeting and missing deadlines.
  The thread storm below is the heavier load: from 4 spinning threads on, the flat build misses deadlines.
- The flood matters little to the pipeline in either build: gatewayd is faulty for only about 30 ms
  per injection. The one exception is the flat flood run of seed 10 (see Caveats).
- beat_to_rules (0.93-0.95 s p50, 1.53-1.55 s p99 under both faults, both builds) is algorithmic: a beat
  is classified once the next beat and 450 ms after its R peak are known, plus the 200 ms detector
  cycle. No priority changes it. detect_to_rules (qrsd emitting the beat to alarmd running the beat
  rules) is 0.01-0.02 ms p50 in every class of c1-c3.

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
starts exactly 32 threads (its own trace counts them: 32 in 244 of 269 prio injections, 28-31 in the
rest, 32 in all 80 flat ones). A larger flood does not start many more: in an earlier pilot with 64
requests per burst (on images from an earlier tree, not in this data) gatewayd started 26-42 threads
before its own workers starved its reader and the watchdog killed it. The stacks are 32 KB, so 32
workers use 1 MB of gatewayd's 16 MB memory headroom.

**Result (16 runs per build, campaign c4, 60 s fault phase each):**

> While 32 threads of gatewayd spin, with Steadybeat's priorities 0 of 11127 detector updates missed the
> 200 ms deadline (release to alarm rules p99 1.2 ms, max 7.1 ms). With every process at gatewayd's
> priority 1265 of 2715 updates missed it (p99 11.1 s), ecgd handled 1503 of its 2065 acquisition ticks
> (500 ms) after the next was due, and alarmd raised DETECTOR DOWN 257 times.

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| storm32 | prio | 16 | qrsd_cycle | 11127 | 0.07 | 0.28 | 6.74 | 0.21 |
| storm32 | flat | 16 | qrsd_cycle | 2715 | 1.51 | 10154 | 11337 | 10186 |
| storm32 | prio | 16 | cycle_response | 11127 | 0.61 | 1.22 | 7.08 | 1.15 |
| storm32 | flat | 16 | cycle_response | 2331 | 46.3 | 11096 | 11568 | 11103 |
| storm32 | prio | 16 | sample_to_rules | 11127 | 1.77 | 3.05 | 7.71 | 2.96 |
| storm32 | flat | 16 | sample_to_rules | 2331 | 5.11 | 10071 | 10816 | 10062 |
| storm32 | prio | 16 | ecgd_tick_late | 1973 | 0.67 | 1.09 | 4.15 | 0.82 |
| storm32 | flat | 16 | ecgd_tick_late | 2065 | 3454 | 9929 | 10434 | 9866 |
| storm32 | prio | 16 | qrsd_wake_jitter | 19676 | 0.03 | 0.17 | 4.54 | 0.14 |
| storm32 | flat | 16 | qrsd_wake_jitter | 11596 | 3044 | 10453 | 11630 | 10447 |
| storm32 | prio | 16 | detect_to_rules | 5716 | 0.02 | 0.07 | 0.34 | 0.07 |
| storm32 | flat | 16 | detect_to_rules | 5968 | 1.55 | 4973 | 10577 | 5148 |
| storm32 | prio | 16 | beat_to_rules | 5716 | 935 | 1544 | 1644 | 1542 |
| storm32 | flat | 16 | beat_to_rules | 5968 | 5101 | 11790 | 12755 | 11793 |

All in ms, fault phase. What else happened in the fault phases (prio / flat):

- deadline misses: detector updates 0 / 1265 (every flat run: 36-175); ecgd ticks 0 / 1503 (every flat run: 91-97)
- injections 269 / 80; gatewayd faulty 659 s / 935 s of 985 s / 1031 s (faultd, which ends the fault, runs
  at gatewayd's priority in both builds; with the flat build it waits behind the pipeline as well, so
  each storm lasts about 12 s instead of 2.5 s)
- alarmd's DETECTOR DOWN (a detector silent for 1.5 s): 0 / 257; time with no alarm evaluation (update gaps
  over 500 ms, alarmd's own count, 4 beds): 0 / 3544 bed-seconds of 4122; detectors restarted by the
  watchdog: 0 / 164; alarmd killed by faultd's watchdog: 0 / 11
- arrhythmia alarms raised in the fault phases (16 V-TACH and 16 TACHY in each build), trigger sample to
  alarm: 0.58-0.92 s / 0.60-11.8 s (median 1.8 s; 6 over the 10 s limit alarmd uses to count an alarm
  as on time)
- missed beats: 0 / 0 of 6672 (the R peaks every no-fault control run of campaigns c1 and c2 emitted, over
  the signal all runs cover, `missed_beats`): detectors that are late or restarted resume from their
  checkpoint and catch up, so beats reach the alarm rules late (beat_to_rules above), not never
- only the hit windows (each injection until the new gatewayd serves): qrsd_cycle p99 0.28 ms (prio) vs
  10.5 s (flat), cycle_response p99 1.2 ms vs 11.3 s

**Where misses start (sweep, 2 runs per build per count, same images; the 32 row is c4):** release to alarm rules:

| threads | flat p99 | flat max | flat misses | prio p99 | prio misses |
|---|---|---|---|---|---|
| 1 | 16 ms | 20 ms | 0 | 1.4 ms | 0 |
| 2 | 40 ms | 101 ms | 0 | 1.2 ms | 0 |
| 4 | 174 ms | 313 ms | 11 | 1.2 ms | 0 |
| 8 | 688 ms | 1.1 s | 219 | 0.9 ms | 0 |
| 16 | 3.4 s | 3.7 s | 423 (+93 ecgd ticks) | 1.0 ms | 0 |
| 32 (c4, 16 runs) | 11.1 s | 11.6 s | 1265 (+1503 ecgd ticks) | 1.2 ms | 0 |

One spinning thread (the freeze above, 16.0 ms p99, or storm1, 16.4 ms p99) costs the flat build about
16 ms; each waiting point of a detector cycle (reading /dev/ecg, beatnet per beat, alarmd) waits behind
every spinning thread's 4 ms round-robin slice, so the delay grows with the thread count. The first misses
came at 4 threads (11 updates, in one of the two runs); from 8 on, the flat build missed deadlines in every
run (92-233 per run in the sweep, 36-175 in c4). The prio build stayed at about 1 ms (p99 0.9-1.4 ms) at
every count: all its pipeline processes run above gatewayd's priority 10.

What does not favour us: faultd (the watchdog that ends the storm) runs at gatewayd's priority in both
builds, so with the priorities the storm still lasts 2.5 s per injection; nothing in the pipeline
depends on that, but a faultd above gatewayd would end it sooner. The prio maxima (7.1 ms release to
rules, 4.5 ms wake jitter) are of the size of the no-fault controls' maxima on the same images (c1 and
c2 controls: 7.1 ms / 6.4 ms prio, 10.3 ms / 7.9 ms flat), which we put down to the shared host (see
Caveats). The thread count is ours to choose; we did not pick the count from the results (the sweep
shows the whole curve).

## Method

**Builds.** One source tree (commit 88b9cf9), three image builds (image/build.sh):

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
overflowed the ring (largest: 7555 records). Nothing is timed from the host.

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
12-core Linux host (oldomarchy). Four campaigns: c1 freeze/flood seeds 1-8 and control 1-5, c2 seeds
9-16 and control 6-10, c3 control-busy 1-5, c4 storm runs 1-16 per build (the storm has no random
content; the seed only numbers the run). 126 runs, all completed. After c4, the thread-count sweep
(1, 2, 4, 8, 16 threads, 2 runs per build each, 20 runs, all completed); these are in `sweep/threads-N/`,
not in `runs/`.

All images, for c1-c4 and the sweep, were built from one tree (commit 88b9cf9): the same target code,
including the thread storm (gatewayd's find command, one trace kind) and faultd's watchdog rule (it
counts a server's CPU time for a full second before calling it spinning).

## Metrics (all from the target's trace; summary.json is in µs, numbers.json in ms)

- `ecgd_tick_late`, `alarmd_tick_late`, `qrsd_wake_late`: handler start or wake-up minus the nominal expiry
  (ecgd: armed time + k x 500 ms; alarmd: + k x 200 ms; qrsd: the absolute time it slept until).
  ecgd and alarmd stamp each tick with the nearest expiry, which is wrong once a tick is more than half
  a period late (in the flat storm runs, and in one alarmd tick of the flat flood run of seed 10);
  rt_summary.py counts the expiries instead (each handler run serves the one after the previous run's:
  the flat storm runs handled as many ecgd ticks as expiries passed, and lateness was back at about
  1 ms after the fault). For every other run of c1-c3 both give the same numbers.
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
- `table`["BUILD/CLASS/PHASE"]: `build` (prio|flat), `cls` (control|control-busy|freeze|flood|stormN),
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
clock), `serial.log.gz` (the QNX console). `sweep/threads-N/` holds the sweep's runs in the same layout
and their own `summary.json` (class stormN, no controls, so no `missed_beats`).

## Caveats and results that do not favour us

- **Host noise sets the maxima.** The guest shares a 12-core host (up to 4 VMs at once). Some
  side-by-side pairs show millisecond spikes in both builds (freeze seeds 4 and 16: prio maxima up to
  8.6 ms cycle_response and 8.4 ms qrsd_wake_jitter, flat up to 38.8 ms and 15.3 ms), and the no-fault
  controls show them too (control seed 8: cycle_response max 7.1 ms prio, 10.3 ms flat). Pooled p99s mix
  this in, so we also give the median run p99. We could not remove it from inside the guest.
- **Two flat runs of seed 10 have the largest stalls.** Flat freeze seed 10: one qrsd_cycle of 149 ms.
  Flat flood seed 10: one stall during an injection, with cycle_response up to 174 ms, an ecgd tick
  134 ms late, an alarmd tick 102 ms late and 573 ms of blind time in alarmd's count (the only blind time
  in any run of c1-c3). Both stayed under the 200 ms deadline. The prio runs of seed 10, started beside
  them, stayed under 1.4 ms on these metrics. From inside the guest we cannot tell whether these
  stalls come from the host.
- **The no-fault controls have more jitter than the prio freeze runs.** qrsd_wake_jitter median run p99:
  control 0.32 ms (prio) / 0.29 ms (flat), control-busy 1.57 / 1.49 ms, prio freeze 0.19 ms (pooled p99:
  control 2.17 / 2.08 ms, prio freeze 0.94 ms). control-busy, run to test whether the host is slow to wake
  an idle virtual CPU, is worse, not better, so idle wake-ups do not explain it. It is the same in both
  builds, so it does not change the prio vs flat comparison. We have not found its cause.
- Timer lateness includes a constant 0-1 ms set by QNX's 1 ms tick; the jitter metrics subtract it.
- Under the freeze and the flood even the flat build met every deadline (above).
- Flood windows are short (about 1.5 s of hit time per run), so its hit-phase n is small.
- The measurement build differs from the shipped one: the trace ring (2 MB shared) shows up in
  gatewayd's probe as "writable 2728 KB (shared 2052 KB)"; gatewayd maps it before it sets its memory
  limit, so the flood hits the same limit.
- An earlier prio smoke run (before the first campaign, not in this data): faultd's watchdog killed
  gatewayd at boot, before any injection (blocked in REPLY). In this data every watchdog kill falls in
  a fault phase.

## Product changes

None to behaviour, except one more planted defect: the thread storm's `find` request in gatewayd,
which is in the shipped build like the recall replay's defects. The dominant pipeline latency is the detector's algorithmic look-ahead (about
0.9-1.5 s, beat_to_rules), and with the priorities the scheduling part (sample_to_rules, 1.3-1.4 ms p50,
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

Runs (on a KVM host with tools/ and image/run-qemu.sh of this repo and the two image directories; every
run, the sweep included, uses img/rt-prio and img/rt-flat):

    tools/rt_campaign.sh img/rt-prio img/rt-flat out/c1 8 5 4
    tools/rt_campaign.sh img/rt-prio img/rt-flat out/c2 "9 16" "6 10" 4
    FAULTS=" " CONTROLS=control-busy tools/rt_campaign.sh img/rt-prio img/rt-flat out/c3 0 5 4
    FAULTS=storm RT_OPTS="--threads 32" tools/rt_campaign.sh img/rt-prio img/rt-flat out/c4 16 0 4
    for N in 1 2 4 8 16; do FAULTS=storm RT_OPTS="--threads $N" tools/rt_campaign.sh img/rt-prio img/rt-flat out/sweep$N 2 0 4; done

Collect and summarise (trial.json is gzipped here only to keep this directory small). c1-c4 go into
evidence/realtime/runs, each sweep count N into evidence/realtime/sweep/threads-N:

    for d in out/c*/*/; do n=$(basename $d); mkdir -p evidence/realtime/runs/$n
      cp $d/rt.json.gz $d/serial.log.gz evidence/realtime/runs/$n/; gzip -9c $d/trial.json > evidence/realtime/runs/$n/trial.json.gz; done
    python3 tools/rt_summary.py evidence/realtime/runs --out evidence/realtime/summary.json
    for N in 1 2 4 8 16; do s=evidence/realtime/sweep/threads-$N
      for d in out/sweep$N/*/; do n=$(basename $d); mkdir -p $s/$n
        cp $d/rt.json.gz $d/serial.log.gz $s/$n/; gzip -9c $d/trial.json > $s/$n/trial.json.gz; done
      python3 tools/rt_summary.py $s --out $s/summary.json; done
    python3 tools/make_numbers.py EVAL_DIR web/numbers.json --realtime evidence/realtime/summary.json [other options] CAMPAIGN.json...

## Containment in gatewayd: a CPU budget (SCHED_SPORADIC) and send timeouts (pilot)

Everything above was measured with the earlier gatewayd, in which every thread ran at SCHED_RR 10
and its messages to alarmd and faultd had no timeout. The current gatewayd adds two limits of its own
(target/gatewayd/gatewayd.c, blocks "Scheduling" and "Couriers"; target/common/sbclient.c,
`sb_send_timeout`):

- Every gatewayd thread runs SCHED_SPORADIC at its normal priority (10). The main thread and the two
  courier threads get 4 ms per 40 ms. Each find worker gets 1 ms per 200 ms, so 32 spinning workers
  take at most 16% of each 200 ms detector cycle at priority 10, and 64 take 32%. Low priority 2.
  The main loop needs about 0.1 ms of CPU per 200 ms round (pidin times on the KVM guest: 30 ms in
  60 s with a page connected).
- Every message to alarmd or faultd is sent by a courier thread, with a 250 ms kernel timeout
  (TimerTimeout, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY). The main loop waits for the courier no
  longer than that. When alarmd hangs, gatewayd keeps streaming ECG and sends `{"t":"snap","b":N,"ok":0}`
  until alarmd answers again. alarmd's channel comes from name_attach, which sets _NTO_CHF_UNBLOCK,
  so a REPLY timeout cannot free a client by itself. A hung alarmd does not reach that case: the hang
  signal interrupts its MsgReceive, so the courier is SEND-blocked, and the SEND timeout frees it.
  The courier design also covers the REPLY case, because the main loop never waits on that thread.

The variable is only our own configuration. image/build.sh builds four RT variants:

| build | image/build.sh flags | detectors | gatewayd |
|---|---|---|---|
| prio | RT_TRACE=1 | FIFO above gatewayd | sporadic |
| prio-nosp | RT_TRACE=1 NO_SPORADIC=1 | FIFO above gatewayd | RR 10 |
| flat-sp | RT_TRACE=1 FLAT_PRIO=1 | RR 10 | sporadic |
| flat | RT_TRACE=1 FLAT_PRIO=1 NO_SPORADIC=1 | RR 10 | RR 10 |

Pilot results. These are a few runs per build on oldomarchy (QEMU/KVM, 1 vCPU), fault phase only, in
ms. They are a pilot, not the campaign above.

| build, fault | runs | missed 200 ms deadlines (qrsd/ecgd) | qrsd_cycle p50/p99/max | sample_to_rules p50/p99/max | DETECTOR DOWN | blind ms |
|---|---|---|---|---|---|---|
| flat, storm 32 | 4 | 264 / 397 | 1.79 / 10175 / 11014 | 3.58 / 10642 / 11014 | 60 | 917023 |
| flat-sp, storm 32 | 4 | 0 / 0 | 0.07 / 9.00 / 22.79 | 1.95 / 7.87 / 16.47 | 0 | 0 |
| prio-nosp, storm 32 | 2 | 0 / 0 | 0.04 / 0.11 / 0.69 | 1.20 / 2.95 / 3.60 | 0 | 0 |
| prio, storm 32 | 2 | 0 / 0 | 0.04 / 0.11 / 0.46 | 1.20 / 2.93 / 2.97 | 0 | 0 |
| flat-sp, freeze | 2 | 0 / 0 | 0.03 / 5.03 / 5.08 | 1.84 / 5.79 / 7.97 | 0 | 0 |
| prio, freeze | 2 | 0 / 0 | 0.03 / 0.07 / 0.48 | 1.17 / 3.02 / 3.45 | 0 | 0 |

Notes on the table:

- prio-nosp and prio (seeds 5-6) ran side by side at the same time.
- flat ran in a different batch from flat-sp (seeds 1-4 each). Its storm misses are three orders of
  magnitude larger, so the difference is not host noise, but the two rows were not run side by side.
- The budget is what turns the flat build from 264 missed detector deadlines into none.
- What flat-sp still pays is the workers' budgets themselves. At the detectors' own priority, up to
  32 ms in 200 ms of storm work is queued round-robin with qrsd, which gives the 9 ms p99.
- With the priorities, the budget changes nothing measurable: the detectors already run above gatewayd.
- faultd's watchdog replaced the spinning gatewayd once per injection in every build except flat. In
  flat, 20 of its storm injections happened at all, and the watchdog also killed alarmd 4 times.
- No-fault controls (control and control-busy, 2 seeds each; prio side by side with prio-nosp, then flat-sp with flat):
  qrsd_wake_jitter p99 was 0.36 ms (prio), 0.30 (prio-nosp), 0.21 (flat-sp) and 0.13 (flat), with no
  missed deadline.
- An earlier pilot batch had shown about 4 ms wake jitter p99 in the sporadic builds' controls. That
  batch ran at a different time from the non-sporadic one, while the host was loaded by other jobs.
  It did not reproduce side by side.

alarmd hang, normal build (tools/rt_hangcheck.py, 5 hangs 10 s apart, page connected):

- ECG messages kept arriving at 12-20 per s, with a 0.45 s longest gap; the baseline is 20 per s.
- Snapshots were `ok:0` from 0.25-0.6 s after the hang until 2.5-4.0 s after it, when faultd had
  replaced alarmd.
- There were no connection drops and no gatewayd restarts.

Reproduce: image/build.sh with the four flag sets above, each copied to img/sp-<build>, then:

    FAULTS=storm RT_OPTS="--threads 32" A_NAME=prio B_NAME=prio-nosp tools/rt_campaign.sh img/sp-prio img/sp-prio-nosp out/sp1 "5 6" 0 4
    FAULTS=storm RT_OPTS="--threads 32" A_NAME=flat-sp B_NAME=flat tools/rt_campaign.sh img/sp-flat-sp img/sp-flat out/sp2 4 0 4   # one batch: side by side
    FAULTS=freeze A_NAME=prio B_NAME=flat-sp tools/rt_campaign.sh img/sp-prio img/sp-flat-sp out/sp3 2 0 4
    FAULTS=" " CONTROLS="control control-busy" A_NAME=prio B_NAME=prio-nosp tools/rt_campaign.sh img/sp-prio img/sp-prio-nosp out/sp4 0 "3 4" 2
    FAULTS=" " CONTROLS="control control-busy" A_NAME=flat-sp B_NAME=flat tools/rt_campaign.sh img/sp-flat-sp img/sp-flat out/sp5 0 "3 4" 2
    python3 tools/rt_summary.py out/sp1 out/sp2 out/sp3 out/sp4 out/sp5
    python3 tools/rt_hangcheck.py --image image/vm/output --hangs 5 --gap 10 --out out/hang.json
