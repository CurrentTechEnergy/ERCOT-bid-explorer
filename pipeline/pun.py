"""Which units sit inside a private use network (PUN), from ERCOT's PUN Capacity Report.

  NP10-323-SG  Private Use Network (PUN) Capacity Report (MIS report type 24675).  A zip holding one
               CSV, posted with each network model load (a few times a month, "Event - As Needed"):
               SubstationName, UnitName, RealPowerRatingMW (nameplate), CommercialOperationYear,
               IndustrialGenFacility (Yes/No).  It lists Generation Resources and Settlement Only
               Generators inside PUNs; the settlement-only ones never offer, so they have no SCED
               resource and match nothing here.

A PUN is an industrial or private site whose own load sits behind ERCOT's meter: SCED and settlement
see only what the site exports after that load, so a PUN unit's HSL and output read far below its
nameplate (Exxon Baytown: about 680 MW nameplate, about 50 MW of HSL summed over its units).

Only the newest posting is read, and only when it is newer than the one data/pun.json.gz was built
from.  The file is read from the raw store (pipeline/raw_store.py, bucket ercot-raw) first and kept
there when it has to be downloaded from ERCOT, as every report the pipeline fetches is.

Matching to SCED resources (each report row is <substation>_<unit>, the scheme SCED names follow):
  - a resource named exactly <substation>_<unit>, or one of its owner splits (<name>_J01.._J04);
  - a combined-cycle train <substation>_CC<n>: the report lists turbines and SCED offers the train,
    so every train at a PUN substation is a PUN train, and carries the substation's nameplate.

Writes data/pun.json.gz:
  {updated, posted (the report's publish time), doc (its MIS document id), file (its friendly name),
   sites: {substation: {mw: nameplate summed, industrial: bool, units: [[unit, mw, year or null], ...],
                        resources: [SCED resource names matched]}},
   resources: {resource: substation}}
The unit index (pipeline/unit_index.py) carries the result in its "pun" column.
"""
import csv
import datetime as dt
import io
import re
import zipfile

import requests

from .config import DATA_DIR
from .log import warn
from .store import read_json_gz, write_json_gz

PATH = DATA_DIR / "pun.json.gz"
EMIL = "np10-323-sg"
REPORT_TYPE = 24675
LIST = "https://www.ercot.com/misapp/servlets/IceDocListJsonWS?reportTypeId={}"
DOWNLOAD = "https://www.ercot.com/misdownload/servlets/mirDownload?doclookupId={}"
_SPLIT = re.compile(r"_J0\d$")
_TRAIN = re.compile(r"^(.*)_CC\d+$")


def newest_doc():
    """The newest posting: {"doc", "posted", "file"} (posted as YYYY-MM-DDTHH:MM:SS, Central)."""
    r = requests.get(LIST.format(REPORT_TYPE), timeout=60)
    r.raise_for_status()
    docs = [d["Document"] for d in r.json()["ListDocsByRptTypeRes"]["DocumentList"]]
    d = max(docs, key=lambda d: d["PublishDate"])
    return {"doc": d["DocID"], "posted": d["PublishDate"][:19], "file": d.get("FriendlyName", "")}


def read_report(blob: bytes) -> list:
    """The report zip (or its CSV) -> [[substation, unit, mw, year or None, industrial], ...]."""
    if blob[:2] == b"PK":
        with zipfile.ZipFile(io.BytesIO(blob)) as zf:
            blob = zf.read(next(n for n in zf.namelist() if n.lower().endswith(".csv")))
    rows = []
    for r in csv.DictReader(io.StringIO(blob.decode("utf-8-sig"))):
        r = {(k or "").strip(): (v or "").strip() for k, v in r.items()}
        sub, unit = r.get("SubstationName", ""), r.get("UnitName", "")
        if not sub or not unit:
            continue
        try:
            mw = float(r.get("RealPowerRatingMW") or 0)
        except ValueError:
            mw = 0.0
        yr = r.get("CommercialOperationYear", "")
        rows.append([sub, unit, mw, int(yr) if yr.isdigit() else None, r.get("IndustrialGenFacility", "").lower() == "yes"])
    return rows


def match(rows: list, units: dict) -> dict:
    """Report rows and the SCED resources ({name: tech}) -> the sites dict of data/pun.json.gz."""
    sites = {}
    for sub, unit, mw, yr, ind in rows:
        s = sites.setdefault(sub, {"mw": 0.0, "industrial": False, "units": [], "resources": set()})
        s["mw"] += mw
        s["industrial"] = s["industrial"] or ind
        s["units"].append([unit, round(mw, 2), yr])
        own = f"{sub}_{unit}"
        s["resources"].update(n for n in units if n == own or (_SPLIT.sub("", n) == own and n != own))
    for name, tech in units.items():
        m = _TRAIN.match(name)
        if tech == "combined_cycle" and m and m.group(1) in sites:
            sites[m.group(1)]["resources"].add(name)
    for s in sites.values():
        s["mw"] = round(s["mw"], 1)
        s["resources"] = sorted(s["resources"])
    return sites


def fetch_pun(units: dict, fetch=True, raw=None) -> dict:
    """Read the newest PUN report if it is newer than ours (fetch=True), match it to `units` ({name: tech})
    and write data/pun.json.gz; with nothing new, or fetch=False, only re-match the stored report to
    today's units.  -> the file's contents."""
    old = read_json_gz(PATH, default={}) or {}
    rows, meta = old.get("rows"), {k: old.get(k) for k in ("posted", "doc", "file")}
    try:
        d = newest_doc() if fetch else {"posted": ""}
        if d["posted"] > (old.get("posted") or ""):
            if raw is None:
                from .raw_store import RawStore
                raw = RawStore()
            blob = raw.get(EMIL, d["doc"])
            if blob is None:
                r = requests.get(DOWNLOAD.format(d["doc"]), timeout=120)
                r.raise_for_status()
                blob = r.content
                raw.put(EMIL, d["doc"], blob, {"postDatetime": d["posted"], "friendlyName": d["file"]})
            got = read_report(blob)
            if got:
                rows, meta = got, d
            else:
                warn(f"PUN capacity report ({EMIL}) doc {d['doc']}: no rows read; keeping the previous report")
    except Exception as e:
        warn(f"PUN capacity report ({EMIL}): failed: {type(e).__name__}: {e}")
    if not rows:
        return old
    sites = match(rows, units)
    out = {"updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), **meta, "rows": rows, "sites": sites,
           "resources": {n: sub for sub, s in sorted(sites.items()) for n in s["resources"]}}
    write_json_gz(PATH, out)
    print(f"PUN report ({meta.get('file') or meta.get('doc')}): {len(rows)} units at {len(sites)} sites, "
          f"{sum(s['mw'] for s in sites.values()) / 1e3:.1f} GW nameplate; {len(out['resources'])} SCED resources matched", flush=True)
    return out


def column(pun: dict, name: str):
    """The unit index's "pun" value for a resource: [substation, site nameplate MW, industrial, the unit's
    own nameplate MW (null for a combined-cycle train, which the report lists by turbine)], or None."""
    sub = (pun.get("resources") or {}).get(name)
    if not sub:
        return None
    s = pun["sites"][sub]
    own = next((u[1] for u in s["units"] if _SPLIT.sub("", name) == f"{sub}_{u[0]}"), None)
    return [sub, s["mw"], s["industrial"], own]
