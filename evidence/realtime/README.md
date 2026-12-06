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

> While gatewayd spins in the freeze fault, a detector cycle takes 51 µs (p50) / 232 µs (p99) with
> Steadybeat's priorities and 8.0 ms / 18.9 ms when every process runs at gatewayd's priority;
> release-to-alarm-rules p99 2.7 ms vs 17.8 ms (11327 and 11343 cycles, 16 runs per build, 0 missed
> 200 ms deadlines in either).

Fault phase (60 s per run, every event in it pooled), in ms. "med run p99" is the median over runs
of each run's own p99; it is less affected by host noise than the pooled p99 (see Caveats).

| fault | build | runs | metric | n | p50 | p99 | max | med run p99 |
|---|---|---|---|---|---|---|---|---|
| freeze | prio | 16 | qrsd_cycle | 11327 | 0.05 | 0.23 | 3.51 | 0.15 |
| freeze | flat | 16 | qrsd_cycle | 11343 | 8.01 | 18.91 | 34.81 | 16.89 |
| freeze | prio | 16 | cycle_response | 11327 | 0.62 | 2.66 | 10.45 | 1.12 |
| freeze | flat | 16 | cycle_response | 11343 | 7.40 | 17.78 | 40.27 | 16.15 |
| freeze | prio | 16 | sample_to_rules | 11327 | 1.39 | 3.01 | 4.34 | 2.72 |
| freeze | flat | 16 | sample_to_rules | 11343 | 5.87 | 13.51 | 22.83 | 12.27 |
| freeze | prio | 16 | ecgd_tick_jitter | 2006 | 0.02 | 2.10 | 8.53 | 0.11 |
| freeze | flat | 16 | ecgd_tick_jitter | 2009 | 1.00 | 4.88 | 10.63 | 3.06 |
| freeze | prio | 16 | qrsd_wake_jitter | 20013 | 0.02 | 2.21 | 9.30 | 0.11 |
| freeze | flat | 16 | qrsd_wake_jitter | 20036 | 1.01 | 4.43 | 21.23 | 3.19 |
| freeze | prio | 16 | beat_to_rules | 5812 | 935 | 1546 | 1645 | 1544 |
| freeze | flat | 16 | beat_to_rules | 5812 | 951 | 1556 | 1646 | 1551 |
| flood | prio | 16 | qrsd_cycle | 10965 | 0.06 | 0.22 | 9.40 | 0.18 |
| flood | flat | 16 | qrsd_cycle | 10975 | 0.06 | 0.63 | 15.18 | 0.51 |
| flood | prio | 16 | cycle_response | 10965 | 0.60 | 3.94 | 16.43 | 1.31 |
| flood | flat | 16 | cycle_response | 10975 | 0.70 | 4.54 | 23.04 | 2.59 |
| flood | prio | 16 | ecgd_tick_jitter | 1941 | 0.04 | 3.40 | 20.79 | 0.18 |
| flood | flat | 16 | ecgd_tick_jitter | 1943 | 0.03 | 3.48 | 14.35 | 2.00 |
| flood | prio | 16 | qrsd_wake_jitter | 19383 | 0.03 | 3.28 | 15.75 | 0.16 |
| flood | flat | 16 | qrsd_wake_jitter | 19384 | 0.02 | 3.63 | 28.07 | 1.33 |
| control | prio | 10 | qrsd_cycle | 6788 | 0.06 | 0.34 | 4.69 | 0.28 |
| control | flat | 10 | qrsd_cycle | 6801 | 0.06 | 0.34 | 6.97 | 0.29 |
| control | prio | 10 | cycle_response | 6788 | 0.60 | 2.32 | 9.18 | 2.42 |
| control | flat | 10 | cycle_response | 6801 | 0.63 | 2.74 | 12.13 | 2.71 |
| control | prio | 10 | ecgd_tick_jitter | 1200 | 0.06 | 1.69 | 6.43 | 1.07 |
| control | flat | 10 | ecgd_tick_jitter | 1200 | 0.06 | 2.03 | 4.24 | 1.76 |
| control | prio | 10 | qrsd_wake_jitter | 12004 | 0.05 | 1.65 | 7.65 | 1.69 |
| control | flat | 10 | qrsd_wake_jitter | 12000 | 0.05 | 1.84 | 11.14 | 1.95 |
| control-busy | prio | 5 | qrsd_cycle | 3416 | 0.08 | 0.68 | 5.78 | 0.69 |
| control-busy | flat | 5 | qrsd_cycle | 3408 | 0.08 | 1.26 | 6.48 | 1.18 |
| control-busy | prio | 5 | qrsd_wake_jitter | 6006 | 0.02 | 3.41 | 9.45 | 3.48 |
| control-busy | flat | 5 | qrsd_wake_jitter | 5998 | 0.03 | 3.39 | 11.10 | 3.47 |

Only the time gatewayd was actually faulty ("hit" phase): freeze 729 s (prio) / 731 s (flat) over
224 injections each, all 224 ended by faultd's watchdog; flood 30.5 s / 30.3 s over 775 injections
each (gatewayd runs into its memory limit and crashes within about 40 ms). In the flood hit windows
qrsd_cycle p99 is 0.63 ms (prio) vs 8.51 ms (flat), cycle_response p99 8.4 vs 13.3 ms (n = 345 / 340).

**Deadline misses: 0 in every run of both builds** (no detector update reached alarmd after the next
200 ms cycle was due; no ecgd tick ran after the next 500 ms tick was due).

### What this means

- With the priorities, a gatewayd spinning at 100% CPU is invisible to the pipeline: freeze p50s
  and the median run p99s are at or below the no-fault control's.
- With every process at gatewayd's priority (SCHED_RR 10), each detector cycle waits behind
  gatewayd's round-robin time slices: cycle times cluster at 0 ms (cycles that ran
  before gatewayd's slice) and at about 8, 12 and 16 ms (whole 4 ms slices, mostly two or three), and the newest sample reaches the alarm rules 4x later (p50 5.9 vs 1.4 ms).
- Unfavourable to us: even flat, the worst cycle response is 40 ms against a 200 ms deadline, so on
  this load (one spinner, a single CPU) round-robin alone already keeps every deadline. The priorities
  buy a 7-100x smaller timing spread, not the difference between meeting and missing deadlines. A
  heavier load (several runaway processes, or a spin at a higher priority) was not tested.
- The flood barely matters to the pipeline in either build: gatewayd is faulty for only about 40 ms
  per injection.
- beat_to_rules (about 0.94 s p50, 1.55 s p99, both builds) is algorithmic: a beat is classified
  once the next beat and 450 ms after its R peak are known, plus the 200 ms detector cycle. No
  priority changes it. detect_to_rules (qrsd emitting the beat to alarmd running the beat rules) is
  0.02 ms p50 in every case.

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
received and rules done, beat rules run, faultd's watchdog kills, gatewayd starts, and the runner's
phase marks. gatewayd dumps the ring on the `{"cmd":"rt"}` request at the end of a run. No run
overflowed the ring (largest: 6991 records). Nothing is timed from the host.

**Runs.** tools/rt_one.sh boots a fresh image under QEMU/KVM with one virtual CPU (-smp 1; every
Steadybeat process shares one CPU, so priority alone decides who runs) and runs tools/rt_trial.py
against it: 15 s of monitoring with a client connected (as the page does), then a 60 s fault phase,
then 8 s, then the dump. In the fault phase the fault is injected again and again: inject, wait until
that gatewayd is gone and a new one serves, wait 1 s, inject again.
- **freeze**: the recall replay's planted defect (tools/recall_trial.py): one request with a `\u`
  escape makes gatewayd's parser loop forever at 100% CPU until faultd's watchdog kills it after 3 s
  without a heartbeat and SLM restarts it.
- **flood**: 400 malformed requests in one write; gatewayd's planted leak runs it into its memory
  limit, it crashes and SLM restarts it.
- **control**: nothing injected, same 60 s.
- **control-busy**: as control, plus a busy loop at priority 1 (below every Steadybeat process in both
  builds) started from the serial shell, so the virtual CPU never idles. A check on the controls
  (see Caveats).

Same seeds (flood request contents) and the same ECG records on both builds. Each prio run was started
side by side with the flat run of the same class and seed, at most 4 QEMU at once, on a shared
12-core Linux host (oldomarchy). Three campaigns: c1 freeze/flood seeds 1-8 and control 1-5, c2 seeds
9-16 and control 6-10, c3 control-busy 1-5. 94 runs, all completed.

## Metrics (all from the target's trace; summary.json is in µs, numbers.json in ms)

- `ecgd_tick_late`, `alarmd_tick_late`, `qrsd_wake_late`: handler start or wake-up minus the nominal expiry
  (ecgd: armed time + k x 500 ms; alarmd: + k x 200 ms; qrsd: the absolute time it slept until).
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

## summary.json fields

- `units`: "microseconds". `priorities`: per build, each process's policy and priority as it read them
  in the run. `headline`, `method_html`: text for the page, generated from the table.
- `table`["BUILD/CLASS/PHASE"]: `build` (prio|flat), `cls` (control|control-busy|freeze|flood),
  `phase` (fault: the 60 s fault phase; hit: from each injection until the replacement gatewayd
  started; pre: the 10 s before the fault phase), `runs`, `metrics`[metric] = {n, p50, p90, p99, p999,
  max, mean} over all events of all runs (nearest-rank percentiles). Fault rows also have:
  `run_max` and `run_p99` (per run, in the order of `runs`), `median_run_p99` (the middle value; the
  upper one of the two for an even count), `deadline_misses` {qrsd_cycle, ecgd_tick}, `injections`,
  `hit_s` (total faulty seconds), `fault_s`, `watchdog_kills` (faultd kills in the fault phase).
- `runs`[]: per run `run` (directory name), `build`, `cls`, `seed`, `injections`, `fault_s`, `hit_s`,
  `procs`, `watchdog_kills`, `gatewayd_starts_in_fault`, `deadline_misses`, `records` (trace
  records), `ring_overrun` (false in all), `metrics`[metric] {fault, hit} distributions.

`runs/BUILD-CLASS-SEED/`: `rt.json.gz` (every trace record: [index, t_ns, kind, bed, a, b], kinds in
target/common/sbtrace.h, plus the ring end), `trial.json.gz` (the runner's settings and its log, host
clock), `serial.log.gz` (the QNX console).

## Caveats and results that do not favour us

- **Host noise sets the maxima.** The guest shares a 12-core host (load 6-9 during the runs, up to
  4 VMs). Some runs show millisecond spikes in both builds at the same moment (the side-by-side pairs
  of seeds 6/7 and 10/11): no-fault controls reach 7-11 ms maxima. Pooled p99s mix this in, so we
  also give the median run p99. We could not remove it from inside the guest.
- **The idle-guest hypothesis was wrong.** The controls had worse jitter than the prio freeze runs
  (qrsd_wake_jitter median run p99 1.7 ms vs 0.11 ms). We guessed that the host was slow to wake an
  idle virtual CPU, and ran control-busy to check: keeping the guest busy made it worse, not better
  (3.5 ms in both builds). So the controls' millisecond jitter is not explained by idle wake-ups; it is
  the same in both builds, and we report it as unexplained, probably host-side.
- Timer lateness includes a constant 0-1 ms set by QNX's 1 ms tick; the jitter metrics subtract it.
- Even the flat build met every deadline (above).
- Flood windows are short (about 2 s of hit time per run), so its hit-phase n is small.
- The measurement build differs from the shipped one: the trace ring (2 MB shared) shows up in
  gatewayd's probe as "writable 2708 KB (shared 2052 KB)"; gatewayd maps it before it sets its memory
  limit, so the flood hits the same limit.
- One prio smoke run before the campaign: faultd's watchdog killed gatewayd at boot, before any
  injection (blocked in REPLY). Seen before this work; not in the campaign runs.

## Product changes

None to behaviour. The dominant pipeline latency is the detector's algorithmic look-ahead (about
0.9-1.5 s, beat_to_rules), and with the priorities the scheduling part (sample_to_rules, 1.4 ms p50,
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

Collect and summarise (trial.json is gzipped here only to keep this directory small):

    for d in out/c*/*/; do n=$(basename $d); mkdir -p evidence/realtime/runs/$n
      cp $d/rt.json.gz $d/serial.log.gz evidence/realtime/runs/$n/; gzip -9c $d/trial.json > evidence/realtime/runs/$n/trial.json.gz; done
    python3 tools/rt_summary.py evidence/realtime/runs --out evidence/realtime/summary.json
    python3 tools/make_numbers.py EVAL_DIR web/numbers.json --realtime evidence/realtime/summary.json [other options] CAMPAIGN.json...
