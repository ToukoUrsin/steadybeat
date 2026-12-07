# Counterfactual: the same faults with checkpoint resume turned off

Two fresh boots of the same image build, the same campaign (seed 41: the same 443 faults at the same times, 30 min, one every 4 s, on the same 4 recordings). The only difference: in `no-resume/` every qrsd runs with `-n` (image built with `NO_RESUME=1 image/build.sh`), so a restarted detector starts fresh at the newest sample instead of resuming from its checkpoint.

Compared with the uninterrupted host replay by position (`tools/compare_pos.py`, a beat counts as found within 150 ms):

| | reference beats | found | missed | extra | same label |
|---|---|---|---|---|---|
| resume (normal) | 10,212 | 10,212 | 0 | 0 | 10,212 |
| no resume (`qrsd -n`) | 10,214 | 9,713 | 501 | 25 | 9,082 |

Full numbers: [compare.json](compare.json). Each directory holds the campaign output (`campaign.json`, `campaign-beats-N.json`) and the QNX console log (`serial.log`).
