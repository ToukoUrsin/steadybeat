# Real-time evidence: Steadybeat's pipeline timing under the recall faults, with and without its priorities and gatewayd's CPU budget

Everything here is about **our own software**: when Steadybeat's own processes ran, measured by those
processes. The one variable is our own scheduling configuration (the priorities our processes set,
and the CPU budget gatewayd gives its own threads). Nothing here measures or compares QNX itself or
any other operating system.

## Question

Judges asked for "sample-timing jitter under the flood fault, with and without priority, measured on
QNX". So: while a recall fault hits the network process (gatewayd), does the monitoring pipeline
(acquisition, detection, alarm rules) still run on time, and how much of that comes from the
scheduling Steadybeat sets up?

## Result

`summary.json` `headline`, made by tools/rt_summary.py from the runs below:

> While gatewayd spins in the freeze fault, a detector cycle takes 41 µs (p50) / 166 µs (p99) with Steadybeat's priorities and 8.0 ms / 16.0 ms when every process runs at gatewayd's priority; release-to-alarm-rules p99 2.0 ms vs 15.8 ms (11188 and 11225 cycles, 16 runs per build, 0 missed 200 ms deadlines in either).

Here "Steadybeat's priorities" is the `prio` build, which also has gatewayd's CPU budget, and "every
process at gatewayd's priority" is the `flat` build, which has neither (see Method). Under a heavier
load, 32 threads of gatewayd spinning at once, the flat build misses the 200 ms deadline and the prio
build does not: see [Thread storm](#thread-storm-many-threads-of-gatewayd-spinning-at-once). Which of
the two (priorities or budget) does the work is in
[Containment in gatewayd](#containment-in-gatewayd-a-cpu-budget-sched_sporadic-and-send-timeouts).

Fault phase (60 s per run, every event in it pooled), in ms. "med run p99" is the median over runs
of each run's own p99; it is less affected by host noise than the pooled p99 (see Caveats).

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| freeze | prio | 16 | qrsd_cycle | 11188 | 0.04 | 0.17 | 3.92 | 0.16 |
| freeze | flat | 16 | qrsd_cycle | 11225 | 8.00 | 16.04 | 21.83 | 16.04 |
| freeze | prio | 16 | cycle_response | 11188 | 0.66 | 1.98 | 12.01 | 1.16 |
| freeze | flat | 16 | cycle_response | 11225 | 6.77 | 15.80 | 21.60 | 15.82 |
| freeze | prio | 16 | sample_to_rules | 11188 | 1.48 | 2.97 | 5.55 | 2.58 |
| freeze | flat | 16 | sample_to_rules | 11225 | 5.63 | 12.68 | 17.71 | 12.68 |
| freeze | prio | 16 | ecgd_tick_jitter | 1988 | 0.04 | 0.80 | 6.18 | 0.27 |
| freeze | flat | 16 | ecgd_tick_jitter | 1989 | 0.20 | 3.99 | 13.97 | 3.16 |
| freeze | prio | 16 | qrsd_wake_jitter | 19796 | 0.03 | 0.93 | 11.08 | 0.23 |
| freeze | flat | 16 | qrsd_wake_jitter | 19830 | 1.01 | 4.34 | 13.83 | 4.06 |
| freeze | prio | 16 | beat_to_rules | 5744 | 934.74 | 1544 | 1644 | 1541 |
| freeze | flat | 16 | beat_to_rules | 5753 | 947.08 | 1540 | 1652 | 1540 |
| flood | prio | 16 | qrsd_cycle | 10941 | 0.04 | 0.17 | 6.85 | 0.16 |
| flood | flat | 16 | qrsd_cycle | 10941 | 0.04 | 0.48 | 11.52 | 0.40 |
| flood | prio | 16 | cycle_response | 10941 | 0.66 | 2.87 | 10.50 | 1.24 |
| flood | flat | 16 | cycle_response | 10941 | 0.74 | 3.48 | 12.31 | 2.17 |
| flood | prio | 16 | ecgd_tick_jitter | 1934 | 0.05 | 2.41 | 6.24 | 0.28 |
| flood | flat | 16 | ecgd_tick_jitter | 1934 | 0.05 | 2.62 | 13.47 | 0.56 |
| flood | prio | 16 | qrsd_wake_jitter | 19340 | 0.04 | 2.13 | 9.47 | 0.24 |
| flood | flat | 16 | qrsd_wake_jitter | 19321 | 0.05 | 2.79 | 19.07 | 0.79 |
| control | prio | 10 | qrsd_cycle | 6784 | 0.09 | 0.21 | 2.11 | 0.20 |
| control | flat | 10 | qrsd_cycle | 6800 | 0.09 | 0.22 | 6.75 | 0.22 |
| control | prio | 10 | cycle_response | 6784 | 0.80 | 3.17 | 5.87 | 1.38 |
| control | flat | 10 | cycle_response | 6800 | 0.59 | 3.50 | 8.03 | 1.26 |
| control | prio | 10 | ecgd_tick_jitter | 1202 | 0.10 | 2.68 | 3.69 | 0.50 |
| control | flat | 10 | ecgd_tick_jitter | 1201 | 0.11 | 2.72 | 7.14 | 0.49 |
| control | prio | 10 | qrsd_wake_jitter | 12004 | 0.11 | 2.55 | 5.68 | 0.33 |
| control | flat | 10 | qrsd_wake_jitter | 12003 | 0.11 | 2.58 | 7.58 | 0.48 |
| control-busy | prio | 5 | qrsd_cycle | 3392 | 0.05 | 0.17 | 2.32 | 0.19 |
| control-busy | flat | 5 | qrsd_cycle | 3391 | 0.06 | 0.20 | 3.04 | 0.17 |
| control-busy | prio | 5 | qrsd_wake_jitter | 6004 | 0.02 | 1.13 | 6.02 | 1.16 |
| control-busy | flat | 5 | qrsd_wake_jitter | 6002 | 0.02 | 1.32 | 4.83 | 1.26 |

Only the time gatewayd was actually faulty ("hit" phase): freeze 668 s (prio) / 670 s (flat) over
266 / 265 injections, all ended by faultd's watchdog (266 / 265 kills); flood 22.6 s / 22.2 s over 781
injections each (gatewayd runs into its memory limit and crashes within about 30 ms). In the flood hit
windows qrsd_cycle p99 is 0.23 ms (prio) vs 3.02 ms (flat), cycle_response p99 4.45 vs 7.88 ms
(n = 253 / 237).

**Deadline misses: 0 in every run of both builds** (no detector update reached alarmd after the next
200 ms cycle was due; no ecgd tick ran after the next 500 ms tick was due).

### What this means

- With the priorities, a gatewayd spinning at 100% CPU barely shows in the pipeline's timing: freeze
  p50s and median run p99s are at or below the no-fault control's for every metric in the table except
  the p50 of sample_to_rules (1.48 vs 1.19 ms) and of beat_to_rules (935 vs 934 ms, which is
  algorithmic, see below).
- With every process at gatewayd's priority (SCHED_RR 10), each detector cycle waits behind
  gatewayd's round-robin time slices: cycle times cluster at 0 ms (cycles that ran
  before gatewayd's slice) and at about 8, 12 and 16 ms (whole 4 ms slices, mostly two or three), and
  the newest sample reaches the alarm rules 3.8x later (p50 5.63 vs 1.48 ms).
- Unfavourable to us: even flat, every update met the 200 ms deadline. The worst flat cycle response
  was 21.6 ms under the freeze and 12.3 ms under the flood, so on this load (one spinner, a single CPU)
  round-robin alone already kept every deadline. The priorities make the timing tighter (freeze median
  run p99: qrsd_cycle 0.16 vs 16.04 ms, cycle_response 1.16 vs 15.82 ms, qrsd_wake_jitter 0.23 vs
  4.06 ms), not the difference between meeting and missing deadlines. The thread storm below is the
  heavier load: from 4 spinning threads on, the flat build misses deadlines.
- The flood matters little to the pipeline in either build: gatewayd is faulty for only about 30 ms
  per injection.
- beat_to_rules (0.93-0.95 s p50, 1.54 s p99 under both faults, both builds) is algorithmic: a beat
  is classified once the next beat and 450 ms after its R peak are known, plus the 200 ms detector
  cycle. No priority changes it. detect_to_rules (qrsd emitting the beat to alarmd running the beat
  rules) is 0.01-0.03 ms p50 in every class of c1-c3.

## Thread storm: many threads of gatewayd spinning at once

The judge's question after the freeze result: is there a load where only the priorities keep the 200 ms
deadline? The freeze is one spinning thread. Here gatewayd has a fourth planted defect
(target/gatewayd/gatewayd.c, "thread storm"): a `find` request (which bed plays record 203?) runs on a
thread of its own, one thread per request, up to 64 at once, at gatewayd's own priority. Each worker
reads its request with the same JSON reader as everything else, so a request written with a `\u`
escape (`"2\u00303"`) hits the freeze defect: a burst of N such requests is N threads spinning at
100% CPU. gatewayd's main loop gets the CPU only in turn with them and then waits for them, so
gatewayd goes silent and faultd's watchdog kills it, as in the freeze. How much CPU the workers can
take is set by the scheduling, not by the defect: in the flat build, nothing bounds it; in builds with
gatewayd's budget, each worker gets 1 ms per 200 ms at priority 10 (below).

**Thread count: 32.** 32 requests are 1.3 KB, one TCP segment, so gatewayd reads the burst at once and
starts 32 threads (its own trace counts them: 32 in all 265 prio injections and all 80 flat ones of c4;
in the build with the priorities but without the budget, 28-31 in 3 of 68). A larger burst does not
always start more: with 64 requests per burst (sweep-budget below), the build without the budget
started 34 to 50 threads before its own workers starved its reader and the watchdog killed it; with
the budget, it started all 64 every time. The stacks are 32 KB, so 32 workers use 1 MB of gatewayd's
16 MB memory headroom.

**Result (16 runs per build, campaign c4, 60 s fault phase each):**

> While 32 threads of gatewayd spin, with Steadybeat's priorities 0 of 11208 detector updates missed the
> 200 ms deadline (release to alarm rules p99 2.6 ms, max 7.9 ms). With every process at gatewayd's
> priority and no budget 1014 of 2514 updates missed it (p99 11.3 s), ecgd handled 1573 of its 2113
> acquisition ticks (500 ms) after the next was due, and alarmd raised DETECTOR DOWN 282 times.

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| storm32 | prio | 16 | qrsd_cycle | 11208 | 0.04 | 0.17 | 4.19 | 0.17 |
| storm32 | flat | 16 | qrsd_cycle | 2514 | 1.85 | 10936 | 11761 | 10901 |
| storm32 | prio | 16 | cycle_response | 11208 | 0.57 | 2.58 | 7.87 | 1.12 |
| storm32 | flat | 16 | cycle_response | 2298 | 26.91 | 11307 | 12096 | 11147 |
| storm32 | prio | 16 | sample_to_rules | 11208 | 1.66 | 2.87 | 4.60 | 2.79 |
| storm32 | flat | 16 | sample_to_rules | 2298 | 4.05 | 10932 | 11506 | 10808 |
| storm32 | prio | 16 | ecgd_tick_late | 1983 | 0.31 | 2.52 | 5.61 | 0.86 |
| storm32 | flat | 16 | ecgd_tick_late | 2113 | 3814 | 10457 | 11825 | 10426 |
| storm32 | prio | 16 | qrsd_wake_jitter | 19803 | 0.02 | 1.83 | 7.43 | 0.21 |
| storm32 | flat | 16 | qrsd_wake_jitter | 9927 | 2675 | 11037 | 12829 | 11152 |
| storm32 | prio | 16 | detect_to_rules | 5747 | 0.01 | 0.04 | 1.54 | 0.04 |
| storm32 | flat | 16 | detect_to_rules | 6210 | 1.27 | 5608 | 11267 | 5676 |
| storm32 | prio | 16 | beat_to_rules | 5747 | 939.39 | 1555 | 1647 | 1559 |
| storm32 | flat | 16 | beat_to_rules | 6210 | 5432 | 12404 | 13741 | 12331 |

All in ms, fault phase. What else happened in the fault phases (prio / flat):

- deadline misses: detector updates 0 / 1014 (every flat run: 38-116); ecgd ticks 0 / 1573 (every flat run: 82-107)
- injections 265 / 80; gatewayd faulty 670 s / 981 s of 991 s / 1076 s (faultd, which ends the fault, runs
  at gatewayd's priority in both builds; with the flat build it waits behind the pipeline as well, so
  each storm lasts about 12 s instead of 2.5 s)
- alarmd's DETECTOR DOWN (a detector silent for 1.5 s): 0 / 282; time with no alarm evaluation (update gaps
  over 500 ms, alarmd's own count, 4 beds): 0 / 3730 bed-seconds of 4305; detectors restarted by the
  watchdog: 0 / 205; alarmd killed by faultd's watchdog: 0 / 7; ecgd killed by it: 0 / 2
- arrhythmia alarms raised in the fault phases (16 V-TACH and 16 TACHY in each build), trigger sample to
  alarm: 0.58-0.92 s / 0.64-11.8 s (median 1.4 s; 1 over the 10 s limit alarmd uses to count an alarm
  as on time)
- missed beats: 0 / 0 of 6672 (the R peaks every no-fault control run of campaigns c1 and c2 emitted, over
  the signal all runs cover, `missed_beats`): detectors that are late or restarted resume from their
  checkpoint and catch up, so beats reach the alarm rules late (beat_to_rules above), not never
- only the hit windows (each injection until the new gatewayd serves): qrsd_cycle p99 0.17 ms (prio) vs
  11.2 s (flat), cycle_response p99 1.8 ms vs 11.6 s

**Where misses start (sweep, 2 runs per build per count, same images; the 32 row is c4):** release to alarm rules:

| threads | flat p99 | flat max | flat misses | prio p99 | prio misses |
|---|---|---|---|---|---|
| 1 | 15.7 ms | 19.8 ms | 0 | 0.97 ms | 0 |
| 2 | 31.9 ms | 48.3 ms | 0 | 1.17 ms | 0 |
| 4 | 105 ms | 273 ms | 2 | 2.46 ms | 0 |
| 8 | 1.3 s | 1.6 s | 271 | 4.44 ms | 0 |
| 16 | 4.4 s | 4.6 s | 271 (+97 ecgd ticks) | 3.41 ms | 0 |
| 32 (c4, 16 runs) | 11.3 s | 12.1 s | 1014 (+1573 ecgd ticks) | 2.58 ms | 0 |

One spinning thread (the freeze above, 15.8 ms p99, or storm1, 15.7 ms p99) costs the flat build about
16 ms; each waiting point of a detector cycle (reading /dev/ecg, beatnet per beat, alarmd) waits behind
every spinning thread's 4 ms round-robin slice, so the delay grows with the thread count. The first misses
came at 4 threads (2 updates, in one of the two runs); from 8 on, the flat build missed deadlines in every
run (121-150 per run in the sweep, 38-116 in c4). The prio build stayed far below the deadline at every
count (p99 0.97-4.4 ms): all its pipeline processes run above gatewayd's priority 10.

What does not favour us:
- faultd (the watchdog that ends the storm) runs at gatewayd's priority in both builds, so with the
  priorities the storm still lasts 2.5 s per injection; nothing in the pipeline depends on that, but a
  faultd above gatewayd would end it sooner.
- The prio maxima (7.9 ms release to rules, 7.4 ms wake jitter) are larger than the prio no-fault
  controls' on the same images (c1 and c2 controls: 5.9 ms / 5.7 ms) and of the size of the flat
  controls' (8.0 ms / 7.6 ms), which we put down to the shared host (see Caveats).
- The prio sweep's p99 (0.97-4.4 ms) is higher than in the previous build's sweep (0.9-1.4 ms), where
  gatewayd had no budget. Side by side, with 32 threads (c6 below), the budget made no difference to
  the prio build (cycle_response p99 1.10 vs 0.99 ms), so we do not think the budget causes it; with 2
  runs per count we cannot tell it from host noise.
- The thread count is ours to choose; we did not pick the count from the results (the sweep shows the
  whole curve).

## Containment in gatewayd: a CPU budget (SCHED_SPORADIC) and send timeouts

Since commit 5c20cc4, gatewayd limits itself in two ways (target/gatewayd/gatewayd.c, blocks
"Scheduling" and "Couriers"; target/common/sbclient.c, `sb_send_timeout`):

- Every gatewayd thread runs SCHED_SPORADIC at its normal priority (10). The main thread and the two
  courier threads get 4 ms per 40 ms. Each find worker gets 1 ms per 200 ms, so 32 spinning workers
  take at most 16% of each 200 ms detector cycle at priority 10, and 64 take 32%. A thread that has
  used its budget runs at priority 2, below every Steadybeat process, until it is replenished.
  The main loop needs about 0.1 ms of CPU per 200 ms round (pidin times on the KVM guest: 30 ms in
  60 s with a page connected).
- Every message to alarmd or faultd is sent by a courier thread, with a 250 ms kernel timeout
  (TimerTimeout, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY). The main loop waits for the courier no
  longer than that. When alarmd hangs, gatewayd keeps streaming ECG and sends `{"t":"snap","b":N,"ok":0}`
  until alarmd answers again. alarmd's channel comes from name_attach, which sets _NTO_CHF_UNBLOCK,
  so a REPLY timeout cannot free a client by itself. A hung alarmd does not reach that case: the hang
  signal interrupts its MsgReceive, so the courier is SEND-blocked, and the SEND timeout frees it.
  The courier design also covers the REPLY case, because the main loop never waits on that thread.

The cost in memory: gatewayd can write 744 KB in the normal build (676 KB before; the two courier
threads' 32 KB stacks are most of the difference), and the one-process build 5,812 KB (5,744 KB before).

Four RT builds of one tree separate the budget from the priorities (`budget/summary.json` `priorities`
and `gatewayd_sched` hold what each process read back in the runs, for all four builds):

| build | image/build.sh flags | detectors | gatewayd |
|---|---|---|---|
| prio | RT_TRACE=1 | FIFO above gatewayd | sporadic |
| prio-nosp | RT_TRACE=1 NO_SPORADIC=1 | FIFO above gatewayd | RR 10 |
| flat-sp | RT_TRACE=1 FLAT_PRIO=1 | RR 10 | sporadic |
| flat | RT_TRACE=1 FLAT_PRIO=1 NO_SPORADIC=1 | RR 10 | RR 10 |

### The budget alone: flat-sp vs flat, thread storm of 32 (campaign c5, 16 runs each, side by side)

Each flat-sp run was started side by side with the flat run of the same seed, so both rows come from
one batch. The flat runs of c4 above are a separate batch of the same image; they agree with c5's
(1014 of 2514 misses there, 1004 of 2520 here). All of c5, c6 and c7 is in `budget/`; the rows below
come from `budget/summary.json`, and the missed beats from the same runs counted against
c1's and c2's no-fault controls in `runs/` (`budget/` has no no-fault control of its own, so `budget/summary.json` has no `missed_beats`).

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| storm32 | flat-sp | 16 | qrsd_cycle | 11211 | 0.06 | 5.98 | 17.54 | 5.94 |
| storm32 | flat | 16 | qrsd_cycle | 2520 | 1.98 | 10897 | 12186 | 10757 |
| storm32 | flat-sp | 16 | cycle_response | 11211 | 0.71 | 5.90 | 32.45 | 5.09 |
| storm32 | flat | 16 | cycle_response | 2283 | 26.64 | 11597 | 12325 | 11630 |
| storm32 | flat-sp | 16 | sample_to_rules | 11211 | 1.62 | 5.28 | 19.21 | 4.66 |
| storm32 | flat | 16 | sample_to_rules | 2283 | 4.04 | 10816 | 11579 | 10667 |
| storm32 | flat-sp | 16 | ecgd_tick_late | 1990 | 0.66 | 2.93 | 6.34 | 1.95 |
| storm32 | flat | 16 | ecgd_tick_late | 2154 | 3714 | 10446 | 10882 | 10381 |
| storm32 | flat-sp | 16 | qrsd_wake_jitter | 19817 | 0.03 | 2.44 | 14.23 | 1.74 |
| storm32 | flat | 16 | qrsd_wake_jitter | 8461 | 1784 | 11230 | 12202 | 11199 |

In ms, fault phase. flat-sp / flat:

- deadline misses: detector updates 0 of 11211 / 1004 of 2520 (every flat run: 37-119); ecgd ticks 0 / 1581
- alarmd's DETECTOR DOWN: 0 / 270; time with no alarm evaluation: 0 / 3775 bed-seconds of 4348;
  detectors restarted by the watchdog: 0 / 233
- injections 268 / 80; faultd's watchdog replaced the spinning gatewayd once per injection in both, and
  in flat also killed alarmd 8 times and ecgd once
- arrhythmia alarms (16 V-TACH and 16 TACHY each), trigger sample to alarm: 0.57-0.91 s / 0.57-12.8 s
  (3 over 10 s)
- missed beats: 0 / 0 of 6672
- What flat-sp still pays is the workers' budgets themselves. At the detectors' own priority, up to
  32 ms in 200 ms of storm work is queued round-robin with qrsd, which gives the 6 ms qrsd_cycle p99.

### The budget with the priorities: prio vs prio-nosp, thread storm of 32 (campaign c6, 4 runs each, side by side)

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| storm32 | prio | 4 | qrsd_cycle | 2829 | 0.05 | 0.15 | 0.69 | 0.14 |
| storm32 | prio-nosp | 4 | qrsd_cycle | 2808 | 0.06 | 0.15 | 0.84 | 0.15 |
| storm32 | prio | 4 | cycle_response | 2829 | 0.77 | 1.10 | 5.21 | 1.08 |
| storm32 | prio-nosp | 4 | cycle_response | 2808 | 0.37 | 0.99 | 2.23 | 0.90 |
| storm32 | prio | 4 | sample_to_rules | 2829 | 1.40 | 2.71 | 2.94 | 2.47 |
| storm32 | prio-nosp | 4 | sample_to_rules | 2808 | 1.74 | 2.90 | 3.56 | 2.88 |
| storm32 | prio | 4 | ecgd_tick_late | 504 | 0.68 | 0.82 | 0.94 | 0.82 |
| storm32 | prio-nosp | 4 | ecgd_tick_late | 497 | 0.69 | 0.85 | 1.04 | 0.80 |
| storm32 | prio | 4 | qrsd_wake_jitter | 5009 | 0.02 | 0.14 | 5.03 | 0.14 |
| storm32 | prio-nosp | 4 | qrsd_wake_jitter | 4960 | 0.02 | 0.16 | 2.18 | 0.14 |

0 deadline misses, 0 DETECTOR DOWN and 0 missed beats (of 1668) in both. With the priorities, the
budget changes nothing measurable: the detectors already run above gatewayd. These rows are c6's
own (`budget/`); the prio storm rows of c4 (16 runs, `runs/`) are the prio build's main result.

### No-fault check: control-busy, flat-sp vs prio-nosp (campaign c7, 5 runs each, side by side)

| class | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| control-busy | flat-sp | 5 | qrsd_cycle | 3411 | 0.06 | 0.35 | 8.89 | 0.38 |
| control-busy | prio-nosp | 5 | qrsd_cycle | 3404 | 0.06 | 0.21 | 5.81 | 0.26 |
| control-busy | flat-sp | 5 | cycle_response | 3411 | 0.56 | 2.77 | 9.22 | 2.96 |
| control-busy | prio-nosp | 5 | cycle_response | 3404 | 0.62 | 2.61 | 10.15 | 2.40 |
| control-busy | flat-sp | 5 | sample_to_rules | 3411 | 1.14 | 2.77 | 11.26 | 2.77 |
| control-busy | prio-nosp | 5 | sample_to_rules | 3404 | 1.54 | 2.94 | 6.22 | 2.75 |
| control-busy | flat-sp | 5 | ecgd_tick_jitter | 600 | 0.02 | 2.13 | 4.48 | 2.12 |
| control-busy | prio-nosp | 5 | ecgd_tick_jitter | 600 | 0.02 | 2.52 | 3.03 | 1.60 |
| control-busy | flat-sp | 5 | qrsd_wake_jitter | 6004 | 0.02 | 1.86 | 4.60 | 1.82 |
| control-busy | prio-nosp | 5 | qrsd_wake_jitter | 6000 | 0.02 | 1.86 | 9.34 | 1.78 |

No missed deadline. An earlier pilot had shown about 4 ms wake jitter p99 in a sporadic build's
controls, in a batch run while the host was loaded by other jobs. Side by side it did not reproduce:
qrsd_wake_jitter p99 1.86 ms in both. (c3's prio and flat control-busy rows, 1.13 and 1.32 ms, are a
separate batch.)

### Sweep of the storm size, with and without the budget (flat priorities, 2 runs per build per count)

`sweep-budget/threads-N/`, flat-sp and flat side by side. Release to alarm rules:

| threads | flat-sp p99 | flat-sp max | flat-sp misses | flat p99 | flat max | flat misses | flat DETECTOR DOWN | flat bed-s without an update |
|---|---|---|---|---|---|---|---|---|
| 4 | 2.61 ms | 4.20 ms | 0 | 97.4 ms | 181 ms | 0 | 0 | 3.6 |
| 8 | 4.61 ms | 7.98 ms | 0 | 854 ms | 1.5 s | 290 | 0 | 118.3 |
| 16 | 4.62 ms | 7.42 ms | 0 | 4.0 s | 4.4 s | 366 (+101 ecgd ticks) | 77 | 329.9 |
| 32 | 4.07 ms | 5.33 ms | 0 | 11.1 s | 11.1 s | 162 (+199 ecgd ticks) | 36 | 455.4 |
| 64 | 7.61 ms | 17.6 ms | 0 | 12.5 s | 12.6 s | 86 (+244 ecgd ticks) | 24 | 531.3 |

With the budget, no deadline was missed at any count, up to 64 threads (p99 2.6-7.6 ms). Without it,
the first misses came at 8 threads (161 and 129 in the two runs). In `sweep/` (prio vs flat, a
separate batch) the flat build's first misses came at 4 threads, so the threshold sits around 4 to 8.
At 4 threads the flat runs here missed no deadline, but alarmd still counted 3.6 bed-seconds without a
detector update. Without the budget, flat misses fall again at 32 and 64 threads because the starved
detectors ran far fewer cycles at all, not because they kept up; at 32 and 64 faultd's watchdog also
killed alarmd (1 and 2 times).

### alarmd hang: does the ECG keep reaching the page? (`hang/`)

tools/rt_hangcheck.py boots an image, connects as the page's server does, and hangs alarmd 5 times,
10 s apart (alarmd answers no one until faultd's watchdog kills it and SLM restarts it). `hang-new.json`:
the normal image of this build; `hang-old.json`: the normal image of the previous build (commit
88b9cf9), in which gatewayd sent to alarmd from its main loop with no timeout.

| | this build | previous build |
|---|---|---|
| ECG messages per second during a hang | 16-20 (no hang: 20) | 0-8 (no hang: 16-20) |
| longest gap between ECG messages | 0.45 s (no hang: 0.2 s) | 2.25-3.25 s (no hang: 0.2 s) |
| first `ok:0` snapshot after the hang | 0.46 s | 2.25-3.25 s |
| hang until snapshots ok again (alarmd replaced) | 2.72-3.98 s | 2.45-3.45 s |
| connection drops, gatewayd restarts | 0, 0 | 0, 0 |

In the previous build the page's ECG stopped for most of the time alarmd was hung (2.25-3.25 s of 2.45-3.45 s); now gatewayd gives up on
alarmd after 250 ms, keeps the ECG flowing and tells the page that the alarm state is stale.

## Method

**Builds.** One source tree (commit 5c20cc4), four RT image builds (image/build.sh), plus the normal one:

| build | flags | ecgd | alarmd | qrsd x4 | beatnet | faultd | gatewayd |
|---|---|---|---|---|---|---|---|
| normal (shipped) | none | FIFO 30 | FIFO 28 | FIFO 25 | RR 20 | RR 10 | SPORADIC 10 |
| prio (measured) | RT_TRACE=1 | FIFO 30 | FIFO 28 | FIFO 25 | RR 20 | RR 10 | SPORADIC 10 |
| prio-nosp (measured) | RT_TRACE=1 NO_SPORADIC=1 | FIFO 30 | FIFO 28 | FIFO 25 | RR 20 | RR 10 | RR 10 |
| flat-sp (measured) | RT_TRACE=1 FLAT_PRIO=1 | RR 10 | RR 10 | RR 10 | RR 10 | RR 10 | SPORADIC 10 |
| flat (measured) | RT_TRACE=1 FLAT_PRIO=1 NO_SPORADIC=1 | RR 10 | RR 10 | RR 10 | RR 10 | RR 10 | RR 10 |

The priorities in the table are the ones each process read back with pthread_getschedparam inside
the measured runs (`priorities` in `summary.json` for prio and flat, in `budget/summary.json` for all four); RR 10 is what SLM gives every process it starts.
FLAT_PRIO=1 changes only one thing: no process raises its own priority (target/common/sbtrace.h
`sb_sched`), and the timer pulses of ecgd and alarmd, which use the process's priority, follow it.
NO_SPORADIC=1 leaves every gatewayd thread at SLM's RR 10 instead of its budget. RT_TRACE=1 adds the
timestamps and nothing else. The normal build is unchanged: without the flags every trace call
compiles to nothing and `sb_sched` is the same pthread_setschedparam call as before. Campaigns c1-c4
and the sweep compare prio with flat, so they change the priorities and the budget together; c5-c7
and the budget sweep separate the two.

**Trace.** Each process writes records into a 65536-entry ring in shared memory (`/steadybeat-rt`,
target/common/sbtrace.h) with CLOCK_MONOTONIC from its own code: ecgd's 500 ms acquisition tick
(handler start and nominal expiry), each qrsd's 200 ms cycle (the absolute time it slept until, wake-up,
update delivered to alarmd), every beat (R-peak sample index, emit time), alarmd's 200 ms tick, update
received and rules done, beat rules run, faultd's watchdog kills, gatewayd starts, gatewayd's find
worker threads (thread storm), and the runner's phase marks. gatewayd dumps the ring on the `{"cmd":"rt"}` request at the end of a run. No run
overflowed the ring (largest: 7558 records). Nothing is timed from the host.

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
- **control-busy**: as control, plus a busy loop at priority 1 (below every Steadybeat process in all
  builds) started from the serial shell, so the virtual CPU never idles. A check on the controls
  (see Caveats).

Same seeds (flood request contents) and the same ECG records on both builds of a campaign. Each run of
the first build was started side by side with the run of the second build of the same class and seed,
at most 4 QEMU at once, on a shared 12-core Linux host. Seven campaigns: c1 prio vs flat, freeze/flood
seeds 1-8 and control 1-5; c2 the same, seeds 9-16 and control 6-10; c3 control-busy 1-5; c4 storm runs
1-16 per build (the storm has no random content; the seed only numbers the run); c5 flat-sp vs flat,
storm 1-16; c6 prio vs prio-nosp, storm 1-4; c7 flat-sp vs prio-nosp, control-busy 1-5. 176 runs, all
completed: `runs/` holds c1-c4 (126 runs, prio and flat; `summary.json`), `budget/` holds c5-c7 (50
runs, all four builds; `budget/summary.json`). Then the thread-count sweeps: prio vs flat at 1, 2, 4,
8 and 16 threads, and flat-sp vs flat at 4, 8, 16, 32 and 64 threads, 2 runs per build each (40 runs,
all completed), in `sweep/threads-N/` and `sweep-budget/threads-N/`.

All images, for every campaign, sweep and the hang check (except its previous-build image), were built
from one tree (commit 5c20cc4): the same target code, including the thread storm (gatewayd's find
command, one trace kind), gatewayd's budget and couriers, and faultd's watchdog rule (it counts a
server's CPU time for a full second before calling it spinning).

## Metrics (all from the target's trace; summary.json is in µs, numbers.json in ms)

- `ecgd_tick_late`, `alarmd_tick_late`, `qrsd_wake_late`: handler start or wake-up minus the nominal expiry
  (ecgd: armed time + k x 500 ms; alarmd: + k x 200 ms; qrsd: the absolute time it slept until).
  ecgd and alarmd stamp each tick with the nearest expiry, which is wrong once a tick is more than half
  a period late (in the flat storm runs);
  rt_summary.py counts the expiries instead (each handler run serves the one after the previous run's:
  the flat storm runs handled as many ecgd ticks as expiries passed, and lateness was back at about
  1 ms after the fault). For every other run of c1-c3 both give the same numbers.
- `*_jitter`: the same lateness minus its smallest value in that run, per timer (per bed for qrsd),
  the minimum taken over the measured part of the run (10 s before the fault phase to its end).
  QNX expires timers on its 1 ms clock tick, so every timer has a constant 0-1 ms offset set by when
  it was armed; the jitter is what varies.
- `qrsd_cycle`: qrsd wake-up to its update delivered to alarmd (read /dev/ecg, detect, classify
  with beatnet, MsgSend to alarmd), for cycles that sent an update (one with new beats, or 250 ms
  after the last one; about 56% of cycles).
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

`summary.json` (over `runs/`, c1-c4, builds prio and flat) and `budget/summary.json` (over `budget/`,
c5-c7, all four builds) are both tools/rt_summary.py output with the same fields.

- `units`: "microseconds". `priorities`: per build, each process's policy and priority as it read them
  in the run. `headline`, `method_html`: text for the page, generated from the table.
- `gatewayd_sched`: per build, the scheduling gatewayd reported at start (policy, budgets) and how many runs reported it. `table`["BUILD/CLASS/PHASE"]: `build` (prio|prio-nosp|flat-sp|flat), `cls` (control|control-busy|freeze|flood|stormN),
  `phase` (fault: the 60 s fault phase; hit: from each injection until the replacement gatewayd
  started; pre: the 10 s before the fault phase), `runs`, `metrics`[metric] = {n, p50, p90, p99, p999,
  max, mean} over all events of all runs (nearest-rank percentiles). Fault rows also have:
  `run_max` and `run_p99` (per run, in the order of `runs`), `median_run_p99` (the middle value; the
  upper one of the two for an even count), `deadline_misses` {qrsd_cycle, ecgd_tick}, `injections`,
  `hit_s` (total faulty seconds), `fault_s`, `watchdog_kills` (faultd kills in the fault phase),
  `watchdog_kills_by` (per server), `deadline_misses_fault` (fault phase only), `missed_beats` {ref,
  missing, extra} (only when the directory has no-fault controls, so not in `budget/summary.json`), `workers` (storm: find threads running per injection, count of injections), `worker_sched` (the find threads' policy and priority),
  `alarms_on` (alarms raised by type), `alarm_latency_ms`, `snap_delta` (alarmd's counters, summed).
  `headline_storm32`: the storm's headline.
- `runs`[]: per run `run` (directory name), `build`, `cls`, `seed`, `injections`, `fault_s`, `hit_s`,
  `procs`, `watchdog_kills`, `gatewayd_starts_in_fault`, `deadline_misses`, `records` (trace
  records), `ring_overrun` (false in all), `metrics`[metric] {fault, hit} distributions.

`runs/BUILD-CLASS-SEED/` and `budget/BUILD-CLASS-SEED/`: `rt.json.gz` (every trace record: [index, t_ns, kind, bed, a, b], kinds in
target/common/sbtrace.h, plus the ring end), `trial.json.gz` (the runner's settings and its log, host
clock), `serial.log.gz` (the QNX console). `sweep/threads-N/` holds the sweep's runs in the same layout
and their own `summary.json` (class stormN, no controls, so no `missed_beats`); so does `sweep-budget/threads-N/`.

## Caveats and results that do not favour us

- **Host noise sets the maxima.** The guest shares a 12-core host (up to 4 VMs at once). Some prio runs
  show millisecond spikes (freeze seeds 9, 12 and 13: cycle_response max 8.0-12.0 ms, qrsd_wake_jitter
  max 7.1-11.1 ms; the other 13 prio freeze runs stayed under 6.7 ms and 3.6 ms), and the no-fault
  controls show them too (control seeds 8-10: cycle_response max 5.6-5.9 ms prio; flat controls up to
  8.0 ms). Pooled p99s mix this in, so we also give the median run p99. We could not remove it from
  inside the guest.
- **The no-fault controls have more jitter than the prio freeze runs.** qrsd_wake_jitter median run p99:
  control 0.33 ms (prio) / 0.48 ms (flat), control-busy 1.16 / 1.26 ms, prio freeze 0.23 ms (pooled p99:
  control 2.55 / 2.58 ms, prio freeze 0.93 ms). control-busy, run to test whether the host is slow to wake
  an idle virtual CPU, is worse, not better, so idle wake-ups do not explain it. It is about the same in
  both builds, so it does not change the prio vs flat comparison. We have not found its cause.
- **Not every comparison is side by side.** c5 (flat-sp vs flat) and c6 (prio vs prio-nosp) are; c4's
  flat and c5's flat are separate batches of the same image, and so are the two sweeps. Where we
  compare across batches, we say so.
- Timer lateness includes a constant 0-1 ms set by QNX's 1 ms tick; the jitter metrics subtract it.
- Under the freeze and the flood even the flat build met every deadline (above).
- Flood windows are short (about 1.4 s of hit time per run), so its hit-phase n is small.
- The measurement build differs from the shipped one: the trace ring (2 MB shared) shows up in
  gatewayd's probe as "writable 2796 KB (shared 2052 KB)"; gatewayd maps it before it sets its memory
  limit, so the flood hits the same limit.
- An earlier prio smoke run (before the first campaign, not in this data): faultd's watchdog killed
  gatewayd at boot, before any injection (blocked in REPLY). In this data every watchdog kill falls in
  a fault phase.

## Product changes

Two, both in gatewayd. The thread storm's `find` request is a planted defect, in the shipped build
like the recall replay's defects. The CPU budget and the courier threads (above) are a real change:
with the priorities they change nothing measurable in the pipeline's timing (c6), but they keep a
storm from starving the detectors if the priorities are ever lost (c5, sweep-budget), and they keep the
page's ECG flowing while alarmd hangs (hang/). The dominant pipeline latency is the detector's
algorithmic look-ahead (about 0.9-1.5 s, beat_to_rules), and with the priorities the scheduling part
(sample_to_rules, 1.3-1.7 ms p50, 2.7-3.0 ms p99) does not change under any fault.
The measurement code compiles away in the normal build: target/common/sbtrace.h (trace ring and
`sb_sched`), trace points in ecgd, qrsd, alarmd, beatnet, faultd and gatewayd (plus gatewayd's `rt`
and `rtmark` commands), and image/build.sh's RT_TRACE, FLAT_PRIO and NO_SPORADIC flags.

## Reproduce

Builds (on the build box, one at a time, from one tree; the normal build last so image/vm/output is
the shipped one):

    source $QNX_SDP/qnxsdp-env.sh
    export QNX_SDP ECG_DIR      # the SDK and the MIT-BIH records
    b() { n=$1; shift; env "$@" nice -n 10 image/build.sh && mkdir -p img/$n && cp image/vm/output/{ifs.bin,disk-qemu.qcow2} img/$n/; }
    b rt-prio RT_TRACE=1
    b rt-prio-nosp RT_TRACE=1 NO_SPORADIC=1
    b rt-flat-sp RT_TRACE=1 FLAT_PRIO=1
    b rt-flat RT_TRACE=1 FLAT_PRIO=1 NO_SPORADIC=1
    nice -n 10 image/build.sh

Runs (on a KVM host with tools/ and image/run-qemu.sh of this repo, the four image directories, the
normal image in image/vm/output, and the previous build's normal image in img/old-vm-88b9cf9):

    tools/rt_campaign.sh img/rt-prio img/rt-flat out/rt/c1 8 5 4
    tools/rt_campaign.sh img/rt-prio img/rt-flat out/rt/c2 "9 16" "6 10" 4
    FAULTS=" " CONTROLS=control-busy tools/rt_campaign.sh img/rt-prio img/rt-flat out/rt/c3 0 5 4
    FAULTS=storm RT_OPTS="--threads 32" tools/rt_campaign.sh img/rt-prio img/rt-flat out/rt/c4 16 0 4
    FAULTS=storm RT_OPTS="--threads 32" A_NAME=flat-sp B_NAME=flat tools/rt_campaign.sh img/rt-flat-sp img/rt-flat out/rt/c5 16 0 4
    FAULTS=storm RT_OPTS="--threads 32" A_NAME=prio B_NAME=prio-nosp tools/rt_campaign.sh img/rt-prio img/rt-prio-nosp out/rt/c6 4 0 4
    FAULTS=" " CONTROLS=control-busy A_NAME=flat-sp B_NAME=prio-nosp tools/rt_campaign.sh img/rt-flat-sp img/rt-prio-nosp out/rt/c7 0 5 4
    python3 tools/rt_hangcheck.py --image image/vm/output --hangs 5 --gap 10 --out out/hang-new.json
    python3 tools/rt_hangcheck.py --image img/old-vm-88b9cf9 --hangs 5 --gap 10 --out out/hang-old.json
    for N in 1 2 4 8 16; do FAULTS=storm RT_OPTS="--threads $N" tools/rt_campaign.sh img/rt-prio img/rt-flat out/rt/sweep$N 2 0 4; done
    for N in 4 8 16 32 64; do FAULTS=storm RT_OPTS="--threads $N" A_NAME=flat-sp B_NAME=flat tools/rt_campaign.sh img/rt-flat-sp img/rt-flat out/rt/sweepsp$N 2 0 4; done

Collect and summarise (trial.json is gzipped here only to keep this directory small). c1-c4 go into
evidence/realtime/runs, c5-c7 into evidence/realtime/budget (run names are unique within each), each
sweep count N into evidence/realtime/sweep/threads-N or sweep-budget/threads-N:

    put() { mkdir -p $2; cp $1/rt.json.gz $1/serial.log.gz $2/; gzip -9c $1/trial.json > $2/trial.json.gz; }
    for c in c1 c2 c3 c4; do for d in out/rt/$c/*/; do put $d evidence/realtime/runs/$(basename $d); done; done
    for c in c5 c6 c7; do for d in out/rt/$c/*/; do put $d evidence/realtime/budget/$(basename $d); done; done
    python3 tools/rt_summary.py evidence/realtime/runs --out evidence/realtime/summary.json
    python3 tools/rt_summary.py evidence/realtime/budget --out evidence/realtime/budget/summary.json
    for N in 1 2 4 8 16; do s=evidence/realtime/sweep/threads-$N
      for d in out/rt/sweep$N/*/; do put $d $s/$(basename $d); done
      python3 tools/rt_summary.py $s --out $s/summary.json; done
    for N in 4 8 16 32 64; do s=evidence/realtime/sweep-budget/threads-$N
      for d in out/rt/sweepsp$N/*/; do put $d $s/$(basename $d); done
      python3 tools/rt_summary.py $s --out $s/summary.json; done
    mkdir -p evidence/realtime/hang && cp out/hang-new.json out/hang-old.json evidence/realtime/hang/
    # missed beats of c5-c7: budget/ with c1's and c2's no-fault controls
    mkdir -p out/mb && for d in evidence/realtime/budget/*/ evidence/realtime/runs/*-control-[0-9]*/; do ln -s $PWD/$d out/mb/$(basename $d); done
    python3 tools/rt_summary.py out/mb --out out/mb.json
    # make_numbers.py also reads budget/summary.json and the sweeps' summaries next to --realtime's
    python3 tools/make_numbers.py evidence/qnx-detector web/numbers.json --counterfactual evidence/campaigns/cf41/compare.json --recalls evidence/recalls/summary.json data/recalls.json --realtime evidence/realtime/summary.json --hang evidence/realtime/hang/hang-new.json evidence/realtime/hang/hang-old.json evidence/campaigns/s51/campaign.json evidence/campaigns/s52/campaign.json
