"""The Prices page's "Costliest transmission constraints" panel: real-time congestion rent by month and
constraint, split by whether the hub average was cheap that hour.  Writes data/rent_rank.json.gz.

  cheap   the hour's real-time hub average (HB_HUBAVG, mean of its 15-minute prices) at CHEAP or less
  other   the hub average above it; an hour without a hub price counts here and in "unpriced"

A constraint is its name and the two stations at its ends in either order, whatever the contingency,
as on A day in ERCOT.  An area limit (WESTEX and the like) has no stations.

Inputs (no ERCOT download; all already on hand, the update run's own files):
  data/shadow/{month}.json.gz     rent per date, hour and constraint; only days read with area limits
  data/prices/{date}.json.gz      15-minute hub prices

File:
  {"built", "from", "through", "days", "missing": days between them not read, "cheap": 20, "unpriced": hours,
   "hours":       [[month, cheap hours, other hours]],
   "constraints": [[name, station, station, kV]],
   "columns":     ["month", "c", "rent_cheap", "rent_other", "h_cheap", "h_other"],
   "rows":        [...]}      rent in $; h_* are the hours the constraint had rent

    python -m pipeline.rent_rank
"""
import datetime as dt
from collections import defaultdict

from .config import DATA_DIR
from .shadow import DIR as SHADOW_DIR
from .store import read_json_gz, write_json_gz

PATH = DATA_DIR / "rent_rank.json.gz"
PRICES = DATA_DIR / "prices"
HUB = "HB_HUBAVG"
CHEAP = 20
COLUMNS = ["month", "c", "rent_cheap", "rent_other", "h_cheap", "h_other"]


def _hub(day: str) -> list:
    """The day's 24 hourly hub averages, None where missing."""
    q = ((read_json_gz(PRICES / f"{day}.json.gz", default=None) or {}).get("spp15") or {}).get(HUB) or []
    out = []
    for h in range(24):
        v = [x for x in q[4 * h:4 * h + 4] if x is not None]
        out.append(sum(v) / len(v) if v else None)
    return out


def build():
    agg = defaultdict(lambda: [0.0, 0.0, set(), set()])
    hours = defaultdict(lambda: [0, 0])
    kv, days, unpriced = {}, [], 0
    for p in sorted(SHADOW_DIR.glob("*.json.gz")):
        f = read_json_gz(p)
        full, month = f.get("full", []), f["month"]
        if not full:
            continue
        band = {}                                   # (date, he) -> 0 cheap, 1 other
        for d in full:
            for h, v in enumerate(_hub(d)):
                unpriced += v is None
                band[(d, h + 1)] = b = 0 if v is not None and v <= CHEAP else 1
                hours[month][b] += 1
        days += full
        ix = {k: i for i, k in enumerate(f["columns"])}
        cons = [((c[0], *sorted((c[2], c[3]))), c[4]) for c in f["constraints"]]
        for r in f["rows"]:
            b, rent = band.get((r[0], r[1])), r[ix["rent"]]
            if b is None or not rent or rent <= 0:
                continue
            k, v = cons[r[ix["c"]]]
            kv[k] = v
            a = agg[(month, k)]
            a[b] += rent
            a[2 + b].add((r[0], r[1]))
    if not days:
        print("rent_rank: no day read with area limits yet; nothing written")
        return
    names = sorted(kv)
    pos = {k: i for i, k in enumerate(names)}
    first, last = min(days), max(days)
    span = (dt.date.fromisoformat(last) - dt.date.fromisoformat(first)).days + 1
    write_json_gz(PATH, {
        "built": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "from": first, "through": last, "days": len(days), "missing": span - len(days), "cheap": CHEAP, "unpriced": unpriced,
        "hours": [[m, *v] for m, v in sorted(hours.items())],
        "constraints": [[*k, kv[k]] for k in names],
        "columns": COLUMNS,
        "rows": [[m, pos[k], round(a[0]), round(a[1]), len(a[2]), len(a[3])] for (m, k), a in sorted(agg.items())],
    })
    print(f"rent_rank: {len(days)} days, {first} to {last}, {span - len(days)} missing, {len(names)} constraints")


if __name__ == "__main__":
    build()
