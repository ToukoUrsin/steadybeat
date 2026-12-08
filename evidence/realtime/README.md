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

> While gatewayd spins in the freeze fault, a detector cycle takes 29 µs (p50) / 165 µs (p99) with Steadybeat's priorities and 8.0 ms / 16.0 ms when every process runs at gatewayd's priority (but for faultd's watchdog tick and heartbeat pulses); release-to-alarm-rules p99 1.2 ms vs 15.8 ms (11233 and 11229 cycles, 16 runs per build, 0 missed 200 ms deadlines in either).

Here "Steadybeat's priorities" is the `prio` build, which also has gatewayd's CPU budget, and "every
process at gatewayd's priority" is the `flat` build: every process at gatewayd's priority (10), except
faultd's watchdog tick (15) and the heartbeat pulses to faultd (16), which are the same in every build,
and no budget (see Method). Under a heavier load, 32 threads of gatewayd spinning at once, the flat
build misses the 200 ms deadline and the prio build does not: see [Thread storm](#thread-storm-many-threads-of-gatewayd-spinning-at-once). Which of
the two (priorities or budget) does the work is in
[Containment in gatewayd](#containment-in-gatewayd-a-cpu-budget-sched_sporadic-and-send-timeouts).

Fault phase (60 s per run, every event in it pooled), in ms. "med run p99" is the median over runs
of each run's own p99; it is less affected by host noise than the pooled p99 (see Caveats).

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| freeze | prio | 16 | qrsd_cycle | 11233 | 0.03 | 0.17 | 1.46 | 0.17 |
| freeze | flat | 16 | qrsd_cycle | 11229 | 8.00 | 16.04 | 24.95 | 16.04 |
| freeze | prio | 16 | cycle_response | 11233 | 0.74 | 1.23 | 2.31 | 1.16 |
| freeze | flat | 16 | cycle_response | 11229 | 6.75 | 15.80 | 24.76 | 15.84 |
| freeze | prio | 16 | sample_to_rules | 11233 | 1.40 | 3.00 | 4.05 | 2.67 |
| freeze | flat | 16 | sample_to_rules | 11229 | 5.55 | 11.07 | 20.53 | 11.08 |
| freeze | prio | 16 | ecgd_tick_jitter | 1999 | 0.04 | 0.29 | 0.54 | 0.24 |
| freeze | flat | 16 | ecgd_tick_jitter | 1996 | 0.25 | 3.08 | 3.29 | 3.05 |
| freeze | prio | 16 | qrsd_wake_jitter | 19889 | 0.01 | 0.23 | 1.36 | 0.22 |
| freeze | flat | 16 | qrsd_wake_jitter | 19863 | 1.00 | 3.10 | 9.85 | 3.08 |
| freeze | prio | 16 | beat_to_rules | 5774 | 941.88 | 1536 | 1646 | 1528 |
| freeze | flat | 16 | beat_to_rules | 5764 | 945.88 | 1540 | 1646 | 1540 |
| flood | prio | 16 | qrsd_cycle | 10928 | 0.03 | 0.16 | 1.69 | 0.17 |
| flood | flat | 16 | qrsd_cycle | 10912 | 0.03 | 0.42 | 6.38 | 0.46 |
| flood | prio | 16 | cycle_response | 10928 | 0.55 | 1.18 | 17.81 | 1.09 |
| flood | flat | 16 | cycle_response | 10912 | 0.56 | 1.69 | 15.89 | 1.68 |
| flood | prio | 16 | ecgd_tick_jitter | 1932 | 0.05 | 0.32 | 8.38 | 0.25 |
| flood | flat | 16 | ecgd_tick_jitter | 1931 | 0.05 | 0.53 | 13.33 | 0.43 |
| flood | prio | 16 | qrsd_wake_jitter | 19311 | 0.05 | 0.23 | 23.39 | 0.23 |
| flood | flat | 16 | qrsd_wake_jitter | 19295 | 0.05 | 1.02 | 15.27 | 0.52 |
| control | prio | 10 | qrsd_cycle | 6792 | 0.12 | 0.23 | 2.28 | 0.23 |
| control | flat | 10 | qrsd_cycle | 6796 | 0.12 | 0.24 | 8.01 | 0.23 |
| control | prio | 10 | cycle_response | 6792 | 0.78 | 1.53 | 3.30 | 1.30 |
| control | flat | 10 | cycle_response | 6796 | 0.73 | 1.39 | 8.64 | 1.16 |
| control | prio | 10 | ecgd_tick_jitter | 1200 | 0.16 | 0.50 | 0.57 | 0.43 |
| control | flat | 10 | ecgd_tick_jitter | 1200 | 0.16 | 0.48 | 0.70 | 0.46 |
| control | prio | 10 | qrsd_wake_jitter | 12000 | 0.15 | 0.43 | 0.72 | 0.35 |
| control | flat | 10 | qrsd_wake_jitter | 12002 | 0.16 | 0.45 | 7.26 | 0.44 |
| control-busy | prio | 5 | qrsd_cycle | 3397 | 0.03 | 0.06 | 0.39 | 0.06 |
| control-busy | flat | 5 | qrsd_cycle | 3397 | 0.03 | 0.07 | 1.40 | 0.06 |
| control-busy | prio | 5 | qrsd_wake_jitter | 6004 | 0.01 | 0.07 | 0.21 | 0.05 |
| control-busy | flat | 5 | qrsd_wake_jitter | 6007 | 0.00 | 0.07 | 0.43 | 0.06 |

Only the time gatewayd was actually faulty ("hit" phase): freeze 669 s (prio) / 670 s (flat) over
269 / 267 injections, all ended by faultd's watchdog (269 / 267 kills); flood 19.1 s / 18.1 s over 784
injections each (gatewayd runs into its memory limit and crashes within about 25 ms). In the flood hit
windows qrsd_cycle p99 is 0.31 ms (prio) vs 2.24 ms (flat), cycle_response p99 13.54 vs 5.82 ms
(n = 196 / 201); the prio cycle_response p99 comes from one run (seed 10, see Caveats).

**Deadline misses: 0 in every run of both builds** (no detector update reached alarmd after the next
200 ms cycle was due; no ecgd tick ran after the next 500 ms tick was due).

### What this means

- With the priorities, a gatewayd spinning at 100% CPU barely shows in the pipeline's timing: freeze
  p50s and median run p99s are at or below the no-fault control's for every metric in the table except
  the p50 of beat_to_rules (942 vs 929 ms, which is algorithmic, see below).
- With every process at gatewayd's priority (SCHED_RR 10) but faultd's watchdog tick and heartbeats,
  each detector cycle waits behind gatewayd's round-robin time slices: cycle times cluster at 0 ms
  (cycles that ran before gatewayd's slice) and at about 8, 12 and 16 ms (whole 4 ms slices, mostly two
  or three), and the newest sample reaches the alarm rules 4.0x later (p50 5.55 vs 1.40 ms).
- Unfavourable to us: even flat, every update met the 200 ms deadline. The worst flat cycle response
  was 24.8 ms under the freeze and 15.9 ms under the flood, so on this load (one spinner, a single CPU)
  round-robin alone already kept every deadline. The priorities make the timing tighter (freeze median
  run p99: qrsd_cycle 0.17 vs 16.04 ms, cycle_response 1.16 vs 15.84 ms, qrsd_wake_jitter 0.22 vs
  3.08 ms), not the difference between meeting and missing deadlines. The thread storm below is the
  heavier load: in the sweep, the flat build first misses deadlines at 16 spinning threads.
- The flood matters little to the pipeline in either build: gatewayd is faulty for only about 25 ms
  per injection.
- beat_to_rules (0.93-0.95 s p50, 1.54-1.55 s p99 under both faults, both builds) is algorithmic: a
  beat is classified once the next beat and 450 ms after its R peak are known, plus the 200 ms detector
  cycle. No priority changes it. detect_to_rules (qrsd emitting the beat to alarmd running the beat
  rules) is 0.01-0.04 ms p50 in every class of c1-c3.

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
starts 32 threads (its own trace counts them: 32 in all 263 prio injections of c4 and in 263 of the 271
flat ones, 22-31 in the other 8; in the build with the priorities but without the budget, 27 in 2 of
68). A larger burst does not always start more: with 64 requests per burst (sweep-budget below), the
build without the budget started 32 to 37 threads before its own workers starved its reader and the
watchdog killed it; with the budget, it started all 64 every time. The stacks are 32 KB, so 32 workers
use 1 MB of gatewayd's 16 MB memory headroom.

**Result (16 runs per build, campaign c4, 60 s fault phase each):**

> While 32 threads of gatewayd spin, with Steadybeat's priorities 0 of 11193 detector updates missed the
> 200 ms deadline (release to alarm rules p99 1.0 ms, max 1.4 ms). With every process at gatewayd's
> priority but faultd's watchdog tick and heartbeats, and no budget, 5735 of 10344 updates missed it
> (p99 1.4 s). ecgd missed none of its 500 ms acquisition ticks and alarmd raised no DETECTOR DOWN, but
> alarmd counted 1076 bed-seconds without a detector update.

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| storm32 | prio | 16 | qrsd_cycle | 11193 | 0.03 | 0.14 | 0.40 | 0.14 |
| storm32 | flat | 16 | qrsd_cycle | 10344 | 144.05 | 552.00 | 768.02 | 552.00 |
| storm32 | prio | 16 | cycle_response | 11193 | 0.56 | 1.04 | 1.36 | 1.01 |
| storm32 | flat | 16 | cycle_response | 10342 | 179.21 | 1402 | 1576 | 1402 |
| storm32 | prio | 16 | sample_to_rules | 11193 | 1.63 | 3.00 | 3.35 | 2.74 |
| storm32 | flat | 16 | sample_to_rules | 10344 | 78.14 | 350.63 | 578.56 | 351.37 |
| storm32 | prio | 16 | ecgd_tick_late | 1985 | 0.68 | 1.03 | 1.37 | 0.87 |
| storm32 | flat | 16 | ecgd_tick_late | 1999 | 52.06 | 127.72 | 128.76 | 127.35 |
| storm32 | prio | 16 | qrsd_wake_jitter | 19762 | 0.01 | 0.19 | 0.62 | 0.19 |
| storm32 | flat | 16 | qrsd_wake_jitter | 19938 | 72.02 | 1216 | 1381 | 1213 |
| storm32 | prio | 16 | detect_to_rules | 5737 | 0.01 | 0.04 | 0.17 | 0.04 |
| storm32 | flat | 16 | detect_to_rules | 5783 | 0.01 | 112.07 | 240.00 | 112.01 |
| storm32 | prio | 16 | beat_to_rules | 5737 | 929.33 | 1547 | 1645 | 1552 |
| storm32 | flat | 16 | beat_to_rules | 5783 | 1111 | 1857 | 2327 | 1868 |

All in ms, fault phase. What else happened in the fault phases (prio / flat):

- deadline misses: detector updates 0 / 5735 (every flat run: 341-377); ecgd ticks 0 / 0
- injections 263 / 271; gatewayd faulty 671 s / 670 s of 988 s / 997 s. faultd, which ends the fault,
  runs at RR 10 like gatewayd in both builds, but handles its watchdog tick at 15, above gatewayd and
  its workers, so each storm lasts about 2.5 s in both (2.55 s / 2.47 s per injection)
- alarmd's DETECTOR DOWN (a detector silent for 1.5 s): 0 / 0; time with no alarm evaluation (update gaps
  over 500 ms, alarmd's own count, 4 beds): 0 / 1076 bed-seconds of 3989; detectors restarted by the
  watchdog: 0 / 0; faultd's watchdog killed only gatewayd (263 / 271 times), never alarmd or ecgd
- arrhythmia alarms raised in the fault phases (16 V-TACH and 16 TACHY in each build), trigger sample to
  alarm: 0.58-0.92 s / 0.57-1.67 s (median 1.03 s; none over the 10 s limit alarmd uses to count an
  alarm as on time)
- missed beats: 0 / 0 of 6736 (the R peaks every no-fault control run of campaigns c1 and c2 emitted, over
  the signal all runs cover, `missed_beats`): detectors that run late catch up, so beats reach the
  alarm rules late (beat_to_rules above), not never
- only the hit windows (each injection until the new gatewayd serves): qrsd_cycle p99 0.08 ms (prio) vs
  552 ms (flat), cycle_response p99 0.99 ms vs 1.4 s

**Where misses start (sweep, 2 runs per build per count, same images; the 32 row is c4):** release to alarm rules:

| threads | flat p99 | flat max | flat misses | prio p99 | prio misses |
|---|---|---|---|---|---|
| 1 | 15.7 ms | 19.9 ms | 0 | 1.11 ms | 0 |
| 2 | 32.0 ms | 39.4 ms | 0 | 1.15 ms | 0 |
| 4 | 70.9 ms | 78.7 ms | 0 | 1.08 ms | 0 |
| 8 | 128 ms | 160 ms | 0 | 1.14 ms | 0 |
| 16 | 437 ms | 538 ms | 782 | 1.06 ms | 0 |
| 32 (c4, 16 runs) | 1.4 s | 1.6 s | 5735 | 1.04 ms | 0 |

One spinning thread (the freeze above, 15.8 ms p99, or storm1, 15.7 ms p99) costs the flat build about
16 ms; each waiting point of a detector cycle (reading /dev/ecg, beatnet per beat, alarmd) waits behind
every spinning thread's 4 ms round-robin slice, so the delay grows with the thread count. The first misses
came at 16 threads (782: 397 and 385 in the two runs); at 8 the slowest update still reached the alarm
rules 160 ms after its release. At 32 (c4) every flat run missed (341-377 per run). The prio build stayed
far below the deadline at every count (p99 1.04-1.15 ms): all its pipeline processes run above
gatewayd's priority 10. No ecgd tick was missed at any count, in either build.

What does not favour us:
- faultd's watchdog tick runs at priority 15 in every build, flat ones included, so it is above gatewayd
  and its workers there too, and the watchdog ends each storm after about 2.5 s in both builds (2.55 s
  per injection with the priorities, 2.47 s flat). The flat rows are what the flat build does with that
  tick in place.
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
  longer than that. (Since commit dca12ff, gatewayd's once-a-second heartbeat to faultd is a pulse
  after the first hello message, as in every component, sent from the main loop; a pulse does not wait.)
  When alarmd does not receive the request within 250 ms (the kernel timeout), gatewayd keeps streaming
  ECG and at once sends `{"t":"snap","b":N,"ok":0}` until alarmd answers again. A request alarmd has
  received but not yet answered is late, not unanswered: gatewayd reports it only once it is 2 s old
  and only while the kernel says alarmd still holds it. alarmd's channel comes from name_attach, which
  sets _NTO_CHF_UNBLOCK, so a REPLY timeout cannot free a client by itself. A hung alarmd does not reach
  that case: the hang signal interrupts its MsgReceive, so the courier is SEND-blocked, and the SEND
  timeout frees it. The courier design also covers the REPLY case, because the main loop never waits on
  that thread.

The cost in memory: gatewayd can write 744 KB in the normal build, two 32 KB courier stacks included,
and the one-process build 5,812 KB.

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
(5735 of 10344 misses there, 5749 of 10343 here). All of c5, c6 and c7 is in `budget/`; the rows below
come from `budget/summary.json`, and the missed beats from the same runs counted against
c1's and c2's no-fault controls in `runs/` (`budget/` has no no-fault control of its own, so `budget/summary.json` has no `missed_beats`).

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| storm32 | flat-sp | 16 | qrsd_cycle | 11161 | 0.03 | 5.00 | 8.14 | 4.07 |
| storm32 | flat | 16 | qrsd_cycle | 10343 | 148.00 | 548.01 | 768.00 | 548.00 |
| storm32 | flat-sp | 16 | cycle_response | 11161 | 0.69 | 4.96 | 8.64 | 4.84 |
| storm32 | flat | 16 | cycle_response | 10342 | 177.77 | 1400 | 1603 | 1397 |
| storm32 | flat-sp | 16 | sample_to_rules | 11161 | 1.80 | 4.79 | 9.67 | 4.66 |
| storm32 | flat | 16 | sample_to_rules | 10344 | 80.31 | 348.48 | 699.32 | 346.61 |
| storm32 | flat-sp | 16 | ecgd_tick_late | 1979 | 0.56 | 1.95 | 2.22 | 1.55 |
| storm32 | flat | 16 | ecgd_tick_late | 1991 | 53.17 | 127.41 | 254.35 | 127.17 |
| storm32 | flat-sp | 16 | qrsd_wake_jitter | 19702 | 0.03 | 1.05 | 3.02 | 1.05 |
| storm32 | flat | 16 | qrsd_wake_jitter | 19843 | 69.38 | 1207 | 1467 | 1205 |

In ms, fault phase. flat-sp / flat:

- deadline misses: detector updates 0 of 11161 / 5749 of 10343 (every flat run: 340-386); ecgd ticks 0 / 0
- alarmd's DETECTOR DOWN: 0 / 0; time with no alarm evaluation: 0 / 1031 bed-seconds of 3970;
  detectors restarted by the watchdog: 0 / 0
- injections 266 / 272; faultd's watchdog replaced the spinning gatewayd once per injection in both and
  killed nothing else
- arrhythmia alarms (16 V-TACH and 16 TACHY each), trigger sample to alarm: 0.55-0.91 s / 0.57-1.67 s
  (none over 10 s)
- missed beats: 0 of 6732 / 0 of 6736
- What flat-sp still pays is the workers' budgets themselves. At the detectors' own priority, up to
  32 ms in 200 ms of storm work is queued round-robin with qrsd, which gives the 5 ms qrsd_cycle p99.

### The budget with the priorities: prio vs prio-nosp, thread storm of 32 (campaign c6, 4 runs each, side by side)

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| storm32 | prio | 4 | qrsd_cycle | 2812 | 0.03 | 0.09 | 0.74 | 0.08 |
| storm32 | prio-nosp | 4 | qrsd_cycle | 2852 | 0.03 | 0.10 | 0.57 | 0.10 |
| storm32 | prio | 4 | cycle_response | 2812 | 0.75 | 1.07 | 1.81 | 1.08 |
| storm32 | prio-nosp | 4 | cycle_response | 2852 | 0.70 | 1.01 | 2.14 | 1.03 |
| storm32 | prio | 4 | sample_to_rules | 2812 | 1.58 | 3.01 | 3.31 | 2.90 |
| storm32 | prio-nosp | 4 | sample_to_rules | 2852 | 1.10 | 2.39 | 2.64 | 2.19 |
| storm32 | prio | 4 | ecgd_tick_late | 500 | 0.72 | 1.06 | 1.18 | 0.89 |
| storm32 | prio-nosp | 4 | ecgd_tick_late | 505 | 0.53 | 1.06 | 1.26 | 0.69 |
| storm32 | prio | 4 | qrsd_wake_jitter | 4976 | 0.02 | 0.14 | 0.28 | 0.14 |
| storm32 | prio-nosp | 4 | qrsd_wake_jitter | 5036 | 0.02 | 0.14 | 1.37 | 0.17 |

0 deadline misses, 0 DETECTOR DOWN and 0 missed beats (of 1684) in both. With the priorities, the
budget changes little: the detectors already run above gatewayd. Release to alarm rules is about the
same (p99 1.07 vs 1.01 ms); newest sample to alarm rules is lower without the budget (p50 1.10 vs 1.58 ms,
p99 2.39 vs 3.01 ms), a difference of the size seen between builds with no fault at all (control-busy
p50: 0.99 vs 1.43 ms in c3, 1.68 vs 1.29 ms in c7). These rows are c6's own (`budget/`); the prio storm
rows of c4 (16 runs, `runs/`) are the prio build's main result.

### No-fault check: control-busy, flat-sp vs prio-nosp (campaign c7, 5 runs each, side by side)

| class | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| control-busy | flat-sp | 5 | qrsd_cycle | 3394 | 0.03 | 0.06 | 1.42 | 0.06 |
| control-busy | prio-nosp | 5 | qrsd_cycle | 3393 | 0.03 | 0.07 | 0.41 | 0.07 |
| control-busy | flat-sp | 5 | cycle_response | 3394 | 0.56 | 0.91 | 1.95 | 0.78 |
| control-busy | prio-nosp | 5 | cycle_response | 3393 | 0.52 | 1.05 | 1.41 | 1.00 |
| control-busy | flat-sp | 5 | sample_to_rules | 3394 | 1.29 | 2.66 | 3.05 | 1.98 |
| control-busy | prio-nosp | 5 | sample_to_rules | 3393 | 1.68 | 2.90 | 3.27 | 2.71 |
| control-busy | flat-sp | 5 | ecgd_tick_jitter | 600 | 0.01 | 0.06 | 0.10 | 0.04 |
| control-busy | prio-nosp | 5 | ecgd_tick_jitter | 600 | 0.01 | 0.04 | 0.06 | 0.03 |
| control-busy | flat-sp | 5 | qrsd_wake_jitter | 6000 | 0.00 | 0.06 | 1.40 | 0.04 |
| control-busy | prio-nosp | 5 | qrsd_wake_jitter | 6000 | 0.00 | 0.05 | 0.11 | 0.02 |

No missed deadline. An earlier pilot (not in this data) had shown more wake jitter in a sporadic
build's controls, in a batch run while the host was loaded by other jobs. Side by side it did not
reproduce: qrsd_wake_jitter p99 0.06 ms (flat-sp) and 0.05 ms (prio-nosp). (c3's prio and flat
control-busy rows, 0.07 ms each, are a separate batch.)

### Sweep of the storm size, with and without the budget (flat priorities, 2 runs per build per count)

`sweep-budget/threads-N/`, flat-sp and flat side by side. Release to alarm rules:

| threads | flat-sp p99 | flat-sp max | flat-sp misses | flat p99 | flat max | flat misses | flat DETECTOR DOWN | flat bed-s without an update |
|---|---|---|---|---|---|---|---|---|
| 4 | 3.78 ms | 4.59 ms | 0 | 74.0 ms | 80.2 ms | 0 | 0 | 0 |
| 8 | 2.85 ms | 4.96 ms | 0 | 128 ms | 186 ms | 1 | 0 | 4.5 |
| 16 | 4.14 ms | 6.13 ms | 0 | 441 ms | 533 ms | 805 | 0 | 52.8 |
| 32 | 4.03 ms | 7.89 ms | 0 | 1.4 s | 1.5 s | 735 | 0 | 134.9 |
| 64 | 6.00 ms | 14.2 ms | 0 | 1.4 s | 1.5 s | 714 | 0 | 134.4 |

With the budget, no deadline was missed at any count, up to 64 threads (p99 2.9-6.0 ms). Without it,
the first miss came at 8 threads: 1, in one of the two runs (alarmd ran the rules 186 ms after the
release, but qrsd, which records the miss, got the CPU back only 218 ms after it). From 16 on, every
flat run missed (344-410 per run). In `sweep/` (prio vs flat, a separate batch) the flat build's first
misses came at 16 threads, with none at 8, so the threshold sits around 8 to 16. At 4 threads the flat
runs here missed no deadline and alarmd counted no time without a detector update; at 8 it counted
4.5 bed-seconds. From 16 to 64 threads the flat misses stay at 714-805, about 56% of the updates sent
at each count; at 32 and 64 fewer updates were sent at all (1324 and 1283, against 1448 at 16). No ecgd
tick was missed and no DETECTOR DOWN raised at any count, and faultd's watchdog killed only gatewayd.

### alarmd hang: does the ECG keep reaching the page? (`hang/`)

tools/rt_hangcheck.py boots an image, connects as the page's server does, and hangs alarmd 5 times,
10 s apart (alarmd answers no one until faultd's watchdog kills it and SLM restarts it). A hung alarmd
does not receive, so gatewayd's courier hits the 250 ms kernel timeout, and gatewayd marks the alarm
state stale at once; the 2 s wait applies only to a request alarmd has received but not answered.
`hang-new.json`: the normal image of this build; `hang-old.json`: the normal image of the build before
the 250 ms message timeouts (commit 88b9cf9), in which gatewayd sent to alarmd from its main loop with
no timeout.

| | this build | before the timeouts (88b9cf9) |
|---|---|---|
| ECG messages per second during a hang | 16-20 (no hang: 16-20) | 0-8 (no hang: 20) |
| longest gap between ECG messages | 0.46 s (no hang: 0.2 s) | 2.24-3.24 s (no hang: 0.2 s) |
| first `ok:0` snapshot after the hang | 0.46 s | 2.25-3.25 s |
| hang until snapshots ok again (alarmd replaced) | 2.74-3.99 s | 2.45-3.45 s |
| connection drops, gatewayd restarts | 0, 0 | 0, 0 |

Before the timeouts, the page's ECG stopped for most of the time alarmd was hung (2.24-3.24 s of
2.45-3.45 s); now gatewayd gives up on alarmd after 250 ms, keeps the ECG flowing and tells the page that
the alarm state is stale.

## Method

**Builds.** One source tree (commit dca12ff), four RT image builds (image/build.sh), plus the normal one:

| build | flags | ecgd | alarmd | qrsd x4 | beatnet | faultd | gatewayd |
|---|---|---|---|---|---|---|---|
| normal (shipped) | none | FIFO 30 | FIFO 28 | FIFO 25 | RR 20 | RR 10 | SPORADIC 10 |
| prio (measured) | RT_TRACE=1 | FIFO 30 | FIFO 28 | FIFO 25 | RR 20 | RR 10 | SPORADIC 10 |
| prio-nosp (measured) | RT_TRACE=1 NO_SPORADIC=1 | FIFO 30 | FIFO 28 | FIFO 25 | RR 20 | RR 10 | RR 10 |
| flat-sp (measured) | RT_TRACE=1 FLAT_PRIO=1 | RR 10 | RR 10 | RR 10 | RR 10 | RR 10 | SPORADIC 10 |
| flat (measured) | RT_TRACE=1 FLAT_PRIO=1 NO_SPORADIC=1 | RR 10 | RR 10 | RR 10 | RR 10 | RR 10 | RR 10 |

The priorities in the table are the ones each process read back with pthread_getschedparam inside
the measured runs (`priorities` in `summary.json` for prio and flat, in `budget/summary.json` for all four); RR 10 is what SLM gives every process it starts.
faultd runs at RR 10 in every build, but it handles its watchdog tick (a 500 ms timer pulse) at a fixed
priority 15 and the heartbeat pulses from the other processes at 16, in every build, flat-sp and flat
included.
FLAT_PRIO=1 changes only one thing: no process raises its own priority (target/common/sbtrace.h
`sb_sched`), and the timer pulses of ecgd and alarmd, which use the process's priority, follow it.
faultd's watchdog tick (15) and the heartbeat pulses to faultd (16) are fixed and do not change with it.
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
overflowed the ring (largest: 7869 records). Nothing is timed from the host.

**Runs.** tools/rt_one.sh boots a fresh image under QEMU/KVM with one virtual CPU (-smp 1; every
Steadybeat process shares one CPU, so priority alone decides who runs) and runs tools/rt_trial.py
against it: 15 s of monitoring with a client connected (as the page does), then a 60 s fault phase,
then 8 s, then the dump. In the fault phase the fault is injected again and again: inject, wait until
that gatewayd is gone and a new one serves, wait 1 s, inject again.
- **freeze**: the recall replay's planted defect (tools/recall_trial.py): one request with a `\u`
  escape makes gatewayd's parser loop forever at 100% CPU until faultd's watchdog kills it after 2 s
  without a heartbeat (its CPU-time count shows it spinning) and SLM restarts it. The watchdog runs on
  its own 500 ms timer pulse at a fixed priority 15, above gatewayd, in every build.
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

All images, for every campaign, sweep and the hang check (except its image of commit 88b9cf9), were
built from one tree (commit dca12ff): the same target code, including the thread storm (gatewayd's find
command, one trace kind), gatewayd's budget and couriers, faultd's watchdog rule (it counts a server's
CPU time for a full second before calling it spinning) on its fixed-priority tick, the heartbeat
pulses, and gatewayd's 2 s wait before it calls a request alarmd holds unanswered.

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
- Deadline misses: `qrsd_cycle`, updates whose delivery qrsd stamped (its MsgSend to alarmd returned)
  after the next cycle was due;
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

- **Some maxima are spikes we cannot explain.** The guest shares a 12-core host (up to 4 VMs at once),
  which we suspect for the one prio run with millisecond spikes: flood seed 10 (cycle_response max
  17.8 ms, qrsd_wake_jitter max 23.4 ms; the other 15 prio flood runs stayed under 3.5 ms and 2.7 ms).
  The flat no-fault controls reach a cycle_response max of 7.0-8.6 ms in every run (prio controls:
  2.1-3.3 ms); we have not found why. Pooled p99s and maxima mix this in, so we also give the median
  run p99. We could not remove it from inside the guest.
- **The idle no-fault controls have more jitter than the busy runs.** qrsd_wake_jitter median run p99:
  control 0.35 ms (prio) / 0.44 ms (flat), control-busy 0.05 / 0.06 ms, prio freeze 0.22 ms (pooled p99:
  control 0.43 / 0.45 ms, control-busy 0.07 / 0.07 ms, prio freeze 0.23 ms). control-busy keeps the
  virtual CPU from idling (a busy loop at priority 1), and so does gatewayd's spinning in the freeze;
  both have less jitter than the plain control, which fits a host that is slow to wake an idle virtual
  CPU. It is about the same in both builds, so it does not change the prio vs flat comparison.
- **Not every comparison is side by side.** c5 (flat-sp vs flat) and c6 (prio vs prio-nosp) are; c4's
  flat and c5's flat are separate batches of the same image, and so are the two sweeps. Where we
  compare across batches, we say so.
- Timer lateness includes a constant 0-1 ms set by QNX's 1 ms tick; the jitter metrics subtract it.
- Under the freeze and the flood even the flat build met every deadline (above).
- Flood windows are short (about 1.2 s of hit time per run), so its hit-phase n is small.
- The measurement build differs from the shipped one: the trace ring (2 MB shared) shows up in
  gatewayd's probe as "writable 2796 KB (shared 2052 KB)"; gatewayd maps it before it sets its memory
  limit, so the flood hits the same limit.
- An earlier prio smoke run (before the first campaign, not in this data): faultd's watchdog killed
  gatewayd at boot, before any injection (blocked in REPLY). In this data every watchdog kill falls in
  a fault phase.

## Product changes

Three. The thread storm's `find` request is a planted defect, in the shipped build like the recall
replay's defects. The CPU budget and the courier threads in gatewayd (above) are a real change: with
the priorities they change little in the pipeline's timing (c6), but they keep a storm from starving
the detectors if the priorities are ever lost (c5, sweep-budget), and they keep the page's ECG flowing
while alarmd hangs (hang/). The third, also real (commit dca12ff): every heartbeat to faultd after the
first hello is a pulse at priority 16, faultd's watchdog tick runs at a fixed priority 15, and gatewayd
calls a request alarmd has received unanswered only after 2 s. The dominant pipeline latency is the
detector's algorithmic look-ahead (about 0.9-1.5 s, beat_to_rules), and with the priorities the
scheduling part (sample_to_rules) stays at 1.4-1.6 ms p50 and 2.8-3.0 ms p99 under every fault.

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
normal image in image/vm/output, and the normal image of commit 88b9cf9, before the 250 ms message
timeouts, in img/old-vm-88b9cf9):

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

## On the page

The page's thread-storm chart is `web/storm.json`, made by `tools/make_storm.py evidence/realtime/runs web/storm.json`
from two runs of campaign c4: `flat-storm-9`, the flat run with the median count of missed deadlines (359; the 16
flat runs had 341 to 377), and `prio-storm-9`, the prio run of the same seed (0). Each point is one detector
update in the fault phase: its cycle's release, and the time from that release to the update reaching alarmd,
the quantity behind the deadline counts above.
