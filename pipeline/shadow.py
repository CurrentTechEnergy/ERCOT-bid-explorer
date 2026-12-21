"""SCED shadow prices and binding transmission constraints, hourly, for naming the constraint
behind a node's separation from system lambda (congestion curtailment, nodal marginality).

Report (ERCOT Public API):
  NP6-86-CD  SCED Shadow Prices and Binding Transmission Constraints (posted every SCED run;
             each row is one binding or violated constraint in one run: SCEDTimeStamp,
             RepeatedHourFlag, ConstraintID, ConstraintName, ContingencyName, ShadowPrice,
             MaxShadowPrice, Limit, Value, ViolatedMW, FromStation, ToStation, FromStationkV,
             ToStationkV, CCTStatus)
Columns are matched loosely by name; a file whose columns are not recognised is skipped with a
warning naming them.  A posting can repeat runs, so rows are de-duplicated on run timestamp,
constraint, contingency and stations.  Rows in the repeated DST hour are dropped.

Area limits (generic transmission constraints and interfaces such as WESTEX, EASTEX, NELRIO)
cap the flow over a group of lines, so ERCOT leaves their stations blank and gives 0 kV.  They are
kept with "" for both stations.  (Until Dec 2026 the blank stations were read as missing and the
hourly grouping dropped every area limit.)

A run's hour ending is its timestamp's hour + 1.  For each operating day, hour and constraint
(name, contingency, from and to station) the store keeps the mean and the largest shadow price
over the runs the constraint is listed in (a listed constraint with a $0 shadow price was watched
but not binding), how many runs that was, the mean limit and flow, the largest violated MW and the
congestion rent.  Rent is shadow price x flow x the run's length, added up run by run; a run lasts
until the next one, at most MAX_RUN_MIN.

Every file read is in the raw store (pipeline/raw_store.py) first: read from there when it is
there, else downloaded from ERCOT and stored before it is parsed.  Without the store, or when it
can't be asked or a file can't be stored, nothing more is downloaded.  ERCOT posts one CSV an
hour, five minutes past, holding the hour before, so an operating day needs the files posted that
day and the first one of the next.  Yesterday's come one document at a time
(raw/np6-86-cd/<doc id>); older missing days come as one bulk zip per posting day
(raw/np6-86-cd/day-YYYY-MM-DD, CSVs only), oldest first, at most DAYS_PER_RUN days a run.

Writes data/shadow/YYYY-MM.json.gz:
  {"month", "dates": [operating days filled],
   "full": [the days read with area limits, flow and rent; the others are read again],
   "constraints": [[name, contingency, from station, to station, from kV, to kV], ...],
   "columns": COLUMNS,
   "rows": [[date, hour ending 1..24, index into constraints, mean $/MWh, max $/MWh,
             runs listed, mean limit MW, max violated MW, mean flow MW, rent $], ...]}

  python -m pipeline.shadow --sample      # parse the last few postings and print them (CI check)
"""
import argparse
import datetime as dt
import io
from zoneinfo import ZoneInfo

import pandas as pd

from .config import DATA_DIR
from .log import warn
from .raw_days import _bulk, day_key
from .store import iter_csvs, read_json_gz, write_json_gz

DIR = DATA_DIR / "shadow"
EMIL = "np6-86-cd"
DAYS_PER_RUN = 130
MAX_RUN_MIN = 6             # SCED runs every 5 minutes; a longer gap is a run missing from the files
FILES_PER_DAY = 23          # hourly files a finished day has at least (23 on the spring-forward day)
BACKFILL_FROM = dt.date(2025, 11, 30)     # the first 60-day day on the site
KEY = ["name", "cont", "frm", "to"]
EMPTY_ZIP = b"PK\x05\x06" + bytes(18)       # a posting day without files
# real-time congestion rent by month, $ million, that validate.py checks whole months against: the
# market monitor's monthly report (Potomac Economics, November 2026), except June, which is from
# ERCOT's congestion report because the monitor's figure (130.16) looks incomplete
PUBLISHED_RENT = {
    "2026-01": 224.98, "2026-02": 85.41, "2026-03": 219.53, "2026-04": 321.71, "2026-05": 153.28, "2026-06": 182.20,
    "2026-07": 145.43, "2026-08": 200.98, "2026-09": 235.82, "2026-10": 197.95, "2026-11": 186.78,
}
COLUMNS = ["date", "he", "c", "sp", "sp_max", "runs", "limit", "viol", "flow", "rent"]


def _norm(c) -> str:
    return "".join(ch for ch in str(c).lower() if ch.isalnum())


def _find(cols, *parts, exclude=()):
    for c in cols:
        n = _norm(c)
        if all(p in n for p in parts) and not any(x in n for x in exclude):
            return c
    return None

def read_runs(csvs) -> pd.DataFrame:
    """CSVs of NP6-86-CD -> one row per run and binding constraint (date, he, ts, name, cont,
    from, to, fkv, tkv, sp, limit, viol), de-duplicated."""
    frames = []
    for n, b in csvs:
        f = pd.read_csv(io.BytesIO(b))
        if f.empty:
            continue
        ts = _find(f.columns, "scedtimestamp") or _find(f.columns, "timestamp")
        name = _find(f.columns, "constraintname")
        sp = _find(f.columns, "shadowprice", exclude=("max",))
        if not (ts and name and sp):
            warn(f"shadow price file {n}: columns not recognised: {list(f.columns)}")
            continue

        def text(*parts, exclude=()):
            c = _find(f.columns, *parts, exclude=exclude)
            return f[c].fillna("").astype(str).str.strip() if c else ""   # blank: an area limit's stations

        def num(*parts):
            c = _find(f.columns, *parts)
            return pd.to_numeric(f[c], errors="coerce") if c else float("nan")

        g = pd.DataFrame({
            "ts": pd.to_datetime(f[ts].astype(str).str.strip(), format="%m/%d/%Y %H:%M:%S", errors="coerce"),
            "flag": text("repeatedhour"),
            "name": f[name].astype(str).str.strip(),
            "cont": text("contingency"),
            "frm": text("fromstation", exclude=("kv",)),
            "to": text("tostation", exclude=("kv",)),
            "fkv": num("fromstationkv"),
            "tkv": num("tostationkv"),
            "sp": pd.to_numeric(f[sp], errors="coerce"),
            "limit": num("limit"),
            "flow": pd.to_numeric(f["Value"], errors="coerce") if "Value" in f else float("nan"),
            "viol": num("violatedmw"),
        })
        g["flag"] = g["flag"].astype(str).str.upper()
        frames.append(g[(g["flag"] != "Y") & g["ts"].notna() & g["sp"].notna()])
    if not frames:
        return pd.DataFrame(columns=["date", "he", "ts"] + KEY + ["fkv", "tkv", "sp", "limit", "flow", "viol", "hours"])
    r = pd.concat(frames, ignore_index=True).drop_duplicates(subset=["ts"] + KEY)
    runs = pd.Series(sorted(r["ts"].unique()))
    gap = (runs.shift(-1) - runs).dt.total_seconds() / 60
    mins = gap.where(gap <= MAX_RUN_MIN, 5.0)       # also the last run read, whose gap is unknown
    r["hours"] = r["ts"].map(dict(zip(runs, mins / 60)))
    r["date"] = r["ts"].dt.strftime("%Y-%m-%d")
    r["he"] = r["ts"].dt.hour + 1
    return r.drop(columns="flag")


def hourly(runs: pd.DataFrame) -> pd.DataFrame:
    """Runs -> one row per date, hour ending and constraint."""
    g = runs.assign(rent=runs["sp"] * runs["flow"] * runs["hours"]).groupby(["date", "he"] + KEY, sort=True)
    return g.agg(fkv=("fkv", "first"), tkv=("tkv", "first"), sp=("sp", "mean"), sp_max=("sp", "max"),
                 runs=("ts", "nunique"), limit=("limit", "mean"), viol=("viol", "max"),
                 flow=("flow", "mean"), rent=("rent", "sum")).reset_index()


def _r(x, nd=2):
    return None if pd.isna(x) else round(float(x), nd)


def _merge_month(month: str, h: pd.DataFrame, dates: set) -> None:
    """Replace `dates` in the month file with the hourly rows `h` (already limited to month)."""
    path = DIR / f"{month}.json.gz"
    store = read_json_gz(path, default=None) or {"month": month, "dates": [], "constraints": [], "rows": []}
    cons = [tuple(c) for c in store["constraints"]]
    rows = [r + [None] * (len(COLUMNS) - len(r)) for r in store["rows"] if r[0] not in dates]
    keep = sorted({r[2] for r in rows})        # drop constraints only the replaced days used
    remap = {old: new for new, old in enumerate(keep)}
    cons = [cons[i] for i in keep]
    rows = [[r[0], r[1], remap[r[2]]] + r[3:] for r in rows]
    pos = {c[:4]: i for i, c in enumerate(cons)}
    for x in h.itertuples(index=False):
        k = (x.name, x.cont, x.frm, x.to)
        if k not in pos:
            pos[k] = len(cons)
            cons.append(k + (_r(x.fkv, 0), _r(x.tkv, 0)))
        rows.append([x.date, int(x.he), pos[k], _r(x.sp), _r(x.sp_max), int(x.runs), _r(x.limit, 1), _r(x.viol, 1), _r(x.flow, 1), _r(x.rent, 0)])
    rows.sort(key=lambda r: (r[0], r[1], r[2]))
    store.update(constraints=[list(c) for c in cons], rows=rows,
                 columns=COLUMNS, full=sorted(set(store.get("full", [])) | dates),
                 dates=sorted(set(store["dates"]) | dates))
    write_json_gz(path, store)


def filled_dates() -> set:
    """The days read with area limits, flow and rent."""
    out = set()
    for p in DIR.glob("*.json.gz") if DIR.exists() else []:
        out |= set((read_json_gz(p, default=None) or {}).get("full", []))
    return out


class NotStored(RuntimeError):
    """The raw store can't be asked, read or written: stop rather than download a file unkept."""


def _stored(api, key, fetch, doc) -> bytes:
    """The file at raw/<EMIL>/<key>; when it isn't there, fetch() it from ERCOT and store it."""
    have = api.raw.has(EMIL, key)
    if have is None:
        raise NotStored(f"the raw store can't be asked about {key}")
    if have:
        blob = api.raw.get(EMIL, key)
        if blob is None:
            raise NotStored(f"{key} is in the raw store but can't be read")
        return blob
    before = api.raw.stats["stored"]
    blob = fetch()                  # a single document is stored by api.download itself
    if blob:
        if api.raw.stats["stored"] == before:
            api.raw.put(EMIL, key, blob, doc)
        if api.raw.stats["stored"] == before:
            raise NotStored(f"{key} could not be stored")
    return blob


def _docs(api, start: dt.datetime, end: dt.datetime) -> list:
    """The CSV postings in [start, end)."""
    docs = api.list_archives(EMIL, start, end)
    return [x for x in docs if "xml" not in str(x.get("friendlyName", "")).lower()]


def _posting_day(api, d: dt.date) -> bytes:
    """The bulk zip of the CSVs posted on day d."""
    def fetch():
        t = dt.datetime.combine(d, dt.time())
        docs = _docs(api, t, t + dt.timedelta(days=1))
        return _bulk(api, EMIL, [x["docId"] for x in docs], d) if docs else b""
    return _stored(api, day_key(d), fetch, {"friendlyName": f"bulk download of the CSVs posted {d}"})


def _yesterday(api, day: dt.date) -> list:
    """The CSVs holding operating day `day`, one document at a time; [] while some are not posted."""
    t = dt.datetime.combine(day, dt.time())
    # five past midnight's file holds the day before; the last file is posted five past the next midnight
    docs = _docs(api, t + dt.timedelta(minutes=30), t + dt.timedelta(days=1, minutes=30))
    if len(docs) < FILES_PER_DAY:
        print(f"shadow prices {day}: {len(docs)} posting(s) so far, left for a later run")
        return []
    out = []
    for x in docs:
        blob = _stored(api, x["docId"], lambda: api.download(EMIL, x["docId"]), x)
        out.extend(iter_csvs(blob, "x.zip"))
    return out


def fetch_shadow(api, index: dict = None, today: dt.date = None) -> None:
    # ERCOT's date, not the runner's (UTC): in the evening the UTC date is a day ahead, and a posting
    # day still under way would be stored as if it were complete
    today = today or dt.datetime.now(ZoneInfo("America/Chicago")).date()
    if not api.raw.enabled:
        print("shadow prices: the raw store is not set up, so nothing is downloaded")
        return
    have = filled_dates()
    span = [BACKFILL_FROM + dt.timedelta(days=k) for k in range((today - BACKFILL_FROM).days)]
    missing = [d for d in span if d.isoformat() not in have]
    yesterday = today - dt.timedelta(days=1)
    parts = {}
    try:
        if yesterday in missing:
            csvs = _yesterday(api, yesterday)
            if csvs:
                parts[yesterday] = read_runs(csvs)
        zips = {}
        for d in [d for d in missing if d < yesterday][:DAYS_PER_RUN]:
            csvs = []
            for p in (d, d + dt.timedelta(days=1)):
                if p not in zips:
                    zips[p] = list(iter_csvs(_posting_day(api, p) or EMPTY_ZIP, "x.zip"))
                csvs += zips[p]
            zips.pop(d, None)
            if len(csvs) < FILES_PER_DAY:
                warn(f"shadow prices {d}: only {len(csvs)} file(s) posted; left for a later run")
                continue
            parts[d] = read_runs(csvs)
    except Exception as e:          # keep the days already read
        warn(f"shadow prices: stopped: {type(e).__name__}: {e}")
    for month in sorted({d.isoformat()[:7] for d in parts}):
        days = {d.isoformat(): r for d, r in parts.items() if d.isoformat().startswith(month)}
        runs = pd.concat([r[r["date"] == d] for d, r in days.items()], ignore_index=True)
        h = hourly(runs)
        _merge_month(month, h, set(days))
        print(f"shadow prices: {month}: {len(days)} day(s) read, {h['name'].nunique()} constraint(s), "
              f"rent ${h['rent'].sum() / 1e6:.1f}M, area limits {sorted(set(h.loc[h['frm'] == '', 'name']))}")
    have = filled_dates()
    left = [d for d in span if d.isoformat() not in have]
    print(f"shadow prices: {len(have)} day(s) held" + (f" ({min(have)} to {max(have)})" if have else "")
          + (f", {len(left)} still to fill" if left else ""))


def sample(api, hours=12):
    """Parse the last few hours' postings and print what was read.  Fails when there are none,
    so the PR check proves the parser on a real posting.  The window is wide because the
    archive's post times are Central while a runner's clock is UTC."""
    now = dt.datetime.now()
    docs = sorted(api.list_archives(EMIL, now - dt.timedelta(hours=hours), now), key=lambda x: x.get("postDatetime", ""))
    print(f"{EMIL}: {len(docs)} posting(s) in {hours} hours; names: {sorted({str(x.get('friendlyName'))[:60] for x in docs[:4]})}")
    docs = [x for x in docs if "xml" not in str(x.get("friendlyName", "")).lower()]
    if not docs:
        raise SystemExit(f"{EMIL}: no CSV postings in the last {hours} hours")
    csvs = list(iter_csvs(api.download(EMIL, docs[-1]["docId"]), "x.zip"))
    f = pd.read_csv(io.BytesIO(csvs[0][1]))
    print("  columns:", list(f.columns))
    print(f.head(3).to_string())
    runs = read_runs(csvs)
    h = hourly(runs)
    print(f"  area limits: {sorted(set(h.loc[h['frm'] == '', 'name']))}; rent ${h['rent'].sum():,.0f}")
    lost = set(f[_find(f.columns, "constraintname")].astype(str).str.strip()) - set(h["name"])
    if lost and not (f[_find(f.columns, "repeatedhour")].astype(str).str.upper() == "Y").any():
        raise SystemExit(f"{EMIL}: constraints in the file but not in the hourly rows: {sorted(lost)}")
    print(h.sort_values("sp", ascending=False).head(10).to_string())
    old = dt.datetime.combine(BACKFILL_FROM, dt.time())
    print(f"{EMIL}: {len(api.list_archives(EMIL, old, old + dt.timedelta(hours=2)))} posting(s) "
          f"in the first two hours of {BACKFILL_FROM}")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--sample", action="store_true", help="parse a few recent postings and print them")
    args = ap.parse_args(argv)
    from .ercot_api import ErcotAPI
    api = ErcotAPI()
    if args.sample:
        sample(api)
    else:
        fetch_shadow(api)


if __name__ == "__main__":
    main()
