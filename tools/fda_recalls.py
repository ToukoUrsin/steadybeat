#!/usr/bin/env python3
"""
Fetch the FDA device recalls the recall replay is built on, from the public openFDA API,
and write data/recalls.json. Each record keeps the FDA's own words (reason for recall),
the recalling firm, the product, the date, and the link to the FDA recall database entry.

  python3 tools/fda_recalls.py > data/recalls.json
"""
import json, sys, time, urllib.parse, urllib.request

# recall number -> fault class it is replayed as (see target/gatewayd/gatewayd.c, target/qrsd/qrsd.c)
RECALLS = {
    "flood": ["Z-0520-2019", "Z-0583-2019", "Z-0213-2009", "Z-0280-2008", "Z-0809-2025"],
    "rollover": ["Z-0701-2016", "Z-0918-2025", "Z-0363-2011"],
    "freeze": ["Z-1254-2021", "Z-2760-2016"],
    "scribble": ["Z-0258-2020", "Z-2878-2026"],
    "loop": ["Z-0213-2026", "Z-1783-2014"],
}
API = "https://api.fda.gov/device/recall.json?search="
FIELDS = ["product_res_number", "recalling_firm", "product_description", "reason_for_recall", "event_date_initiated",
          "product_code", "openfda", "cfres_id", "root_cause_description", "action"]

out = []
for cls, nums in RECALLS.items():
    for num in nums:
        q = API + urllib.parse.quote(f'product_res_number:"{num}"')
        with urllib.request.urlopen(q, timeout=30) as r:
            res = json.load(r)["results"][0]
        time.sleep(0.4)
        rec = {k: res.get(k) for k in FIELDS if k in res}
        of = rec.pop("openfda", {}) or {}
        rec["device_name"] = of.get("device_name")
        rec["class"] = cls
        rec["fda_url"] = f"https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfRES/res.cfm?id={res['cfres_id']}"
        rec["api_url"] = q
        out.append(rec)
        print(num, rec["recalling_firm"], file=sys.stderr)
json.dump({"source": "openFDA device recall API (https://open.fda.gov/apis/device/recall/)",
           "fetched": time.strftime("%Y-%m-%d"), "recalls": out}, sys.stdout, indent=1)
