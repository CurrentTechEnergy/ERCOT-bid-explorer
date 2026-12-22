"""Ancillary services (AS) for the Ancillary services page: what each technology offers, what it is
awarded and what that pays, day-ahead and in real time, since RTC+B (Dec 7, 2025), and who
held AS by month since 2019.

Sources, all read from the raw store only (never asked of ERCOT here; the update run has already
stored the day's files by the time this runs):

  60-day DAM disclosure   60d_DAM_Generation_Resource_ASOffers, _ESR_ASOffers, _Load_Resource_ASOffers and
                          _AS_Only_Offers (offers); the Gen_Resource, ESR and Load_Resource data files
                          and _AS_Only_Awards (awards, MCPC, HSL)
  60-day SCED disclosure  60d_SCED_Resource_AS_OFFERS (offers, every SCED run); the generation, ESR and
                          Load Resource data files (awards, status, AS capability)

An AS offer is up to five blocks.  Each block is one lot of MW with a price per service, so the
same MW can be offered for several services at once and curves must not be added across services.
Block quantities add up (on the days checked, a unit fully in the money is awarded their sum).
Within a service a block counts once, at its lowest price among the sub-types (RRS: PFR, FFR, UFR;
ECRS: SCED-dispatchable and offline; Non-Spin: online and offline).

What counts as offered:
  day-ahead   each resource capped at its size: HSL, and for a battery HSL less LSL
  real time   resources on outage (status OUT) left out; each capped at the AS capability ERCOT
              reports in the same run: MW for RRS, and a ramp rate in MW a minute for the others, times
              the service's minutes (Reg 5, ECRS 10, Non-Spin 30).  Load Resources report none
              and are capped at their maximum consumption.  Raw real-time offers run well past
              what a unit can deliver, which is why.  The first SCED run of each quarter hour.
A combined-cycle train counts once, at its largest configuration at each price.

data/as/{date}.json.gz
  {"date", "format", "grid": GRID,
   "offers": {"da" | "rt": {service: {tech: [24 x [MW at or below each grid price]]}}},
   "award":  {"da" | "rt": {service: {tech: [24 x MW]}}},
   "mcpc":   {"da" | "rt": {service: [24 x $/MW per hour, null]}},
   "n": {tech: [resources offering any AS day-ahead, resources in the DAM file]},
   "cap": {tech: MW},          largest HSL of the day, summed over units (a train once)
   "rrs_reported": bool}       false on early days, whose SCED files carry no RRS capability: it is then
                              estimated (a battery's full range, 20% of an online thermal unit's HSL)
Techs are the site's, plus "load" (Load Resources) and "as_only" (day-ahead offers with no resource
behind them, allowed since RTC+B; they have no real-time side).  Self-arranged AS is not included.

data/as.json.gz (build): by month since 2019, from data/as_hist.json.gz (2019 to Nov 2025) and the
day files.
  {"from", "through", "services", "months": [...], "hours": {window: [n]},
   "held":  {"da" | "rt": {service: {tech: {window: [avg MW]}}}},
   "price": {"da" | "rt": {service: {window: [avg $/MW per hour]}}},
   "by_hour": {"months": [...], "held": {market: {service: {tech: [[24]]}}}, "price": {market: {service: [[24]]}}},
   "pay": {"months": [...], tech: {"as_da": [$], "as_rt": [$], "energy": [$], "cap": [MW]}},
   "units": [[unit, tech, hours with an award, avg MW, $, avg MW in cheap hours, $ in cheap hours], ...]}
Windows: "all"; "cheap", day-ahead system lambda at or below $10; "top4", each day's four highest.
"as_rt" is the real-time settlement: the real-time award less the day-ahead award at the real-time
MCPC.  "units" are coal, gas steam and combined cycle, day-ahead awards.

  python -m pipeline.ancillary --history DIR   # rebuild as_hist.json.gz from the release's as-*, as-share-*
                                               # and da-lambda-* months (done once, by hand)
  python -m pipeline.ancillary --local DAM.zip SCED.zip   # one day from zips on disk
"""
import argparse
import datetime as dt
import io
import os
import sys
import time
import zipfile
from pathlib import Path

import numpy as np
import pandas as pd

from .config import DATA_DIR, EMIL_60DAY, EMIL_DAM, TECH_OF_TYPE
from .curves import to_iso_date
from .groups import key_of
from .log import warn
from .rt_as import SERVICES, service_of
from .store import read_json_gz, write_json_gz

FORMAT = 1
DAY_DIR = DATA_DIR / "as"
PATH, HIST = DATA_DIR / "as.json.gz", DATA_DIR / "as_hist.json.gz"
START = "2025-12-07"            # RTC+B began Dec 5, 2025, but the Dec 6 SCED file's battery Reg Up and Reg Down award
                                # columns hold other fields (limits and offer prices), so its awards are unusable
LAG, SLACK = 60, 3
MAX_DAYS = 12                   # days built in a normal run (about 15 seconds each); the update workflow's as_days asks for more
CHEAP = 10.0
WINDOWS = ("all", "cheap", "top4")
FOSSIL = ("coal", "gas_steam", "combined_cycle")
GRID = np.array([0, .01, .02, .05, .1, .15, .2, .25, .3, .4, .5, .75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 7,
                 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22.5, 25, 27.5, 30, 35, 40, 45, 50, 60, 75, 100, 150,
                 200, 300, 500, 1000, 1998, 5000])
RRS_SHARE = 0.2                 # of HSL, where a file has no RRS capability
RAMP_MIN = {"regup": 5, "regdn": 5, "ecrs": 10, "nspin": 30}     # minutes a ramp-rate capability is held for
SUB = {"regup": "regup", "regdown": "regdn", "regdn": "regdn", "rrspfr": "rrs", "rrsffr": "rrs", "rrsufr": "rrs",
       "urs": "regup", "drs": "regdn", "rrspf": "rrs", "rrsuf": "rrs", "rrsff": "rrs", "ns": "nspin",     # SCED file, early days
       "ecrs": "ecrs", "offec": "ecrs", "onlinenonspin": "nspin", "offlinenonspin": "nspin", "nspin": "nspin"}
ONLY = {"REGUP": "regup", "REGDN": "regdn", "RRSPF": "rrs", "RRSFF": "rrs", "RRSUF": "rrs",
        "ECRSS": "ecrs", "ECRSM": "ecrs", "NSPIN": "nspin", "NSPNM": "nspin"}


def _norm(c) -> str:
    return "".join(ch for ch in str(c).lower() if ch.isalnum())


def _num(s) -> np.ndarray:
    return pd.to_numeric(s, errors="coerce").to_numpy(float)


def _member(zf, prefix):
    return next((n for n in zf.namelist() if Path(n).name.lower().startswith(prefix)), None)


def _read(zf, prefix, keep=None) -> pd.DataFrame | None:
    """One file of the zip, header stripped; keep(column) picks the columns read."""
    n = _member(zf, prefix)
    if n is None:
        return None
    with zf.open(n) as f:
        df = pd.read_csv(f, low_memory=False, usecols=(lambda c: keep(c.strip())) if keep else None)
    df.columns = [c.strip() for c in df.columns]
    return df


def _names(s) -> np.ndarray:
    return s.astype(str).str.strip().to_numpy()


def _he(s) -> np.ndarray:
    """Hour ending 1..24, 0 where unreadable (the fall-back day's repeated hour reads as its hour)."""
    return pd.to_numeric(s.astype(str).str.extract(r"(\d{1,2})")[0], errors="coerce").fillna(0).astype(int).to_numpy()


# ----------------------------------------------------------------- curves --
def curves(blocks: pd.DataFrame, cap: dict, n_slots: int) -> dict:
    """Offer blocks (slot, unit, tech, service, row, block, price, mw) -> {service: {tech: (n_slots, G)}},
    MW offered at or below each grid price.  cap: {(slot, unit, service): MW}; no entry is 0 MW."""
    out = {}
    if blocks.empty:
        return out
    b = blocks.groupby(["service", "tech", "unit", "slot", "row", "block"], sort=False, observed=True) \
        .agg(price=("price", "min"), mw=("mw", "max")).reset_index()
    b = b[b["price"] <= GRID[-1]]
    b["g"] = np.searchsorted(GRID, b["price"].to_numpy() - 1e-9)
    for (svc, tech), f in b.groupby(["service", "tech"], observed=True):
        keys, code = np.unique(f["unit"].to_numpy(str) + "|" + f["slot"].astype(str).to_numpy(str), return_inverse=True)
        m = np.zeros((len(keys), len(GRID)))
        np.add.at(m, (code, f["g"].to_numpy()), f["mw"].to_numpy())
        m = m.cumsum(axis=1)
        unit, slot = zip(*(k.rsplit("|", 1) for k in keys))
        slot = np.array(slot, int)
        if tech != "as_only":
            m = np.minimum(m, np.array([cap.get((s, u, svc), 0.0) for u, s in zip(unit, slot)])[:, None])
        # one train, one curve: its largest configuration at each price
        tk = [f"{key_of(u, tech)}|{s}" for u, s in zip(unit, slot)]
        order = pd.DataFrame(m).groupby(np.array(tk), sort=False).max()
        res = np.zeros((n_slots, len(GRID)))
        np.add.at(res, np.array([int(k.rsplit("|", 1)[1]) for k in order.index]), order.to_numpy())
        out.setdefault(svc, {})[tech] = res
    return out


def _blocks(df, slot, unit, tech) -> pd.DataFrame:
    """The PRICEn <service> / QUANTITY MWn columns of an AS offer file, one row per priced block."""
    row = pd.Series(np.arange(len(df)))
    out = []
    norm = {_norm(c): c for c in df.columns}
    for i in range(1, 6):
        if f"quantitymw{i}" not in norm:
            continue
        q = _num(df[norm[f"quantitymw{i}"]])
        for n, c in norm.items():
            if not n.startswith(f"price{i}") or n[len(f"price{i}"):] not in SUB:
                continue
            p = _num(df[c])
            ok = np.isfinite(p) & (q > 0)
            if ok.any():
                out.append(pd.DataFrame({"slot": slot[ok], "unit": unit[ok], "tech": tech[ok], "service": SUB[n[len(f"price{i}"):]],
                                         "row": row[ok], "block": i, "price": p[ok], "mw": q[ok]}))
    missing = set(SERVICES) - {SUB[n[6:]] for n in norm if n.startswith("price1") and n[6:] in SUB}
    if missing:
        raise ValueError(f"AS offer file without price columns for {sorted(missing)}: {list(df.columns)[:16]}")
    return pd.concat(out, ignore_index=True) if out else pd.DataFrame(columns=["slot"])


def _awards(df, slot, tech, out, runs) -> None:
    """Adds the frame's awarded MW to out[service][tech][slot], averaged over runs[slot] SCED runs."""
    for c in df.columns:
        n = _norm(c)
        if not ("awards" in n or n.endswith("awarded")) or not (svc := service_of(c.replace("Awarded", ""))):
            continue
        v = np.nan_to_num(_num(df[c]))
        for t in np.unique(tech[v != 0]):
            m = tech == t
            out.setdefault(svc, {}).setdefault(t, np.zeros(24))
            out[svc][t] += np.bincount(slot[m], weights=v[m], minlength=24)[:24] / np.maximum(runs, 1)


# -------------------------------------------------------------- day-ahead --
def dam_day(blob: bytes) -> tuple:
    """60-day DAM zip -> (operating day, the day-ahead half of the day file)."""
    zf = zipfile.ZipFile(io.BytesIO(blob))
    g, e = _read(zf, "60d_dam_gen_resource_data"), _read(zf, "60d_dam_esr_data")
    l = _read(zf, "60d_dam_load_resource_data")
    if g is None or e is None or l is None:
        raise ValueError("DAM zip without its generation, ESR or Load Resource data file")
    date = to_iso_date(g["Delivery Date"]).mode().iloc[0]
    tech_of, cap, award, big, one = {}, {}, {}, {}, np.ones(24)
    for df, name in ((g, "Resource Name"), (e, "Resource Name"), (l, "Load Resource Name")):
        unit, h = _names(df[name]), _he(df["Hour Ending"]) - 1
        if df is g:
            tech = df["Resource Type"].astype(str).str.strip().map(TECH_OF_TYPE).fillna("other").to_numpy(str)
        else:
            tech = np.full(len(df), "storage" if df is e else "load")
        ok = (h >= 0) & (h < 24)
        df, unit, h, tech = df[ok], unit[ok], h[ok], tech[ok]
        tech_of.update(zip(unit, tech))
        _awards(df, h, tech, award, one)
        if df.columns.isin(["HSL"]).any():
            size = np.nan_to_num(_num(df["HSL"]))
            if len(df) and tech[0] == "storage":
                hsl, size = size, size + np.clip(-np.nan_to_num(_num(df["LSL"])), 0, None)
            else:
                hsl = size
            for t, u, x in zip(tech, unit, hsl):
                k = (t, key_of(u, t))
                big[k] = max(big.get(k, 0.0), x)
        else:
            size = np.nan_to_num(_num(df["Max Power Consumption for Load Resource"]))
        for s, u, x in zip(h, unit, size):
            for svc in SERVICES:
                cap[s, u, svc] = x
    blocks, unknown = [], set()
    for prefix, name in (("60d_dam_generation_resource_asoffers", "Generation Resource Name"),
                         ("60d_dam_esr_asoffers", "Resource Name"), ("60d_dam_load_resource_asoffers", "Load Resource Name")):
        o = _read(zf, prefix)
        if o is None:
            raise ValueError(f"DAM zip without its {prefix} file")
        unit, h = _names(o[name]), _he(o["Hour Ending"]) - 1
        unknown |= set(unit) - set(tech_of)
        ok = (h >= 0) & (h < 24) & np.array([u in tech_of for u in unit], bool)
        f = _blocks(o[ok].reset_index(drop=True), h[ok], unit[ok], np.array([tech_of[u] for u in unit[ok]], str))
        f["row"] = f["row"].astype(str) + prefix
        blocks.append(f)
    if unknown:
        warn(f"AS {date}: {len(unknown)} resource(s) with a day-ahead AS offer and no data row, e.g. {sorted(unknown)[:3]}")
    o = _read(zf, "60d_dam_as_only_offers")
    if o is not None and len(o):
        svc, h = o["AS Type"].astype(str).str.strip().map(ONLY), _he(o["Hour Ending"]) - 1
        if svc.isna().any():
            warn(f"AS {date}: AS-only types not read: {sorted(set(o['AS Type'][svc.isna()].astype(str)))}")
        for i in range(1, 6):
            q, p = _num(o[f"AS Only Offer MW{i}"]), _num(o[f"AS Only Offer Price{i}"])
            ok = (q > 0) & np.isfinite(p) & svc.notna().to_numpy() & (h >= 0) & (h < 24)
            blocks.append(pd.DataFrame({"slot": h[ok], "unit": [f"only{j}" for j in np.flatnonzero(ok)], "tech": "as_only",
                                        "service": svc[ok], "row": "0", "block": i, "price": p[ok], "mw": q[ok]}))
        a = _read(zf, "60d_dam_as_only_awards")
        if a is not None and len(a):
            svc, h = a["AS Type"].astype(str).str.strip().map(ONLY).to_numpy(), _he(a["Hour Ending"]) - 1
            v = np.nan_to_num(_num(a["Total Award"]))
            for s in SERVICES:
                m = (svc == s) & (h >= 0) & (h < 24)
                if v[m].any():
                    award.setdefault(s, {})["as_only"] = np.bincount(h[m], weights=v[m], minlength=24)[:24]
    b = pd.concat([x for x in blocks if len(x)], ignore_index=True)
    offers = curves(b, cap, 24)
    mcpc = {}
    for c in g.columns:
        if _norm(c).endswith("mcpc") and (s := service_of(c)):
            v, h = _num(g[c]), _he(g["Hour Ending"]) - 1
            mcpc[s] = [next(iter(v[(h == i) & np.isfinite(v)]), None) for i in range(24)]
    offering = {}
    for u, t in set(zip(b["unit"], b["tech"])):
        offering.setdefault(t, set()).add(key_of(u, t))
    fleet = {}
    for u, t in tech_of.items():
        fleet.setdefault(t, set()).add(key_of(u, t))
    size = {}
    for (t, _), x in big.items():
        size[t] = size.get(t, 0.0) + x
    return date, {"offers": offers, "award": award, "mcpc": mcpc,
                  "n": {t: [len(offering.get(t, ())), len(v)] for t, v in sorted(fleet.items()) if offering.get(t)},
                  "cap": {t: round(x) for t, x in sorted(size.items()) if x}}


# -------------------------------------------------------------- real time --
def _first_runs(stamps) -> dict:
    """The day's first SCED run in each quarter hour: {timestamp: slot 0..95}."""
    out, seen = {}, set()
    for t in sorted(set(stamps)):
        q = int(t[11:13]) * 4 + int(t[14:16]) // 15
        if q not in seen:
            seen.add(q)
            out[t] = q
    return out


def _offer_lines(zf, runs) -> pd.DataFrame:
    """The AS offer file's rows for the runs wanted.  The file is about 350 MB, twelve runs an hour,
    so it is filtered line by line before pandas sees it."""
    n = _member(zf, "60d_sced_resource_as_offers")
    if n is None:
        raise ValueError("SCED zip without its AS offer file")
    want = {t.encode() for t in runs}
    with zf.open(n) as f:
        buf = [f.readline()]
        buf += [ln for ln in f if ln.split(b",", 1)[0].strip().strip(b'"') in want]
    df = pd.read_csv(io.BytesIO(b"".join(buf)), low_memory=False)
    df.columns = [c.strip() for c in df.columns]
    return df


def sced_day(blob: bytes) -> tuple:
    """60-day SCED zip -> (operating day, the real-time half of the day file)."""
    zf = zipfile.ZipFile(io.BytesIO(blob))
    ident = {"SCED Time Stamp", "Resource Name", "Resource Type", "Telemetered Resource Status", "Max Power Consumption", "HSL", "LSL"}
    keep = lambda c: c in ident or c.startswith(("AS Awards", "AS Capability"))
    frames = {k: _read(zf, p, keep) for k, p in (("gen", "60d_sced_gen_resource_data"), ("esr", "60d_esr_data_in_sced"),
                                                ("load", "60d_load_resource_data_in_sced"))}
    if any(f is None for f in frames.values()):
        raise ValueError(f"SCED zip without its {[k for k, f in frames.items() if f is None]} data file")
    for k, f in frames.items():
        f["ts"] = _names(f["SCED Time Stamp"])
    date = to_iso_date(frames["gen"]["ts"]).mode().iloc[0]
    day = pd.Series(frames["gen"]["ts"].unique())
    stamps = set(day[(to_iso_date(day) == date).to_numpy()])
    runs = _first_runs(stamps)
    per_hour = np.bincount([int(t[11:13]) for t in stamps], minlength=24)
    tech_of, cap, award, rrs_reported = {}, {}, {}, True
    for k, f in frames.items():
        f = f[f["ts"].isin(stamps)]
        unit, h = _names(f["Resource Name"]), f["ts"].str.slice(11, 13).astype(int).to_numpy()
        if k == "gen":
            tech = f["Resource Type"].astype(str).str.strip().map(TECH_OF_TYPE).fillna("other").to_numpy(str)
        else:
            tech = np.full(len(f), "storage" if k == "esr" else "load")
        tech_of.update(zip(unit, tech))
        _awards(f, h, tech, award, per_hour)
        slot = f["ts"].map(runs)
        m = slot.notna().to_numpy()
        f, unit, slot = f[m], unit[m], slot[m].astype(int).to_numpy()
        status = f["Telemetered Resource Status"].astype(str).str.strip().to_numpy()
        for svc in SERVICES:
            if k == "load":
                v = _num(f["Max Power Consumption"])
            else:
                cols = [c for c in f.columns if c.startswith("AS Capability") and service_of(c.replace("AS Capability", "")) == svc]
                if not cols and svc != "rrs":
                    raise ValueError(f"no AS capability column for {svc} in the {k} file")
                if not cols:
                    # the first months' files leave out the RRS capability: a battery's full range, a
                    # thermal unit's 20% of HSL while online (where most reported ones sit later)
                    rrs_reported = False
                    hsl = np.nan_to_num(_num(f["HSL"]))
                    v = (hsl + np.clip(-np.nan_to_num(_num(f["LSL"])), 0, None) if k == "esr"
                         else np.where(np.char.startswith(status.astype(str), "ON"), hsl * np.where(tech[m] == "hydro", 1.0, RRS_SHARE), 0.0))
                else:
                    v = np.nanmax(np.column_stack([np.nan_to_num(_num(f[c])) for c in cols]), axis=1) * RAMP_MIN.get(svc, 1)
            v = np.where(status == "OUT", 0.0, np.nan_to_num(v))
            cap.update(((s, u, svc), x) for s, u, x in zip(slot, unit, v) if x > 0)
    bad = sorted({f"{svc} {t}" for svc, by in award.items() for t, v in by.items() if v.min() < -1})
    if bad:         # an award can't be negative: the file's columns hold something else
        raise ValueError(f"negative AS awards for {bad}")
    o = _offer_lines(zf, runs)
    unit = _names(o["Resource Name"])
    ok = np.array([u in tech_of for u in unit], bool)
    o, unit = o[ok].reset_index(drop=True), unit[ok]
    slot = np.array([runs[t] for t in _names(o["SCED Timestamp"])], int)
    q = curves(_blocks(o, slot, unit, np.array([tech_of[u] for u in unit], str)), cap, 96)
    have = np.bincount([s // 4 for s in runs.values()], minlength=24)      # quarter hours with a run
    offers = {s: {t: m.reshape(24, 4, -1).sum(axis=1) / np.maximum(have, 1)[:, None] for t, m in x.items()} for s, x in q.items()}
    return date, {"offers": offers, "award": award, "rrs_reported": rrs_reported}


# --------------------------------------------------------------- day file --
def _rt_mcpc(date: str) -> dict:
    d = ((read_json_gz(DATA_DIR / "rt_mcpc.json.gz", default=None) or {}).get("days") or {}).get(date) or {}
    out = {}
    for s in SERVICES:
        v = np.array([np.nan if x is None else x for x in d.get(s, [])], float)
        if len(v) == 96 and np.isfinite(v).any():
            with np.errstate(all="ignore"):
                m = np.nanmean(v.reshape(24, 4), axis=1)
            out[s] = [None if np.isnan(x) else round(float(x), 2) for x in m]
    return out


def write_day(date: str, da: dict, rt: dict) -> Path:
    def tidy(x, nd):
        return {s: {t: np.round(m, nd).tolist() for t, m in sorted(x[s].items()) if np.any(m)} for s in SERVICES if s in x}
    whole = lambda x: {s: {t: [[int(v) for v in r] for r in m] for t, m in y.items()} for s, y in tidy(x, 0).items()}
    day = {"date": date, "format": FORMAT, "grid": GRID.tolist(),
           "offers": {"da": whole(da["offers"]), "rt": whole(rt["offers"])},
           "award": {"da": tidy(da["award"], 1), "rt": tidy(rt["award"], 1)},
           "mcpc": {"da": da["mcpc"], "rt": _rt_mcpc(date)}, "n": da["n"], "cap": da["cap"],
           "rrs_reported": rt["rrs_reported"]}
    path = DAY_DIR / f"{date}.json.gz"
    write_json_gz(path, day)
    return path


def day_files() -> list:
    return sorted(p.name[:10] for p in DAY_DIR.glob("20*.json.gz")) if DAY_DIR.exists() else []


# ------------------------------------------------------------------ fetch --
def _t(d) -> dt.datetime:
    return dt.datetime.combine(d, dt.time())


def _docs_near(docs, day, seen, unlisted):
    """Documents that may hold the day, best first: posted 60 days later, then within SLACK days,
    then files we hold that the API's archive does not list (loaded from ERCOT's website), whose ids
    fall between those of the files posted around then.  seen: {doc id: the day it held}."""
    due = day + dt.timedelta(days=LAG)
    posted = {d["docId"]: dt.date.fromisoformat(d["postDatetime"][:10]) for d in docs}
    known = [i for i, x in seen.items() if x == day.isoformat()]
    near = sorted((i for i, p in posted.items() if abs((p - due).days) <= SLACK), key=lambda i: abs((posted[i] - due).days))
    before = max((i for i, p in posted.items() if p < due - dt.timedelta(days=SLACK)), default=None)
    after = min((i for i, p in posted.items() if p > due + dt.timedelta(days=SLACK)), default=None)
    extra = [i for i in unlisted if before is not None and after is not None and before < i < after]
    return known + [i for i in near + extra if i not in seen]


def fetch(api, index: dict, limit: int | None = None) -> int:
    """Build the day files missing for 60-day days, newest first, from the raw store: `limit`,
    else AS_DAYS from the environment, else MAX_DAYS.  -> days left"""
    limit = int(os.environ.get("AS_DAYS") or MAX_DAYS) if limit is None else limit
    have = set(day_files())
    want = sorted((d for d in set(index["days"].get("60d", [])) & set(index["days"].get("dam", []))
                   if d >= START and d not in have), reverse=True)
    if not want or limit <= 0:
        return len(want)
    if not api.raw.enabled:
        warn("ancillary services: the raw store (R2) is not configured; no day files built")
        return len(want)
    todo = want[:limit]
    lo, hi = dt.date.fromisoformat(todo[-1]), dt.date.fromisoformat(todo[0])
    seen = index.setdefault("as_docs", {})        # {report: {doc id: the day it holds}}, files that held another day than expected
    listing, unlisted = {}, {}
    for emil in (EMIL_DAM, EMIL_60DAY):
        listing[emil] = api.list_archives(emil, _t(lo + dt.timedelta(days=LAG - 8)), _t(hi + dt.timedelta(days=LAG + 9)))
        ids = {d["docId"] for d in listing[emil]}
        unlisted[emil] = [i for i in index.get("docs", {}).get(emil, []) if i not in ids]
    was, api.store_only = api.store_only, True          # never ask ERCOT for a file again
    built = 0
    try:
        for d in todo:
            day, t0, halves = dt.date.fromisoformat(d), time.time(), {}
            for emil, parse in ((EMIL_DAM, dam_day), (EMIL_60DAY, sced_day)):
                known = {int(k): v for k, v in seen.setdefault(emil, {}).items()}
                for doc in _docs_near(listing[emil], day, known, unlisted[emil]):
                    try:
                        got, half = parse(api.download(emil, doc))
                    except Exception as ex:
                        warn(f"ancillary services {d} (doc {doc}): {type(ex).__name__}: {ex}")
                        continue
                    if got == d:
                        halves[emil] = half
                        break
                    seen[emil][str(doc)] = got          # a file posted off its schedule: don't open it for this day again
            if len(halves) < 2:
                warn(f"ancillary services {d}: no {' or '.join(e for e in (EMIL_DAM, EMIL_60DAY) if e not in halves)} file "
                     "in the raw store; the day is left out")
                continue
            p = write_day(d, halves[EMIL_DAM], halves[EMIL_60DAY])
            built += 1
            print(f"  ancillary services {d}: {p.stat().st_size / 1e3:.0f} KB, {time.time() - t0:.0f}s", flush=True)
    finally:
        api.store_only = was
    print(f"ancillary services: {built} day file(s) built, {len(want) - built} left")
    return len(want) - built


# ---------------------------------------------------------------- summary --
def _masks(lam) -> dict:
    """{window: bool[24]} from a day's 24 day-ahead system lambdas."""
    x = np.array([np.nan if v is None else v for v in lam], float)
    top = np.zeros(24, bool)
    if np.isfinite(x).sum() >= 4:
        top[np.argsort(-np.nan_to_num(x, nan=-1e9), kind="stable")[:4]] = True
    return {"all": np.ones(24, bool), "cheap": np.nan_to_num(x, nan=1e9) <= CHEAP, "top4": top}


def _arr(v) -> np.ndarray:
    return np.array([np.nan if x is None else x for x in v], float)


class _Months:
    """Sums by month and window of MW held and prices, for one market."""
    def __init__(self):
        self.held, self.price, self.hours = {}, {}, {}

    def add(self, month, masks, award, mcpc):
        h = self.hours.setdefault(month, dict.fromkeys(WINDOWS, 0))
        for w, m in masks.items():
            h[w] += int(m.sum())
            for s, x in award.items():
                for t, v in x.items():
                    k = (s, t, w, month)
                    self.held[k] = self.held.get(k, 0.0) + float(np.nansum(_arr(v)[m]))
            for s, v in mcpc.items():
                a = _arr(v)[m]
                n, c = self.price.get((s, w, month), (0.0, 0))
                self.price[s, w, month] = (n + float(np.nansum(a)), c + int(np.isfinite(a).sum()))

    def tables(self, months):
        held, price = {}, {}
        for s in SERVICES:
            for t in sorted({k[1] for k in self.held if k[0] == s}):
                held.setdefault(s, {})[t] = {w: [round(self.held.get((s, t, w, m), 0.0) / self.hours[m][w], 1)
                                                 if self.hours.get(m, {}).get(w) else None for m in months] for w in WINDOWS}
            price[s] = {w: [round(n / c, 2) if (c := self.price.get((s, w, m), (0, 0))[1]) and (n := self.price[s, w, m][0]) is not None
                            else None for m in months] for w in WINDOWS}
        return held, price


def _energy(months, used) -> dict:
    """{tech: [$]}: two-settlement energy revenue on the days used, by month, from the per-unit economics (econ.py)."""
    out = {}
    for t in FOSSIL + ("combustion_turbine", "storage"):
        e = read_json_gz(DATA_DIR / "econ" / f"{t}.json.gz", default=None)
        if not e:
            continue
        mon = np.array([months.index(d[:7]) if d in used else -1 for d in e["dates"]])
        tot = np.zeros(len(months))
        for u in e["units"].values():
            if not all(isinstance(u.get(k), list) and len(u[k]) == len(mon) for k in ("rev_rt", "rev_da", "rev_da_rt")):
                continue
            v = np.nan_to_num(_arr(u["rev_rt"])) + np.nan_to_num(_arr(u["rev_da"])) - np.nan_to_num(_arr(u["rev_da_rt"]))
            tot += np.bincount(mon[mon >= 0], weights=v[mon >= 0], minlength=len(months))
        out[t] = [round(x) for x in tot]
    return out


def build(index: dict | None = None) -> dict | None:
    """data/as.json.gz from the monthly history and the day files."""
    hist = read_json_gz(HIST, default=None)
    for d in day_files():
        if d < START:
            (DAY_DIR / f"{d}.json.gz").unlink()
    days = day_files()
    if hist is None and not days:
        warn("ancillary services: no history and no day files; as.json.gz left as it is")
        return None
    lam = (read_json_gz(DATA_DIR / "dam_lambda.json.gz", default=None) or {}).get("days") or {}
    acc = {"da": _Months(), "rt": _Months()}
    new = sorted({d[:7] for d in days})
    hod = {k: {} for k in ("da", "rt")}
    pay, units, used, cheap_h = {}, {}, [], 0
    for d in days:
        x = read_json_gz(DAY_DIR / f"{d}.json.gz")
        if not x["mcpc"].get("rt") and (p := _rt_mcpc(d)):       # the real-time price arrived after the file was built
            x["mcpc"]["rt"] = p
            write_json_gz(DAY_DIR / f"{d}.json.gz", x)
        if d not in lam:
            warn(f"ancillary services {d}: no day-ahead system lambda, so the day is left out of the monthly figures")
            continue
        used.append(d)
        mo, i, masks = d[:7], new.index(d[:7]), _masks(lam[d])
        cheap_h += int(masks["cheap"].sum())
        for k in ("da", "rt"):
            acc[k].add(mo, masks, x["award"][k], x["mcpc"][k])
            for s, by in x["award"][k].items():
                for t, v in by.items():
                    a = hod[k].setdefault(("held", s, t), np.zeros((len(new), 24)))
                    a[i] += np.nan_to_num(_arr(v))
            for s, v in x["mcpc"][k].items():
                a = hod[k].setdefault(("price", s), np.zeros((2, len(new), 24)))
                a[0, i] += np.nan_to_num(_arr(v))
                a[1, i] += np.isfinite(_arr(v))
        for t in {t for by in x["award"]["da"].values() for t in by} | {t for by in x["award"]["rt"].values() for t in by}:
            p = pay.setdefault(t, {k: np.zeros(len(new)) for k in ("as_da", "as_rt", "cap", "days")})
            for s in SERVICES:
                da, rt = (np.nan_to_num(_arr(x["award"][k].get(s, {}).get(t, [0] * 24))) for k in ("da", "rt"))
                p["as_da"][i] += float(np.nansum(da * _arr(x["mcpc"]["da"].get(s, [None] * 24))))
                if s in x["mcpc"]["rt"]:
                    p["as_rt"][i] += float(np.nansum((rt - da) * _arr(x["mcpc"]["rt"][s])))
            p["cap"][i] += x["cap"].get(t, 0)
            p["days"][i] += 1
        dam = read_json_gz(DATA_DIR / "dam" / f"{d}.json.gz", default=None) or {}
        for name, u in (dam.get("units") or {}).items():
            if u.get("tech") not in FOSSIL or not u.get("as"):
                continue
            mw, usd = np.zeros(24), np.zeros(24)
            for s, v in u["as"].items():
                a = np.nan_to_num(_arr((v + [None] * 24)[:24]))
                mw += a
                usd += a * np.nan_to_num(_arr(((dam.get("mcpc") or {}).get(s) or [None] * 24 + [None] * 24)[:24]))
            r = units.setdefault(key_of(name, u["tech"]), [u["tech"], 0, 0.0, 0.0, 0.0, 0.0])
            c = masks["cheap"]
            for j, v in enumerate((int((mw > 0).sum()), mw.sum(), usd.sum(), mw[c].sum(), usd[c].sum())):
                r[j + 1] += v
    months = sorted(set((hist or {}).get("months", [])) | {d[:7] for d in used})
    held, price, hours = {}, {}, {w: [] for w in WINDOWS}
    for k in ("da", "rt"):
        held[k], price[k] = acc[k].tables(months)
    for j, m in enumerate(months):
        old = (hist or {}).get("months", []).index(m) if hist and m in hist["months"] and m not in acc["da"].hours else None
        for w in WINDOWS:
            hours[w].append(hist["hours"][w][old] if old is not None else acc["da"].hours[m][w])
            if old is None:
                continue
            for s in SERVICES:
                price["da"][s][w][j] = hist["price"][s][w][old]
                for t, v in hist["held"].get(s, {}).items():
                    held["da"].setdefault(s, {}).setdefault(t, {q: [None] * len(months) for q in WINDOWS})[w][j] = v[w][old]
    n_days = np.array([sum(d[:7] == m for d in used) for m in new], float)
    by_hour = {"months": new, "held": {}, "price": {}}
    for k, x in hod.items():
        for key, a in x.items():
            if key[0] == "held":
                by_hour["held"].setdefault(k, {}).setdefault(key[1], {})[key[2]] = np.round(a / np.maximum(n_days, 1)[:, None], 1).tolist()
            else:
                by_hour["price"].setdefault(k, {})[key[1]] = [[round(n / c, 2) if c else None for n, c in zip(*r)] for r in zip(a[0], a[1])]
    energy = _energy(new, set(used))
    n_h = 24 * len(used)
    out = {"from": used[0] if used else None, "through": used[-1] if used else None, "days": len(used), "day_list": days, "services": SERVICES,
           "cheap": CHEAP, "cheap_hours": cheap_h, "months": months, "hours": hours, "held": held, "price": price, "by_hour": by_hour,
           "pay": {"months": new, "days": n_days.astype(int).tolist(),
                   **{t: {"as_da": np.round(p["as_da"]).tolist(), "as_rt": np.round(p["as_rt"]).tolist(), "energy": energy.get(t),
                          "cap": np.round(p["cap"] / np.maximum(p["days"], 1)).tolist()} for t, p in sorted(pay.items())}},
           "units": sorted(([u, r[0], r[1], round(r[2] / n_h, 1), round(r[3]), round(r[4] / cheap_h, 1) if cheap_h else None, round(r[5])]
                            for u, r in units.items() if r[1]), key=lambda r: -r[4])}
    write_json_gz(PATH, out)
    print(f"as.json.gz: {months[0]} to {months[-1]}, {len(used)} day file(s), {len(out['units'])} fossil units, "
          f"{PATH.stat().st_size / 1e3:.0f} KB")
    return out


# ---------------------------------------------------------------- history --
def build_history(folder: Path) -> None:
    """data/as_hist.json.gz: 2019 to Nov 2025 by month, day-ahead, from the history release's months:
    as-share-* (awards of Load Resources and of generators, and MCPC), as-* (thermal units' awards) and
    da-lambda-* (system lambda).  Generator awards less thermal ones are batteries and hydro, which the
    release does not split: "storage_hydro"."""
    acc, last = _Months(), START[:7]
    for p in sorted(folder.glob("as-share-*.parquet")):
        m = p.stem[-7:]
        if m >= last:
            continue
        share, th = pd.read_parquet(p), pd.read_parquet(folder / f"as-{m}.parquet")
        lam = pd.read_parquet(folder / f"da-lambda-{m}.parquet")
        for f in (share, th, lam):
            f["date"], f["he"] = f["date"].astype(str), f["he"].astype(int)
        lam = {d: x.drop_duplicates("he").set_index("he")["price"].reindex(range(1, 25)).to_numpy() for d, x in lam.groupby("date")}
        th = th.groupby(["date", "he", "tech"], observed=True)[SERVICES].sum().reset_index()
        th = {d: x for d, x in th.groupby("date")}
        for d, x in share.groupby("date"):
            if d not in lam:
                warn(f"AS history {d}: no day-ahead system lambda; day left out")
                continue
            award, mcpc = {}, {}
            for s, y in x.groupby("service"):
                y = y.drop_duplicates("he").set_index("he").reindex(range(1, 25))
                mcpc[s] = y["mcpc"].tolist()
                rest = y["gen"].fillna(0).to_numpy(float) + y["esr"].fillna(0).to_numpy(float)
                award[s] = {"load": y["lr"].fillna(0).to_numpy(float)}
                if d in th:
                    for t, z in th[d].groupby("tech", observed=True):
                        v = z.set_index("he")[s].reindex(range(1, 25)).fillna(0).to_numpy(float)
                        award[s][str(t)] = v
                        rest = rest - v
                award[s]["storage_hydro"] = np.clip(rest, 0, None)
            acc.add(m, _masks(lam[d]), award, mcpc)
    months = sorted(acc.hours)
    held, price = acc.tables(months)
    write_json_gz(HIST, {"months": months, "hours": {w: [acc.hours[m][w] for m in months] for w in WINDOWS}, "held": held, "price": price})
    print(f"as_hist.json.gz: {months[0]} to {months[-1]}, {HIST.stat().st_size / 1e3:.0f} KB")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--history", type=Path, metavar="DIR")
    ap.add_argument("--local", nargs=2, type=Path, metavar=("DAM_ZIP", "SCED_ZIP"))
    a = ap.parse_args(argv)
    if a.history:
        build_history(a.history)
    if a.local:
        (d1, da), (d2, rt) = dam_day(a.local[0].read_bytes()), sced_day(a.local[1].read_bytes())
        if d1 != d2:
            print(f"the DAM zip is {d1} and the SCED zip {d2}")
            return 1
        print(write_day(d1, da, rt))
    build()
    return 0


if __name__ == "__main__":
    sys.exit(main())
