# Fault campaigns

Each directory: `campaign.json` (faults, alarm events, beats compared with an uninterrupted host replay), `campaign-beats-N.json` (every beat per bed, QNX and reference) and `serial.log` (the QNX console, with SLM's restart messages). `tools/campaign.py` made them; `tools/make_numbers.py` sums them into web/numbers.json.

- `s51`, `s52`: the final build, 30 min each, a fault every 4 s, a quarter of them paired (`--pairs 0.25`).
- `cf41`: the counterfactual, the same 445 faults with and without checkpoint resume (its own README).
- `s41`, `s42`: earlier runs, single faults, before the alarmd watchdog.

In `s51` and `s52` the `reconnects` field counts connection attempts, not restarts: while gatewayd restarted, QEMU's port forward accepted each attempt and closed it at once. How often gatewayd really restarted is in `serial.log` (`gatewayd: listening on`, undefined restarts over both runs, each one faultd's watchdog replacing a gatewayd starved by the faults); `tools/campaign.py` now counts a reconnect only when data arrives.
