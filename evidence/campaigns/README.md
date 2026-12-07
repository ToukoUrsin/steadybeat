# Fault campaigns

Each directory: `campaign.json` (faults, alarm events, beats compared with an uninterrupted host replay), `campaign-beats-N.json` (every beat per bed, QNX and reference) and `serial.log` (the QNX console, with SLM's restart messages). `tools/campaign.py` made them; `tools/make_numbers.py` sums them into web/numbers.json.

- `s51`, `s52`: the final build, 30 min each, in QEMU with KVM (`image/run-qemu.sh` picks KVM when `/dev/kvm` is there, as on the host these ran on), a fault every 4 s, a quarter of them paired (`--pairs 0.25`).
- `cf41`: the counterfactual, the same 443 faults with and without checkpoint resume (its own README).
- `s41`, `s42`: earlier runs, single faults, before the alarmd watchdog.

In `s51` and `s52` gatewayd never restarted (`serial.log`: one `gatewayd: listening on` per run) and `reconnects` is 0 (`tools/campaign.py` counts a reconnect only when data arrives). faultd's watchdog kills a silent gatewayd after 2 s only when the kernel's CPU-time count shows it spinning, and spares one that is only starved by the faults.

Every beat matched in both: 10,213 and 10,214 beats, the same label at the same position as the uninterrupted replay, through 546 and 563 faults, with no ECG sample lost.
