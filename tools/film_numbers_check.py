#!/usr/bin/env python3
"""Fail on any number in a film's text that is not in web/numbers.json.

usage: film_numbers_check.py numbers.json TEXT_FILE... [--allow allow.json]

TEXT_FILE: the film's script.json / film.json (every string in it is checked) or plain text.
allow.json: {"49.7": "the FDA's own words: a 32-bit millisecond clock wraps after 49.7 days", ...}
  numbers that are not measurements (quoted from the FDA, version numbers, design constants),
  each with the reason it may appear. Everything else must be a value in numbers.json, as written
  or rounded to the precision the text shows. Exit 1 and list the offenders otherwise.
"""
import json, re, sys

def flat(o, out):
    if isinstance(o, dict):
        for v in o.values(): flat(v, out)
    elif isinstance(o, list):
        for v in o: flat(v, out)
    elif isinstance(o, bool):
        pass
    elif isinstance(o, (int, float)):
        out.append(float(o))
    elif isinstance(o, str):
        for m in re.finditer(r"\d[\d,]*(?:\.\d+)?", o):
            try: out.append(float(m.group(0).replace(",", "")))
            except ValueError: pass
    return out

def strings(o, out):
    if isinstance(o, dict):
        for k, v in o.items():
            if k in ("file", "url", "shot", "id", "model", "footage", "audio", "script", "team", "box", "sel", "for"): continue
            strings(v, out)
    elif isinstance(o, list):
        for v in o: strings(v, out)
    elif isinstance(o, str):
        out.append(o)
    return out

NUM = re.compile(r"(?<![\w.])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![\w])")

def main():
    args = sys.argv[1:]
    allow = {}
    if "--allow" in args:
        i = args.index("--allow"); allow = json.load(open(args[i + 1])); del args[i:i + 2]
    nums = flat(json.load(open(args[0])), [])
    allowed = {float(k.replace(",", "")) for k in allow}
    bad = []
    for path in args[1:]:
        raw = open(path).read()
        try: texts = strings(json.loads(raw), [])
        except ValueError: texts = [raw]
        for t in texts:
            for m in NUM.finditer(t):
                whole, frac = m.group(1), m.group(2)
                v = float(whole.replace(",", "") + ("." + frac if frac else ""))
                d = len(frac) if frac else 0
                if v in allowed: continue
                if any(round(x, d) == v for x in nums) or any(round(x * 100, d) == v for x in nums if x <= 1): continue
                bad.append((path, m.group(0), t[:120]))
    for p, n, t in bad:
        print(f"NOT IN numbers.json: {n}   ({p}: {t!r})")
    print(f"{len(bad)} number(s) without a source")
    sys.exit(1 if bad else 0)

if __name__ == "__main__":
    main()
