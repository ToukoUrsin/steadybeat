#!/usr/bin/env python3
"""Convert MIT-BIH Arrhythmia Database records (PhysioNet, ODC-By 1.0) into
Steadybeat's flat sample format (.sbe) plus a reference-beat file (.ref).

.sbe layout (little endian):
  char[4]  magic "SBE1"
  uint32   sampling rate (Hz)
  uint32   number of samples
  int32    adu per mV (gain)
  int32    baseline (adu)
  char[16] record label
  int16    samples[n]   (lead MLII, or the first lead when MLII is absent)

.ref: one line per reference annotation: "<sample> <symbol>".

Usage: mitdb_convert.py <mitdb_dir> <out_dir>
"""
import os
import struct
import sys

import numpy as np
import wfdb

RECORDS = [
    100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 111, 112, 113, 114, 115, 116,
    117, 118, 119, 121, 122, 123, 124, 200, 201, 202, 203, 205, 207, 208, 209, 210,
    212, 213, 214, 215, 217, 219, 220, 221, 222, 223, 228, 230, 231, 232, 233, 234,
]


def convert(src, out, rec):
    r = wfdb.rdrecord(os.path.join(src, str(rec)), physical=False)
    names = [n.upper() for n in r.sig_name]
    lead = names.index("MLII") if "MLII" in names else 0
    sig = r.d_signal[:, lead].astype(np.int32)
    gain = int(round(r.adc_gain[lead]))
    base = int(r.baseline[lead])
    sig16 = np.clip(sig - base, -32768, 32767).astype("<i2")
    label = f"{rec} {r.sig_name[lead]}".encode()[:16].ljust(16, b"\0")
    with open(os.path.join(out, f"{rec}.sbe"), "wb") as f:
        f.write(b"SBE1")
        f.write(struct.pack("<IIii", int(r.fs), len(sig16), gain, 0))
        f.write(label)
        f.write(sig16.tobytes())
    a = wfdb.rdann(os.path.join(src, str(rec)), "atr")
    with open(os.path.join(out, f"{rec}.ref"), "w") as f:
        for s, sym, aux in zip(a.sample, a.symbol, a.aux_note):
            aux = (aux or "").strip("\0").strip()
            f.write(f"{s} {sym}{(' ' + aux) if aux else ''}\n")
    return len(sig16), r.sig_name[lead]


def main():
    src, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    for rec in RECORDS:
        n, lead = convert(src, out, rec)
        print(rec, lead, n)


if __name__ == "__main__":
    main()
