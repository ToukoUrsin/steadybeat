# Fault campaigns

Each directory: `campaign.json` (faults, alarm events, beats compared with an uninterrupted host replay), `campaign-beats-N.json` (every beat per bed, QNX and reference) and `serial.log` (the QNX console, with SLM's restart messages). `tools/campaign.py` made them; `tools/make_numbers.py` sums them into web/numbers.json.

- `s51`, `s52`: the final build, 30 min each, a fault every 4 s, a quarter of them paired (`--pairs 0.25`).
- `cf41`: the counterfactual, the same 445 faults with and without checkpoint resume (its own README).
- `s41`, `s42`: earlier runs, single faults, before the alarmd watchdog.

In `s51` and `s52` gatewayd never restarted (`serial.log`: one `gatewayd: listening on` per run) and `reconnects` is 0 (`tools/campaign.py` counts a reconnect only when data arrives). faultd's watchdog now kills a silent gatewayd after 2 s only when the kernel's CPU-time count shows it spinning, and spares one that is only starved by the faults; the earlier runs of the same seeds, before that change, had 66 such watchdog restarts.

Not every beat matched in `s51`: 9 beats on bed 1 (record 208) were reported with the label `?` (unclassified) instead of N or V. qrsd1 was hung while alarmd, which watches the detectors, was itself hung twice in a row (a paired fault), so bed 1's detector was down for 8.2 s; it resumed from its checkpoint with 8 s of samples to catch up, beatnet was crashed by another fault at that moment, and beats already more than 3 s of samples old are labelled `?` at once instead of waiting for beatnet. No beat was missed and no sample lost; `s52` matched every beat.
