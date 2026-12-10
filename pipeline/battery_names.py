"""Battery names before and after RTC+B: which pre-Dec 5, 2025 resource each ESR is.

When RTC+B went live (Dec 5, 2025) every battery was re-registered as one Energy Storage Resource
with a new name (ADL_BESS1 -> ADL_ESR1, ANDMDSLR_BESS1 -> ANDMDSLR_ESR1). ERCOT's CDR and our older
files still use the old names, so without this link a battery's CDR rating, in-service date,
county and zone sat on a name that stopped on Dec 5, 2025. unit_index.py reads this file to put
those facts on the ESR name and to leave the old name out of the index (it becomes the ESR's
old_name, which search finds).

Built once from files already on the site (no downloads), kept in
pipeline/reference/battery_names.csv and rebuilt by hand when it needs to be:

  python -m pipeline.battery_names

Pairing, per ESR in data/econ/storage.json.gz (type ESR) against the pre-RTC+B batteries there
(type PWRSTR):
  name    exactly one old battery shares the ESR's code prefix (everything before the last "_")
          and the number in its last part (ADL_ESR1 / ADL_BESS1; a last part with no number counts
          as 1, so SP_ESR1 / SP_BESS)
  node    otherwise, the ESR's settlement point (unit index sp) has exactly one old battery and
          exactly one ESR
  manual  rows edited by hand, which a rebuild keeps (PYR_ESR2/3, two ESRs and two old units at
          one node, paired in name order)
An ESR without a pair (most first appear in 2026) is left out; an old battery is paired at most once.

Writes reference/battery_names.csv: esr, old, how.
"""
import csv
import re
from collections import defaultdict
from pathlib import Path

from .config import DATA_DIR
from .store import read_json_gz

PATH = Path(__file__).parent / "reference" / "battery_names.csv"
FIELDS = ["esr", "old", "how"]


def load() -> dict:
    """-> {esr name: old name}"""
    if not PATH.exists():
        return {}
    with open(PATH, newline="") as f:
        return {r["esr"]: r["old"] for r in csv.DictReader(f) if r.get("esr") and r.get("old")}


def _key(name: str) -> tuple:
    pre, _, last = name.rpartition("_")
    return pre, re.sub(r"\D", "", last) or "1"


def pair(storage_units: dict, sp_of: dict, manual=()) -> list:
    """storage_units: econ storage units {name: {type, ...}}; sp_of: {name: settlement point};
    manual: rows kept as they are. -> rows [esr, old, how]"""
    esrs = sorted(n for n, u in storage_units.items() if u.get("type") == "ESR")
    olds = sorted(n for n, u in storage_units.items() if u.get("type") != "ESR")
    rows = [list(r) for r in manual]
    used_esr, used_old = {r[0] for r in rows}, {r[1] for r in rows}
    by_key = defaultdict(list)
    for o in olds:
        by_key[_key(o)].append(o)
    for n in esrs:
        if n in used_esr:
            continue
        c = [o for o in by_key.get(_key(n), []) if o not in used_old]
        if len(c) == 1:
            rows.append([n, c[0], "name"])
            used_esr.add(n)
            used_old.add(c[0])
    old_at, esr_at = defaultdict(list), defaultdict(list)
    for o in olds:
        if sp_of.get(o):
            old_at[sp_of[o]].append(o)
    for n in esrs:
        if sp_of.get(n):
            esr_at[sp_of[n]].append(n)
    for n in esrs:
        sp = sp_of.get(n)
        if n in used_esr or not sp or len(old_at[sp]) != 1 or len(esr_at[sp]) != 1 or old_at[sp][0] in used_old:
            continue
        rows.append([n, old_at[sp][0], "node"])
        used_esr.add(n)
        used_old.add(old_at[sp][0])
    return sorted(rows)


def main():
    storage = (read_json_gz(DATA_DIR / "econ" / "storage.json.gz", default={}) or {}).get("units", {})
    ui = read_json_gz(DATA_DIR / "unit_index.json.gz", default={}) or {}
    cols = ui.get("columns") or []
    sp_of = {u["unit"]: u.get("sp") for u in (dict(zip(cols, r)) for r in ui.get("rows") or [])}
    for n, u in storage.items():
        if u.get("sp"):
            sp_of[n] = u["sp"]
    manual = []
    if PATH.exists():
        with open(PATH, newline="") as f:
            manual = [[r["esr"], r["old"], r["how"]] for r in csv.DictReader(f) if r.get("how") == "manual"]
    rows = pair(storage, sp_of, manual)
    with open(PATH, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(FIELDS)
        w.writerows(rows)
    n_esr = sum(1 for u in storage.values() if u.get("type") == "ESR")
    how = defaultdict(int)
    for r in rows:
        how[r[2]] += 1
    print(f"{len(rows)} of {n_esr} ESRs paired with a pre-RTC+B name ({dict(how)}) -> {PATH}")


if __name__ == "__main__":
    main()
