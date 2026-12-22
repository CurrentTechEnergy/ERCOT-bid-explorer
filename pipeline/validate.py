"""Accuracy checks on the processed data, run after every update (no downloads).

Each operating day is checked against ERCOT's own independent aggregates and for internal
consistency:

  60-day vs 2-day   wind, solar and storage curves rebuilt from the 60-day unit data match
                    ERCOT's 2-day aggregate curves; thermal base points match the 2-day
                    generation summary (its Non-IRR plus "remaining resources" groups)
  internal          each technology's curve stays within its online HSL, the SCED view holds at
                    least the online LSL at the floor, base points stay within HSL
  2-day             wind, solar and thermal offers cover the base points in the generation summary
  runs              11 to 13 SCED runs per hour (0 in the spring-forward hour, about 24 in the
                    repeated fall-back hour)
  prices            system lambda for every hour and close to the hub average
  statuses          per-unit file: status codes and resource types the pipeline knows
  dam               DAM day file: awards within each hour's HSL (warning), 24 hours per unit,
                    and (recorded) how the day-ahead awards compare with real-time base points
  storage           battery day file (pipeline/storage): fleet discharging and charging rebuilt
                    from the per-unit base points match the 2-day generation summary's ESR
                    series; every battery has 24 hours; DAM awards within each battery's HSL
                    and LSL and never charging and discharging in the same hour; the state of
                    charge inside its min / max window; (recorded) how many batteries report a
                    state of charge and have DAM rows, and the DAM names without a SCED match;
                    (format 2) charging bids shrink and discharge offers grow as price rises,
                    both inside the fleet's LSL and HSL; (format 3) the same for the day-ahead
                    curves, inside the DAM HSL of the batteries that filed
  operator          operator-informed day file (pipeline/models/operator_informed.py): a model and
                    version, every unit with 24 hours of chances between 0 and 1, awards and
                    COP plan 0 or 1 (plan null where none), the reasons' hour between 1 and 24
  operator_scores   the operator model's scorecard (pipeline/models/operator_scores.py), checked
                    once per run under the pseudo-day "events": a model and version, the known
                    columns, every model in every month and technology, right at most hours,
                    caught at most the switches, a Brier sum at most the hours, and a month for
                    the latest operator day; and the turn-off points
                    (pipeline/models/operator_cutoffs.py): the known columns, a row set for
                    every operator day, award 0 to 2, off 0 or 1, a positive LSL and minimum
                    down time
  wear              run hours and starts by year (pipeline/wear.py), checked once per run under
                    the pseudo-day "events": hours add up, starts split into hot, intermediate
                    and cold
  as_day            ancillary services day file (pipeline/ancillary.py): 24 hours of every curve and
                    award, curves that never fall as price rises, awards within the MW offered
                    (warning), and day-ahead awards by technology equal to the DAM day file's
  as_months         the Ancillary services page's months, checked once per run under the pseudo-day
                    "events": one value per month and window, none negative, and the coal and gas
                    units' awards adding up to their technologies'
  shadow            constraint months (pipeline/shadow.py), checked once per run under the
                    pseudo-day "events" (warning): hours and runs in range, flow and rent on every
                    row, no negative rent, and at least one area limit in every month
  unit_curves       thermal offer curves by hour (pipeline/unit_curves.py): every hourly index
                    points at a stored curve, each curve's prices and MW never fall, and the
                    unit-hours with a curve file entry are the thermal unit-hours online in the
                    hourly unit file (data/60d-units)
  events            the unit events file (pipeline/events.py), checked once per run under the
                    pseudo-day "events": ids unique, every kind known, every unit a unit the
                    site knows (or fleet:<tech> for the fuel kind, a battery in
                    storage/units.json.gz, or a unit or train in trends first_seen), every date a real date inside the loaded record (thermal
                    events inside the 60-day days), a first-seen date on every event; and storage/units.json.gz: one value
                    per day for every field of every battery, no negative size or MWh, day-ahead
                    coverage never above the output it covers; and
                    storage/bench.json.gz (battery_bench.py): one value per day per field, the
                    perfect battery at least zero (unless it ended the day net charging) and within one cycle a day, cycles per day
                    within 0 to 3, average prices within -$1,000 to $10,000, and the 1-, 2- and
                    4-hour top-bottom spreads in that order and never below zero; and
                    renewables/years.json.gz (renew_years.py): one value per month and day per
                    field, no negative size or energy, no more energy than the fleet could make,
                    capture prices and the $0-or-below share in range; and thermal/years.json.gz
                    (thermal_years.py): one value per day per field for every thermal technology,
                    no negative energy, starts or start cost, the realised $/MWh within -$1,000 to
                    $10,000 on a day with real output, and no technology missing from a day the
                    file covers; and renewables/earned.json.gz (renew_earned.py): one value per
                    day per field for wind and solar, no negative energy or curtailment, the
                    realised $/MWh within -$1,000 to $10,000 on a day with real output

A check is an "error" when the numbers cannot both be right (a parsing or mapping bug), a
"warning" when something is worth a look, and "info" when it is only recorded.  Results that did not pass are kept per day in data/validation.json.

Usage:
  python -m pipeline.validate                 # days not yet in validation.json
  python -m pipeline.validate --all           # every day
  python -m pipeline.validate 2026-07-15 ...  # given days
Exits 1 if any checked day has an error (unless --no-fail).
"""
import argparse
import datetime as dt
import json
import sys
import warnings

import numpy as np

from . import private
from .config import DATA_DIR, PRICE_GRID, TECH_OF_TYPE, UNIT_DATA_DIR
from .log import warn, write_summary
from .store import read_json_gz

REPORT_PATH = DATA_DIR / "validation.json"
THERMAL = ["nuclear", "coal", "combined_cycle", "gas_steam", "combustion_turbine", "hydro", "other"]
I_ZERO = int(np.searchsorted(PRICE_GRID, 0))
I_FLOOR = int(np.searchsorted(PRICE_GRID, -249))
I_TOP = PRICE_GRID.size - 1

# Status codes seen in the 60-day disclosure.  Online = starts with "ON" (pipeline convention);
# STARTUP, SHUTDOWN, EMR, EMRSWGR and blank count as neither online nor offline.
KNOWN_STATUSES = {"ON", "ONREG", "ONOS", "ONOSREG", "ONDSR", "ONDSRREG", "ONTEST", "ONEMR", "ONEMRSW",
                  "ONRUC", "ONOPTOUT", "ONHOLD", "ONSC", "ONFFRRRS", "ONRR", "ONRL",
                  "OFF", "OFFNS", "OFFQS", "OUT", "EMR", "EMRSWGR", "STARTUP", "SHUTDOWN", ""}

# Tolerances.  Calibrated on Dec 2025 - Oct 2026, where every day passes the error limits.
TOL = {
    "irr_curve_mw": 300,       # wind / solar: 60-day vs 2-day curve, MW, plus...
    "irr_curve_pct": 0.03,     # ...3% of the 2-day value
    "storage_curve_mw": 600,   # storage: 60-day vs 2-day curve, MW, plus...
    "storage_curve_pct": 0.05,
    "base_point_median_mw": 1000,  # thermal base point vs generation summary: median hour, MW (error)
    "base_point_max_mw": 2500,     # same, worst hour, MW (warning)
    "irr_bp_mw": 2500,         # wind / solar base point vs generation summary, MW (warning)
    "limit_mw": 5,             # curve vs HSL / LSL, base point vs HSL: rounding slack, MW
    "lambda_hub": 0.5,         # min hourly correlation of system lambda and hub average (warning)
    "storage_bp_mw": 400,      # fleet discharging / charging vs generation summary ESR series: median hour, MW (error)
    "storage_bp_max_mw": 1000, # same, worst hour (warning)
    "soc_mwh": 1.0,            # state of charge outside [min, max] by more than this, MWh (warning)
}


def _a(rows):
    """List of lists with None -> float array with NaN."""
    return np.array([[np.nan if v is None else v for v in (r if r is not None else [])] or [np.nan]
                     for r in rows], float) if rows else np.zeros((0, 0))


def _v(xs):
    return np.array([np.nan if v is None else v for v in xs], float)


def _hourly(rows, i):
    """24 values at grid index i from a 24 x grid curve list (None rows -> NaN)."""
    return np.array([np.nan if r is None or r[i] is None else r[i] for r in rows], float)


class Day:
    def __init__(self, date):
        self.date = date
        self.results = []      # [check, level ("ok" | "warning" | "error"), detail]

    def add(self, check, level, detail):
        self.results.append([check, level, detail])

    def limit(self, check, diff, allowed, what, warn_only=False):
        """diff, allowed: arrays over hours (NaN = not compared)."""
        ok = ~np.isnan(diff)
        if not ok.any():
            return
        over = ok & (np.abs(diff) > allowed)
        worst = int(np.nanargmax(np.where(ok, np.abs(diff) - allowed, -np.inf)))
        detail = f"{what}: largest gap {diff[worst]:+.0f} MW at hour {worst} (allowed {allowed[worst]:.0f})"
        if over.any():
            self.add(check, "warning" if warn_only else "error", f"{int(over.sum())} hour(s) out of range; {detail}")
        else:
            self.add(check, "ok", detail)


def _runs_check(day, source, runs, date):
    runs = np.asarray(runs, float)
    if runs.size != 24:
        day.add(f"runs_{source}", "error", f"{runs.size} hours instead of 24")
        return
    d = dt.date.fromisoformat(date)
    spring = d.month == 3 and d.weekday() == 6 and 8 <= d.day <= 14
    fall = d.month == 11 and d.weekday() == 6 and d.day <= 7
    bad = []
    for h, n in enumerate(runs):
        if spring and h == 2:
            ok = n == 0
        elif fall and h == 1:
            ok = 20 <= n <= 28
        else:
            ok = 10 <= n <= 18      # extra (manual) SCED runs add a few
        if not ok:
            bad.append(f"hour {h}: {n:.0f}")
    if bad:
        day.add(f"runs_{source}", "warning", "unusual SCED run counts: " + ", ".join(bad[:6]))
    else:
        day.add(f"runs_{source}", "ok", f"{runs.min():.0f} to {runs.max():.0f} runs per hour")


def check_day(date, have):
    day = Day(date)
    d2 = read_json_gz(DATA_DIR / "2d" / f"{date}.json.gz") if date in have["2d"] else None
    d6 = read_json_gz(DATA_DIR / "60d" / f"{date}.json.gz") if date in have["60d"] else None
    gen = read_json_gz(DATA_DIR / "2dgen" / f"{date}.json.gz") if date in have["2dgen"] else None
    pr = read_json_gz(DATA_DIR / "prices" / f"{date}.json.gz") if date in have["prices"] else None
    dam = read_json_gz(DATA_DIR / "dam" / f"{date}.json.gz") if date in have.get("dam", ()) else None

    if date in have.get("as", ()):
        _as_day_checks(day, read_json_gz(DATA_DIR / "as" / f"{date}.json.gz"), dam)
    if d2:
        _runs_check(day, "2d", d2["runs"], date)
    if d6:
        _runs_check(day, "60d", d6["runs"], date)

    # 60-day vs 2-day aggregate curves (wind, solar, storage)
    if d2 and d6:
        for tech in ("wind", "solar", "storage"):
            if tech not in d2["curves"] or tech not in d6["curves"]:
                continue
            mw, pct = ((TOL["storage_curve_mw"], TOL["storage_curve_pct"]) if tech == "storage"
                       else (TOL["irr_curve_mw"], TOL["irr_curve_pct"]))
            points = [("$0", I_ZERO), ("cap", I_TOP)] + ([("floor", I_FLOOR)] if tech == "storage" else [])
            for label, i in points:
                a, b = _hourly(d2["curves"][tech], i), _hourly(d6["curves"][tech], i)
                day.limit(f"curve_{tech}_{label.strip('$')}", b - a, mw + pct * np.abs(a),
                          f"{tech} offered at or below {label}, 60-day minus 2-day")

    # 60-day internal consistency, per technology and hour
    if d6:
        sn = d6["stat_names"]
        bad_top, bad_floor, bad_bp = [], [], []
        for tech, st in d6["stats"].items():
            s = _a(st)
            if s.shape[1] < len(sn):
                continue
            hsl, lsl, bp = s[:, sn.index("hsl")], s[:, sn.index("lsl")], s[:, sn.index("base_point")]
            top = _hourly(d6["curves"][tech], I_TOP)
            floor = _hourly(d6["curves"][tech], I_FLOOR)
            lim = TOL["limit_mw"]
            if np.nanmax(top - hsl, initial=-np.inf) > lim:
                bad_top.append(f"{tech} {np.nanmax(top - hsl):+.0f}")
            if tech != "storage" and np.nanmax(lsl - floor, initial=-np.inf) > lim:
                bad_floor.append(f"{tech} {np.nanmax(lsl - floor):+.0f}")
            # the base point counts ramping units too (parse_60day.RAMP_STATUSES), so their HSL with it
            cap = hsl + (s[:, sn.index("hsl_ramp")] if "hsl_ramp" in sn else 0)
            if np.nanmax(bp - cap, initial=-np.inf) > lim:
                bad_bp.append(f"{tech} {np.nanmax(bp - cap):+.0f}")
        for check, bad, what in (("hsl_cap", bad_top, "curve at the cap above online HSL"),
                                 ("base_point_hsl", bad_bp, "base point above the HSL of the units it counts")):
            day.add(check, "error" if bad else "ok", f"{what}: " + ", ".join(bad) if bad else f"no {what}")
        # Recorded, not judged: the SCED-view curves hold 2-4 GW less than online LSL at the floor on
        # every day so far, so not all minimum output sits at -$250 (cause not yet known).
        day.add("lsl_floor", "info", "online LSL above the SCED-view curve at -$249, MW: "
                + (", ".join(bad_floor) if bad_floor else "none"))

    # base points vs the 2-day generation summary
    if gen:
        h = gen["hourly"]
        if d6:
            sn = d6["stat_names"]
            bp6 = {t: _a(d6["stats"][t])[:, sn.index("base_point")] for t in d6["stats"]}
            if "sum_base_point_non_irr" in h and "sum_base_point_remaining_res" in h:
                # ERCOT's "remaining resources" group included storage until 22 Jun 2026 and excludes it
                # since; take whichever definition fits the day
                ref = _v(h["sum_base_point_non_irr"]) + _v(h["sum_base_point_remaining_res"])
                thermal = sum(bp6[t] for t in THERMAL if t in bp6)
                fits = [("excluding storage", thermal - ref)]
                if "sum_base_point_esr" in h:
                    fits.append(("including storage", thermal - (ref - _v(h["sum_base_point_esr"]))))
                with np.errstate(all="ignore"):
                    label, diff = min(fits, key=lambda f: np.nanmedian(np.abs(f[1])))
                if not np.isnan(diff).all():
                    med, worst = float(np.nanmedian(np.abs(diff))), int(np.nanargmax(np.abs(diff)))
                    detail = (f"thermal base point, 60-day minus generation summary (remaining resources "
                              f"{label}): median hour {med:.0f} MW, worst {diff[worst]:+.0f} MW at hour {worst}")
                    level = ("error" if med > TOL["base_point_median_mw"] else
                             "warning" if abs(diff[worst]) > TOL["base_point_max_mw"] else "ok")
                    day.add("base_point_thermal", level, detail)
            for tech, col in (("wind", "sum_base_point_wgr"), ("solar", "sum_base_point_pvgr")):
                if col in h and tech in bp6:
                    day.limit(f"base_point_{tech}", bp6[tech] - _v(h[col]), np.full(24, TOL["irr_bp_mw"]),
                              f"{tech} base point, 60-day minus generation summary", warn_only=True)
        if d2:
            # SCED cannot dispatch more than was offered: the 2-day curve at the cap covers the base point
            for tech, col in (("wind", "sum_base_point_wgr"), ("solar", "sum_base_point_pvgr"),
                              ("non_irr", "sum_base_point_non_irr")):
                if tech in d2["curves"] and col in h:
                    short = _v(h[col]) - _hourly(d2["curves"][tech], I_TOP)
                    allowed = 300 + 0.02 * np.abs(_v(h[col]))
                    day.limit(f"offer_covers_bp_{tech}", np.where(short > 0, short, 0.0), allowed,
                              f"{tech} base point above the 2-day curve at the cap", warn_only=True)

    # prices
    if pr:
        lam = _v(pr["lambda"]["hourly_mean"])
        missing = [h for h in range(24) if np.isnan(lam[h])]
        d = dt.date.fromisoformat(date)
        spring = d.month == 3 and d.weekday() == 6 and 8 <= d.day <= 14
        expected = [2] if spring else []
        if missing != expected:
            day.add("lambda_hours", "warning", f"no system lambda in hour(s) {missing}")
        else:
            day.add("lambda_hours", "ok", "system lambda in every hour")
        hub = pr.get("spp15", {}).get("HB_HUBAVG")
        if hub and len(hub) == 96:
            with np.errstate(all="ignore"), warnings.catch_warnings():
                warnings.simplefilter("ignore", RuntimeWarning)
                hh = np.nanmean(_v(hub).reshape(24, 4), axis=1)
            ok = ~np.isnan(hh) & ~np.isnan(lam)
            if ok.sum() >= 12 and np.std(lam[ok]) > 5 and np.std(hh[ok]) > 1:
                c = float(np.corrcoef(lam[ok], hh[ok])[0, 1])
                gap = float(np.median(hh[ok] - lam[ok]))
                level = "ok" if c >= TOL["lambda_hub"] else "warning"
                day.add("lambda_vs_hub", level, f"hourly correlation {c:.3f}, median hub minus lambda {gap:+.2f} $/MWh")

    # per-unit file: status codes and resource types
    unit_path = UNIT_DATA_DIR / "60d" / f"{date}.json.gz"
    if d6 and unit_path.exists():
        u = read_json_gz(unit_path)
        codes, types = set(), set()
        for e in u["units"].values():
            types.add(e["type"])
            codes.update(ev[1] for ev in e["status"] if ev[1] is not None)
        new_codes = sorted(codes - KNOWN_STATUSES)
        new_types = sorted(types - set(TECH_OF_TYPE))
        if new_codes or new_types:
            day.add("codes", "warning", "; ".join(
                ([f"new status code(s) {new_codes}"] if new_codes else []) +
                ([f"resource type(s) grouped as 'other': {new_types}"] if new_types else [])))
        else:
            day.add("codes", "ok", f"{len(codes)} status codes and {len(types)} resource types, all known")
    # DAM day file: awards within limits, complete hours, and the day-ahead vs real-time gap
    if dam:
        over, short, n_award = [], [], 0
        by_tech = {}
        for name, u in dam["units"].items():
            aw = [a for a in u.get("award", []) if a is not None]
            if len(u.get("award", [])) != dam.get("hours", 24):
                short.append(name)
            if aw:
                n_award += 1
                hsl_h = u.get("hsl_h") or [u.get("hsl")] * len(u["award"])
                pairs = [(a - hh, a, hh) for a, hh in zip(u["award"], hsl_h) if a is not None and hh is not None]
                if pairs:
                    worst = max(pairs, key=lambda p: p[0])
                    if worst[0] > TOL["limit_mw"]:
                        over.append(f"{name} {worst[1]:.0f} > HSL {worst[2]:.0f}")
                if u["tech"] in THERMAL:
                    acc = by_tech.setdefault(u["tech"], np.zeros(24))
                    for h, a in enumerate(u["award"][:24]):
                        if a is not None:
                            acc[h] += a
        if over:
            day.add("dam_awards", "warning", f"{len(over)} unit(s) awarded above that hour's HSL, e.g. {'; '.join(over[:3])}")
        elif short:
            day.add("dam_awards", "warning", f"{len(short)} unit(s) without a row for every hour, e.g. {short[:3]}")
        else:
            day.add("dam_awards", "ok", f"{n_award} units with a DAM energy award, all within HSL")
        if d6 and by_tech:
            stat = d6["stat_names"].index("base_point") if "stat_names" in d6 else LEGACY_STATS.index("base_point")
            gaps = []
            for tech, aw in by_tech.items():
                bp = _hourly(d6["stats"].get(tech) or [], stat)
                if bp.size == 24 and np.isfinite(bp).any():
                    gaps.append(f"{tech} {np.nanmedian(aw - bp):+.0f}")
            day.add("dam_vs_rt", "info", "DAM award minus real-time base point, median hour MW: " + ", ".join(gaps))
    # thermal offer curves by hour (pipeline/unit_curves)
    cv = read_json_gz(DATA_DIR / "60d-curves" / f"{date}.json.gz") if date in have["60d"] else None
    if cv:
        _curve_checks(day, cv, read_json_gz(DATA_DIR / "60d-units" / f"{date}.json.gz", default=None))
    # battery day file (pipeline/storage)
    st = read_json_gz(DATA_DIR / "storage" / f"{date}.json.gz") if date in have.get("storage", ()) else None
    if st:
        _storage_checks(day, st, gen, dam)
    oi = read_json_gz(DATA_DIR / "operator" / f"{date}.json.gz") if date in have.get("operator", ()) else None
    if oi:
        _operator_checks(day, oi)
    rt = read_json_gz(DATA_DIR / "rt-nodes" / f"{date}.json.gz", default=None)
    if rt:
        _rt_node_checks(day, rt, dam)
    return day


def _rt_node_checks(day, rt, dam):
    """Real-time node prices by hour (pipeline/rt_nodes): 24 hours per point, prices inside
    ERCOT's offer floor and cap plus adders, and a price for nearly every DAM unit's settlement point."""
    pts = rt.get("points") or {}
    short = [p for p, v in pts.items() if len(v) != 24]
    vals = np.array([x for v in pts.values() for x in v if x is not None], float)
    # node prices run past the $5,000 offer cap with congestion (Brownsville nodes near $11,100 at HE17 on 2026-05-09)
    bad = int(((vals < -5000) | (vals > 25000)).sum()) if vals.size else 0
    if short or bad or not pts:
        day.add("rt_nodes", "error", f"{len(pts)} points, {len(short)} without 24 hours, {bad} prices outside -$5,000 to $25,000")
    else:
        day.add("rt_nodes", "ok", f"{len(pts)} points, prices ${vals.min():,.0f} to ${vals.max():,.0f}")
    sps = {u.get("sp") for u in ((dam or {}).get("units") or {}).values() if u.get("sp")}
    if sps:
        miss = sorted(sps - set(pts))
        level = "ok" if len(miss) <= 0.02 * len(sps) else "warning"
        day.add("rt_nodes_cover", level, f"{len(sps) - len(miss)} of {len(sps)} DAM settlement points have RT prices"
                + (f"; missing e.g. {', '.join(miss[:5])}" if miss else ""))


def _operator_checks(day, oi):
    bad = []
    if not oi.get("model") or not oi.get("version"):
        bad.append("no model or version")
    for k, u in (oi.get("units") or {}).items():
        ps = [u.get("p")] + ([u["p_cop"]] if u.get("p_cop") is not None else [])
        if any(not isinstance(p, list) or len(p) != 24 or any(v is None or not 0 <= v <= 1 for v in p) for p in ps):
            bad.append(f"{k}: chances not 24 values in [0, 1]")
        elif len(u.get("award") or []) != 24 or any(v not in (0, 1) for v in u["award"]) \
                or len(u.get("plan") or []) != 24 or any(v not in (0, 1, None) for v in u["plan"]):
            bad.append(f"{k}: award or plan not 24 hours of 0 / 1")
        elif not 1 <= (u.get("why_h") or 0) <= 24:
            bad.append(f"{k}: reasons' hour outside 1 to 24")
    if not oi.get("units"):
        bad.append("no units")
    day.add("operator", "error" if bad else "ok", "; ".join(bad[:5]) or f"{len(oi['units'])} units, 24 hours each")


def _operator_cutoff_checks(day):
    from .models.operator_cutoffs import COLUMNS, PATH as CUTOFFS_PATH
    oc = read_json_gz(CUTOFFS_PATH, default=None)
    if oc is None:
        return
    bad = []
    if not oc.get("model") or not oc.get("version") or tuple(oc.get("columns") or ()) != COLUMNS:
        bad.append("no model or version, or columns not the builder's")
    days = (read_json_gz(DATA_DIR / "operator" / "index.json.gz", default=None) or {}).get("days", [])
    missing = [d for d in days if d not in oc.get("days", {})]
    if missing:
        bad.append(f"{len(missing)} operator day(s) without rows, e.g. {missing[:3]}")
    for d, rows in oc.get("days", {}).items():
        for r in rows:
            if len(r) != len(COLUMNS) or not (r[2] or 0) > 0 or r[3] not in (0, 1, 2) or not isinstance(r[4], (int, float)) \
                    or not isinstance(r[5], (int, float, type(None))) or r[6] not in (0, 1) or not (r[7] or 0) >= 1:
                bad.append(f"{d} {r[0]}: bad row")
                break
    day.add("operator_cutoffs", "error" if bad else "ok", "; ".join(bad[:5]) or f"{len(oc.get('days', {}))} days")


def _operator_score_checks(day):
    from .models.operator_scores import COLUMNS, MODELS, PATH as SCORES_PATH
    sc = read_json_gz(SCORES_PATH, default=None)
    if sc is None:
        return
    bad = []
    if not sc.get("model") or not sc.get("version"):
        bad.append("no model or version")
    if tuple(sc.get("columns") or ()) != COLUMNS or tuple(sc.get("models") or ()) != MODELS:
        bad.append("columns or models not the builder's")
    else:
        ci = {c: i for i, c in enumerate(COLUMNS)}
        seen = {}
        for r in sc.get("rows", []):
            seen.setdefault((r[ci["month"]], r[ci["tech"]]), set()).add(r[ci["model"]])
            if r[ci["right"]] > r[ci["hours"]] or r[ci["off_caught"]] > r[ci["off_n"]] or r[ci["on_caught"]] > r[ci["on_n"]] \
                    or (r[ci["brier"]] is not None and r[ci["brier"]] > r[ci["hours"]] + 1e-6) or min(v for v in r[6:] if v is not None) < 0:
                bad.append(f"{r[:6]}: counts out of range")
        bad += [f"{k}: models missing" for k, v in seen.items() if v != set(MODELS)]
        days = (read_json_gz(DATA_DIR / "operator" / "index.json.gz", default=None) or {}).get("days", [])
        if days and days[-1][:7] not in {m for m, _ in seen}:
            bad.append(f"no month for the latest operator day {days[-1]}")
    day.add("operator_scores", "error" if bad else "ok", "; ".join(bad[:5]) or f"{len(sc.get('rows', []))} rows, {len(MODELS)} models")


def _operator_history_checks(day):
    """History days (operator_history.py) come before the 60-day days, each with a reduced day file."""
    ix = read_json_gz(DATA_DIR / "operator" / "index.json.gz", default=None) or {}
    hist, live = ix.get("history_days") or [], ix.get("days") or []
    if not hist:
        return
    bad = []
    if live and hist[-1] >= live[0]:
        bad.append(f"history day {hist[-1]} not before the first 60-day day {live[0]}")
    if hist != sorted(set(hist)):
        bad.append("history days not sorted and unique")
    for d in (hist[0], hist[-1]):
        f = read_json_gz(DATA_DIR / "operator" / f"{d}.json.gz", default=None)
        if not f or not f.get("reduced") or not f.get("units"):
            bad.append(f"{d}: no reduced day file")
    day.add("operator_history", "error" if bad else "ok", "; ".join(bad) or f"{len(hist)} history days, {hist[0]} to {hist[-1]}")


def _goal_checks(day):
    """The goal page's data (pipeline/goal.py): a row for every year in each question."""
    g = read_json_gz(DATA_DIR / "goal.json.gz", default=None)
    if g is None:
        return
    years = sorted(g.get("years") or {})
    bad = [] if years else ["no years"]
    for q, rows in (("q1", g.get("q1", {}).get("rows")), ("q2", g.get("q2", {}).get("cost")),
                    ("q4", g.get("q4", {}).get("years"))):
        have = {str(r[0]) for r in rows or []}
        if not set(map(str, years)) <= have:
            bad.append(f"{q} missing {sorted(set(map(str, years)) - have)[:3]}")
    if not (g.get("q3") or {}).get("off"):
        bad.append("q3 has no off rows")
    day.add("goal", "error" if bad else "ok", "; ".join(bad) or f"{years[0]} to {g.get('through')}")


def _lsl_floor_checks(day):
    """The Turn-ons and Turn-offs daily minimum floor (pipeline/lsl_floor.py): one row per day in
    order with no repeats, hours ending 1 to 24, no negative MW, and each day's total floor and
    fossil floor within range (a total outside it is a gap or a parsing fault)."""
    from .lsl_floor import PATH as LF_PATH, COLUMNS as LF_COLS, TECHS as LF_TECHS, FOSSIL as LF_FOSSIL
    f = read_json_gz(LF_PATH, default=None)
    if f is None:
        return
    bad = []
    if f.get("columns") != LF_COLS:
        bad.append("columns changed")
    rows = f.get("rows") or []
    days = [r[0] for r in rows]
    if days != sorted(set(days)):
        bad.append("days out of order or repeated")
    ia, jf = LF_COLS.index("he"), LF_COLS.index("he_fos")
    for r in rows:
        v = dict(zip(LF_COLS, r))
        tot, fos = sum(v[t] for t in LF_TECHS), sum(v[f"{t}_fos"] for t in LF_FOSSIL)
        if not (1 <= r[ia] <= 24 and 1 <= r[jf] <= 24) or min(r[2:]) < 0:
            bad.append(f"{r[0]} hour or MW")
        elif not 5000 <= tot <= 60000 or not 2000 <= fos <= 55000:
            bad.append(f"{r[0]} floor {tot} / fossil {fos}")
    day.add("lsl_floor", "error" if bad else "ok",
            f"{len(bad)} problem(s), e.g. {bad[:4]}" if bad else f"{len(rows)} days, {f.get('from')} to {f.get('through')}")


def _as_day_checks(day, x, dam):
    """One day's AS offers and awards (pipeline/ancillary.py)."""
    from .ancillary import GRID
    shape, falls, over, off = [], [], [], []
    for mk in ("da", "rt"):
        for s, by in x["offers"][mk].items():
            for t, c in by.items():
                a = np.array(c, float)
                if a.shape != (24, len(GRID)):
                    shape.append(f"{mk} {s} {t}")
                elif (np.diff(a, axis=1) < 0).any() or a.min() < 0:
                    falls.append(f"{mk} {s} {t}")
        for s, by in x["award"][mk].items():
            for t, v in by.items():
                if len(v) != 24:
                    shape.append(f"award {mk} {s} {t}")
                    continue
                top = np.array(x["offers"][mk].get(s, {}).get(t) or np.zeros((24, len(GRID))), float)[:, -1]
                h = int(np.argmax(np.array(v) - top))
                if v[h] > top[h] * 1.05 + 25:
                    over.append(f"{mk} {s} {t} HE {h + 1}: {v[h]:.0f} MW awarded, {top[h]:.0f} offered")
    day.add("as_day", "error" if shape or falls else "ok",
            f"{len(shape)} series of the wrong size, {len(falls)} falling curve(s), e.g. {(shape + falls)[:3]}" if shape or falls
            else "24 hours, curves never fall")
    if over:
        day.add("as_offered", "warning", f"{len(over)} award(s) above the MW offered, e.g. {over[:3]}")
    tot = {}
    for u in ((dam or {}).get("units") or {}).values():
        for s, v in (u.get("as") or {}).items():
            tot[s, u["tech"]] = tot.get((s, u["tech"]), 0.0) + sum(q or 0 for q in v[:24])
    if dam:
        mine = {(s, t): sum(v) for s, by in x["award"]["da"].items() for t, v in by.items() if t not in ("load", "as_only")}
        bad = [f"{k[1]} {k[0]}: {mine.get(k, 0):.0f} against {tot.get(k, 0):.0f} MWh" for k in set(mine) | set(tot)
               if abs(mine.get(k, 0) - tot.get(k, 0)) > 5 + 0.01 * tot.get(k, 0)]
        day.add("as_awards", "error" if bad else "ok",
                f"{len(bad)} total(s) off the DAM day file, e.g. {bad[:3]}" if bad else "day-ahead awards equal the DAM day file's")


def _as_checks(day):
    """The Ancillary services page's months (pipeline/ancillary.py)."""
    from .ancillary import FOSSIL, PATH as AS_PATH, WINDOWS
    f = read_json_gz(AS_PATH, default=None)
    if f is None:
        return
    n, bad = len(f["months"]), []
    for k, tables in (("held", [(f"{m} {s} {t}", w) for m, x in f["held"].items() for s, y in x.items() for t, w in y.items()]),
                      ("price", [(f"{m} {s}", w) for m, x in f["price"].items() for s, w in x.items()])):
        for label, w in tables:
            for q in WINDOWS:
                v = w.get(q) or []
                if len(v) != n or any(x is not None and x < (0 if k == "held" else -0.01) for x in v):
                    bad.append(f"{k} {label} {q}")
    if f.get("days"):
        days = dict(zip(f["pay"]["months"], f["pay"]["days"]))
        i = {m: j for j, m in enumerate(f["months"])}
        for t in FOSSIL:
            a = sum((x[t]["all"][i[m]] or 0) * 24 * d for x in f["held"]["da"].values() if t in x for m, d in days.items() if d)
            b = sum(r[3] for r in f["units"] if r[1] == t) * 24 * f["days"]
            if abs(a - b) > 0.02 * max(a, b) + 24 * f["days"]:
                bad.append(f"{t}: units add up to {b:.0f} MWh, the months to {a:.0f}")
    day.add("as_months", "error" if bad else "ok",
            f"{len(bad)} problem(s), e.g. {bad[:4]}" if bad else f"{n} months, {f.get('days')} day files through {f.get('through')}")


def _wear_checks(day):
    """Run hours and starts by year (pipeline/wear.py): the known columns, one row per unit and
    year, run + offline + outage hours equal to the hours with a state, at most the hours in a
    year, and the starts by choice split exactly into hot, intermediate and cold."""
    from .wear import PATH as W_PATH, COLUMNS as W_COLS
    f = read_json_gz(W_PATH, default=None)
    if f is None:
        return
    bad = []
    if f.get("columns") != W_COLS:
        bad.append("columns changed")
    rows = f.get("rows") or []
    if len({(r[0], r[2]) for r in rows}) != len(rows):
        bad.append("a unit-year repeated")
    for r in rows:
        v = dict(zip(W_COLS, r))
        if v["run_h"] + v["off_h"] + v["out_h"] != v["hours"] or not 0 < v["hours"] <= 8784 \
                or v["starts"] != v["hot"] + v["inter"] + v["cold"] or min(r[3:]) < 0:
            bad.append(f"{r[0]} {r[2]}")
    day.add("wear", "error" if bad else "ok",
            f"{len(bad)} problem(s), e.g. {bad[:4]}" if bad else f"{len(rows)} unit-years through {f.get('through')}")


def _commit_mix_checks(day):
    """Day-ahead offers "How thermal is committed" (pipeline/commit_mix.py): known positions,
    bands and technologies, hours ending 1 to 24, no negative MW, a band's hours never more than
    all hours, and the average online minimum output in all hours within range."""
    from collections import defaultdict
    from .commit_mix import PATH as CM_PATH, POSITIONS, BANDS, TECHS as CM_TECHS
    f = read_json_gz(CM_PATH, default=None)
    if f is None:
        return
    bad = []
    hrs = {(m, he, b): n for m, he, b, n in f.get("hours", [])}
    for (m, he, b), n in hrs.items():
        if b not in BANDS or not 1 <= he <= 24 or n < 0 or n > hrs.get((m, he, "all"), 0):
            bad.append(f"hours {m} HE{he} {b}")
    tot = defaultdict(float)
    for m, he, t, p_, b, lsl, out in f.get("rows", []):
        if t not in CM_TECHS or p_ not in POSITIONS or b not in BANDS or not 1 <= he <= 24 or lsl < 0 or out < 0:
            bad.append(f"row {m} HE{he} {t} {p_} {b}")
        if b == "all":
            tot[m] += lsl
    for m, v in tot.items():
        n = sum(n for (mm, _, b), n in hrs.items() if mm == m and b == "all")
        if n and not 5000 <= v / n <= 60000:
            bad.append(f"{m} average online LSL {v / n:.0f} MW")
    day.add("commit_mix", "error" if bad else "ok",
            f"{len(bad)} problem(s), e.g. {bad[:4]}" if bad else f"{f.get('from')} to {f.get('through')}")


def _shadow_checks(day):
    """Constraint months (pipeline/shadow.py), days read with area limits: hours ending 1 to 24, no
    negative rent, runs an hour in range, flow and rent on every row, at least one area limit in
    every month (they have blank stations, and were once dropped for it), and a whole month's rent
    within 2% of the published figure where there is one."""
    from calendar import monthrange
    from .shadow import COLUMNS, DIR as SHADOW_DIR, PUBLISHED_RENT
    bad, n = [], 0
    for p in sorted(SHADOW_DIR.glob("*.json.gz")):
        f = read_json_gz(p)
        full = set(f.get("full", []))
        if not full:
            continue
        n += len(full)
        ix = {k: COLUMNS.index(k) for k in COLUMNS}
        rows = [r for r in f["rows"] if r[0] in full]
        for r in rows:
            if (not 1 <= r[ix["he"]] <= 24 or not 1 <= r[ix["runs"]] <= 30 or r[ix["flow"]] is None
                    or r[ix["rent"]] is None or r[ix["rent"]] < 0):
                bad.append(f"{r[0]} HE{r[1]} {f['constraints'][r[2]][0]}")
        if len(full) >= 7 and not any(c[2] == "" for c in f["constraints"]):
            bad.append(f"{f['month']}: no area limit")
        pub = PUBLISHED_RENT.get(f["month"])
        if pub and len(full) == monthrange(*map(int, f["month"].split("-")))[1]:
            got = sum(r[ix["rent"]] or 0 for r in rows) / 1e6
            if abs(got / pub - 1) > 0.02:
                bad.append(f"{f['month']}: rent ${got:.1f}M, published ${pub:.1f}M")
    if n:
        day.add("shadow", "warning" if bad else "ok", f"{len(bad)} problem(s), e.g. {bad[:4]}" if bad else f"{n} days")


def _rent_rank_checks(day):
    """Prices "Costliest transmission constraints" (pipeline/rent_rank.py): each month's rent the
    same as the constraint month's, hours adding up, and a hub price for nearly every hour."""
    from .rent_rank import PATH as RR_PATH
    from .shadow import COLUMNS, DIR as SHADOW_DIR
    f = read_json_gz(RR_PATH, default=None)
    if f is None:
        return
    bad, ir = [], COLUMNS.index("rent")
    hours = {m: (a, b) for m, a, b in f["hours"]}
    for m, (a, b) in hours.items():
        s = read_json_gz(SHADOW_DIR / f"{m}.json.gz", default=None) or {"rows": []}
        full = set(s.get("full", []))
        rows = [r for r in f["rows"] if r[0] == m]
        want, got = sum(max(r[ir] or 0, 0) for r in s["rows"] if r[0] in full), sum(r[2] + r[3] for r in rows)
        if abs(got - want) > max(1000, 1e-4 * want):
            bad.append(f"{m}: rent ${got / 1e6:.2f}M, constraint file ${want / 1e6:.2f}M")
        if a + b != 24 * len(full):
            bad.append(f"{m}: {a + b} hours for {len(full)} days")
        if any(r[4] > a or r[5] > b for r in rows):
            bad.append(f"{m}: a constraint with more hours than the month")
    if f["unpriced"] > 0.02 * 24 * f["days"]:
        bad.append(f"{f['unpriced']} hours without a hub price")
    day.add("rent_rank", "warning" if bad else "ok", f"{len(bad)} problem(s), e.g. {bad[:4]}" if bad else f"{f['from']} to {f['through']}, {f['days']} days")


def _da_sold_checks(day):
    """Day-ahead offers "How the output was sold: day-ahead or real time" (pipeline/da_sold.py): known ways,
    bands and technologies, hours ending 1 to 24, no negative MW, a band's hours never more than all
    hours, the share of wind and solar output sold day-ahead in all hours between 1% and 60%, and no
    energy-only share on battery charging (the DAM day files carry no energy-only bids)."""
    from collections import defaultdict
    from .da_sold import PATH as DS_PATH, WAYS, TECHS as DS_TECHS
    from .commit_mix import BANDS
    f = read_json_gz(DS_PATH, default=None)
    if f is None:
        return
    bad = []
    hrs = {(m, he, b): n for m, he, b, n in f.get("hours", [])}
    for (m, he, b), n in hrs.items():
        if b not in BANDS or not 1 <= he <= 24 or n < 0 or n > hrs.get((m, he, "all"), 0):
            bad.append(f"hours {m} HE{he} {b}")
    ren = defaultdict(float)
    for m, he, t, w, b, mw in f.get("rows", []):
        if t not in DS_TECHS or w not in WAYS or b not in BANDS or not 1 <= he <= 24 or mw < 0:
            bad.append(f"row {m} HE{he} {t} {w} {b}")
        if t == "storage_chg" and w == "eo":
            bad.append(f"row {m} HE{he} storage_chg eo")
        if b == "all" and t in ("wind", "solar") and w != "over":
            ren[w] += mw
    tot = ren["3p"] + ren["eo"] + ren["rt"]
    if tot and not 0.01 <= (ren["3p"] + ren["eo"]) / tot <= 0.6:
        bad.append(f"wind and solar sold day-ahead {(ren['3p'] + ren['eo']) / tot:.1%}")
    day.add("da_sold", "error" if bad else "ok",
            f"{len(bad)} problem(s), e.g. {bad[:4]}" if bad else f"{f.get('from')} to {f.get('through')}")


def _prices_checks(day):
    """The Prices page's data (pipeline/prices_years.py): every curve runs from high to low,
    percentiles and hour counts in order, no year with more hours than it has, ride-through
    shares and battery MW in range."""
    from .prices_years import PATH as PY_PATH, X as PY_X, expected_hours
    p = read_json_gz(PY_PATH, default=None)
    if p is None:
        return
    bad = []
    for key, ys in (p.get("data") or {}).items():
        for y, r in ys.items():
            c = [v for v in r.get("curve") or [] if v is not None]
            if len(r.get("curve") or []) != len(PY_X) or any(a < b - 1e-6 for a, b in zip(c, c[1:])):
                bad.append(f"{key} {y} curve")
            q = [r.get(k) for k in ("p1", "p5", "p50", "p95", "p99")]
            if None in q or any(a > b + 1e-6 for a, b in zip(q, q[1:])):
                bad.append(f"{key} {y} percentiles")
            if not 0 < r.get("n", 0) <= expected_hours(int(y)) + 1:
                bad.append(f"{key} {y} hours {r.get('n')}")
            n = r.get("cnt")
            if n and not (n["ge1000"] <= n["ge500"] <= n["ge100"] <= r["n"] and n["len20"] <= n["le0"] <= n["le10"] <= r["n"]):
                bad.append(f"{key} {y} counts")
            if any(len(r.get(k) or []) != 24 for k in ("hod_p50", "hod_mean", "hod_p95", "hod_p05")):
                bad.append(f"{key} {y} hour of day")
    for r in (p.get("ride") or {}).get("rows") or []:
        if r[3] is not None and not (r[4] and 0 <= r[3] / r[4] <= 1.5):
            bad.append(f"ride {r[0]}")
    if any(not 0 <= (b.get("mw") or 0) <= 100000 for b in (p.get("battery") or {}).values()):
        bad.append("battery MW out of range")
    day.add("prices_years", "error" if bad else "ok",
            f"{len(bad)} problem(s), e.g. {bad[:4]}" if bad else f"{len(p.get('data') or {})} series, {len((p.get('ride') or {}).get('rows') or [])} ride-through months")


def _storage_checks(day, st, gen, dam):
    f = st["fleet"]
    # fleet discharging and charging against ERCOT's own ESR sums (independent file)
    if gen:
        h = gen["hourly"]
        for k, col, sign in (("dis", "sum_base_point_esr_discharging", 1.0), ("chg", "sum_base_point_esr_charging", -1.0)):
            if col in h:
                diff = _v(f[k]) - sign * _v(h[col])
                if not np.isnan(diff).all():
                    med, worst = float(np.nanmedian(np.abs(diff))), int(np.nanargmax(np.abs(diff)))
                    level = ("error" if med > TOL["storage_bp_mw"] else
                             "warning" if abs(diff[worst]) > TOL["storage_bp_max_mw"] else "ok")
                    day.add(f"storage_{k}_vs_2dgen", level,
                            f"battery {'discharging' if k == 'dis' else 'charging'}, per-unit minus generation summary: "
                            f"median hour {med:.0f} MW, worst {diff[worst]:+.0f} MW at hour {worst}")
    # every battery has 24 hours; DAM awards within limits and one direction per hour; SOC in its window
    short, over, soc_out, n_dam, n_soc = [], [], [], 0, 0
    for name, u in st["units"].items():
        if any(len(u[k] or [None] * 24) != 24 for k in ("bp", "out")):
            short.append(name)
        if u.get("dam"):
            n_dam += 1
            hsl, lsl = u.get("hsl") or 0.0, u.get("lsl") or 0.0
            bad = [a for a in u["dam"] if a is not None and (a > hsl + TOL["limit_mw"] or a < lsl - TOL["limit_mw"])]
            if bad:
                over.append(f"{name} {max(bad, key=abs):.0f} outside [{lsl:.0f}, {hsl:.0f}]")
        if u.get("soc"):
            n_soc += 1
            lo, hi = u.get("soc_min"), u.get("soc_max")
            vals = [v for v in u["soc"] if v is not None]
            if vals and lo is not None and hi is not None and hi > lo and (min(vals) < lo - TOL["soc_mwh"] or max(vals) > hi + TOL["soc_mwh"]):
                soc_out.append(f"{name} {min(vals):.0f}-{max(vals):.0f} vs [{lo:.0f}, {hi:.0f}]")
    day.add("storage_hours", "error" if short else "ok",
            f"{len(short)} battery(ies) without 24 hourly values, e.g. {short[:3]}" if short else f"{st['n_units']} batteries with 24 hourly values")
    if n_dam:
        # a DAM award is one signed number per hour, so one direction per hour holds by construction;
        # the check that can fail is the award against the battery's limits
        day.add("storage_dam_awards", "warning" if over else "ok",
                f"{len(over)} battery(ies) awarded outside HSL / LSL, e.g. {'; '.join(over[:3])}" if over
                else f"{n_dam} batteries with a DAM energy award, all within their limits")
        if dam:
            sced_names = set(st["units"])
            unmatched = sorted(n for n, u in dam["units"].items() if u.get("tech") == "storage" and n not in sced_names)
            day.add("storage_dam_names", "warning" if len(unmatched) > 0.1 * max(n_dam, 1) else "ok" if not unmatched else "info",
                    f"{len(unmatched)} DAM battery name(s) without a SCED match, e.g. {unmatched[:3]}" if unmatched
                    else "every DAM battery name matches a SCED battery")
    else:
        day.add("storage_dam_awards", "info", "no DAM battery rows for this day (DAM ESR file not loaded)")
    if n_soc:
        day.add("storage_soc", "warning" if soc_out else "ok",
                f"{len(soc_out)} battery(ies) with a state of charge outside its window, e.g. {'; '.join(soc_out[:3])}" if soc_out
                else f"{n_soc} of {st['n_units']} batteries report a state of charge, all inside their windows")
    else:
        day.add("storage_soc", "info", "no state of charge for this day (per-unit file predates format 7)")
    _storage_offer_checks(day, st)
    _storage_da_checks(day, st)


def _storage_offer_checks(day, st):
    """Offer prices and MW by price (storage format 2): charging bids shrink and discharge offers
    grow as price rises, and both stay inside the fleet's limits."""
    f = st["fleet"]
    if not f.get("chg_ge"):
        day.add("storage_offers", "info", "no offer metrics in this battery day file (format 1)")
        return
    prices = sorted(f["chg_ge"], key=float)
    chg = np.array([_v(f["chg_ge"][p]) for p in prices])
    dis = np.array([_v(f["dis_le"][p]) for p in prices])
    if np.isnan(chg).all():
        day.add("storage_offers", "warning" if st.get("n_online") else "info", "no battery offer curves on this day")
        return
    tol = TOL["limit_mw"]
    with np.errstate(invalid="ignore"):
        bad_order = int((np.diff(chg, axis=0) > tol).sum() + (np.diff(dis, axis=0) < -tol).sum())
        over_chg = np.nanmax(chg[0] - (-_v(f["lsl"])))
        over_dis = np.nanmax(dis[-1] - _v(f["hsl"]))
    problems = ([f"{bad_order} hour-price step(s) where charging grows or discharge shrinks as price rises"] if bad_order else []) + \
               ([f"charging bids {over_chg:.0f} MW above the fleet's charging limit"] if over_chg > tol * 10 else []) + \
               ([f"discharge offers {over_dis:.0f} MW above the fleet's HSL"] if over_dis > tol * 10 else [])
    day.add("storage_offers", "error" if problems else "ok",
            "; ".join(problems) if problems else
            f"offer prices for {sum(1 for u in st['units'].values() if u.get('dis0'))} batteries; charging and discharge MW by price consistent with the fleet limits")


def _storage_da_checks(day, st):
    """Day-ahead offer side of the battery day file (storage format 3): charging bids shrink and
    discharge offers grow as price rises, the MW stay inside the DAM limits of the batteries that
    filed, and the HSL of batteries with a DAM curve never exceeds every DAM battery's HSL."""
    f = st["fleet"]
    if not f.get("da_chg_ge"):
        day.add("storage_da", "info" if not st.get("n_dam") else "error",
                "no day-ahead battery offers in this day file" + (" though it has DAM battery rows" if st.get("n_dam") else ""))
        return
    prices = sorted(f["da_chg_ge"], key=float)
    chg = np.array([_v(f["da_chg_ge"][p]) for p in prices])
    dis = np.array([_v(f["da_dis_le"][p]) for p in prices])
    da_hsl, dam_hsl = _v(f["da_hsl"]), _v(f["dam_hsl"])
    tol = TOL["limit_mw"]
    with np.errstate(invalid="ignore"):
        bad_order = int((np.diff(chg, axis=0) > tol).sum() + (np.diff(dis, axis=0) < -tol).sum())
        over_dis = np.nanmax(dis[-1] - da_hsl) if np.isfinite(dis).any() else 0.0
        over_hsl = np.nanmax(da_hsl - dam_hsl)
    problems = ([f"{bad_order} hour-price step(s) where day-ahead charging grows or discharge shrinks as price rises"] if bad_order else []) + \
               ([f"day-ahead discharge offers {over_dis:.0f} MW above the HSL of the batteries that filed"] if over_dis > tol * 10 else []) + \
               ([f"HSL with a DAM curve {over_hsl:.0f} MW above all DAM battery HSL"] if over_hsl > tol else [])
    n = sum(1 for u in st["units"].values() if u.get("da_dis0") or u.get("da_chg0"))
    day.add("storage_da", "error" if problems else "ok",
            "; ".join(problems) if problems else f"day-ahead offers for {n} batteries, MW by price consistent")


def _curve_checks(day, cv, uh):
    from .unit_curves import TECHS
    bad, n_curves = [], 0
    for name, u in cv["units"].items():
        n = len(u["curves"])
        n_curves += n
        if any(not -1 <= i < n for i in u["sub"] + u["used"]):
            bad.append(f"{name}: hourly index out of range")
        for p, mw in u["curves"]:
            if len(p) != len(mw) or np.any(np.diff(p) < -0.005) or np.any(np.diff(mw) < -0.05):
                bad.append(f"{name}: a curve whose price or MW falls")
                break
    if uh:
        names = [u[0] for u in uh["units"]]
        ci = {c: i + 2 for i, c in enumerate(uh["columns"])}
        online = lambda r: (r[ci["online_share"]] or 0) - ((r[ci["ramp_share"]] or 0) if "ramp_share" in ci else 0) > 0
        # hours with an online run; an hour only ramping (unit_hours_day format 2) has no curve
        want = {(names[r[0]], r[1]) for r in uh["rows"] if uh["units"][r[0]][2] in TECHS and online(r)}
        have_ = {(k, h + 1) for k, u in cv["units"].items() for h, v in enumerate(u["lim"]) if v is not None}
        # a unit online without any curve all day has no entry, so only extra hours are a mismatch
        extra = have_ - want
        # hours online with no output and no HSL: in curve files before format 2 and hourly unit
        # files before format 3, both rebuilt over a few runs, so the check waits for both
        same = (cv.get("format", 1) >= 2) == (uh.get("format", 1) >= 3)
        if extra and same:
            bad.append(f"{len(extra)} unit-hours with curves that the hourly unit file has offline")
        miss = {k for k in want - have_ if k[0] in cv["units"]}
        if miss and same:
            bad.append(f"{len(miss)} online unit-hours missing from units that have curves")
    day.add("unit_curves", "error" if bad else "ok", "; ".join(bad[:5]) or
            f"{len(cv['units'])} thermal units, {n_curves} distinct curves, indices and limits agree with the hourly unit file")


def check_files(index):
    """Checks on files built once per run rather than per day (events, per-battery daily rows,
    unit index)."""
    from .events import FUEL, KINDS, PATH as EVENTS_PATH, _train
    from .unit_index import PATH as UNIT_INDEX_PATH, TECHS as UNIT_INDEX_TECHS, THERMAL as UNIT_INDEX_THERMAL
    day = Day("events")
    ev = read_json_gz(EVENTS_PATH, default=None)
    if ev is None:
        return day
    events = ev.get("events", [])
    ids = [e.get("id") for e in events]
    dup = len(ids) - len(set(ids))
    day.add("events_ids", "error" if dup else "ok", f"{dup} duplicate id(s)" if dup else "unique")
    bad_kind = sorted({e.get("kind") for e in events if e.get("kind") not in KINDS})
    day.add("events_kinds", "error" if bad_kind else "ok", f"unknown kind(s) {bad_kind[:5]}" if bad_kind else "all known")
    known = set()
    for name, key in (("decisions.json.gz", "units"), ("groups_60d.json.gz", "units")):
        known |= set((read_json_gz(DATA_DIR / name, default={}) or {}).get(key, {}))
    known |= {u["unit"] for u in (read_json_gz(DATA_DIR / "trends_60d.json.gz", default={}) or {}).get("units", [])}
    for e in (read_json_gz(DATA_DIR / "renew_changes.json.gz", default={}) or {}).get("events", []):
        known.add(e.get("plant")); known |= set(e.get("units") or [])
    for e in (read_json_gz(DATA_DIR / "dam_offers.json.gz", default={}) or {}).get("events", []):
        known.add(e.get("plant")); known |= set(e.get("units") or [])
    known |= {f"fleet:{t}" for t in FUEL}      # fleet-wide fuel events
    su = read_json_gz(DATA_DIR / "storage" / "units.json.gz", default={}) or {}
    known |= set(su.get("units", {}))           # battery events
    tr = read_json_gz(DATA_DIR / "trends_60d.json.gz", default={}) or {}
    known |= {_train(u) for u in tr.get("first_seen") or {}}   # new units (combined cycle by train)
    ui = read_json_gz(UNIT_INDEX_PATH, default=None) or {}
    known |= {n for r in ui.get("rows", []) for n in (r[0], _train(r[0]))}     # every unit with a page
    d60 = sorted(index["days"].get("60d", []))
    # control events from the QSE/DME history merge reach back to 2019, before the 60-day record,
    # and can name units retired since: the unit and window checks cover them only inside the record
    hist = lambda e: e.get("kind") == "control" and d60 and (e.get("date") or "") < d60[0]
    # a plant's event (several units changing control together) is keyed by the plant, named by its units
    unknown = sorted({e["unit"] for e in events if not hist(e) and e.get("unit") not in known
                      and not (len(e.get("units") or []) > 1 and set(e["units"]) <= known)})
    day.add("events_units", "error" if unknown else "ok", f"{len(unknown)} unknown unit(s), e.g. {unknown[:5]}" if unknown else "all known")
    last = max((max(v) for v in index["days"].values() if v), default=None)
    bad_date = []
    for e in events:
        try:
            dt.date.fromisoformat(e.get("date") or "")
        except ValueError:
            bad_date.append(e.get("id")); continue
        if (last and e["date"] > last) or (not e["kind"].startswith(("renew_", "dam_")) and not hist(e) and d60 and not d60[0] <= e["date"] <= d60[-1]):
            bad_date.append(e["id"])
    day.add("events_dates", "error" if bad_date else "ok", f"{len(bad_date)} event(s) outside the record, e.g. {bad_date[:3]}" if bad_date else "inside the record")
    no_seen = [e["id"] for e in events if not e.get("seen")]
    day.add("events_seen", "error" if no_seen else "ok", f"{len(no_seen)} event(s) without a first-seen date" if no_seen else "every event dated")
    su = read_json_gz(DATA_DIR / "storage" / "units.json.gz", default=None)    # per-battery daily rows
    if su is not None:
        n = len(su.get("dates", []))
        bad = [u for u, r in su.get("units", {}).items() if set(r) != set(su.get("fields", [])) or any(len(v) != n for v in r.values())]
        neg = [u for u, r in su.get("units", {}).items() if any(v is not None and v < 0 for k in ("hsl", "soc_max", "dis", "chg") for v in r.get(k, []))]
        # day-ahead coverage never above the output it covers, hours with a DAM curve 0 to 24
        cov = [u for u, r in su.get("units", {}).items()
               if any(c is not None and o is not None and c > o + 0.5 for k in ("dis", "chg")
                      for c, o in zip(r.get(f"da_{k}_cov", []), r.get(f"out_{k}", [])))
               or any(h is not None and not 0 <= h <= 25 for h in r.get("da_h", []))]
        neg += cov
        day.add("storage_units", "error" if bad or neg else "ok",
                f"{len(bad)} battery row(s) not one value per day per field, {len(neg)} with a negative size or MWh "
                f"or day-ahead coverage above output, "
                f"e.g. {(bad + neg)[:3]}" if bad or neg else f"{len(su.get('units', {}))} batteries, {n} days")
    _battery_bench_checks(day)
    _renew_years_checks(day)
    _thermal_years_checks(day)
    _renew_earned_checks(day)
    _dam_offer_checks(day)
    _operator_score_checks(day)
    _operator_cutoff_checks(day)
    _operator_history_checks(day)
    _goal_checks(day)
    _prices_checks(day)
    _lsl_floor_checks(day)
    _commit_mix_checks(day)
    _da_sold_checks(day)
    _rent_rank_checks(day)
    _shadow_checks(day)
    _wear_checks(day)
    _as_checks(day)
    ui = read_json_gz(UNIT_INDEX_PATH, default=None)
    if ui is not None:
        rows = ui.get("rows", [])
        names = [r[0] for r in rows]
        dup = len(names) - len(set(names))
        day.add("unit_index_names", "error" if dup or not rows else "ok", f"{dup} duplicate name(s)" if dup else f"{len(rows)} units" if rows else "empty")
        bad = [r[0] for r in rows if r[1] not in UNIT_INDEX_TECHS or (r[3] is not None and not r[3] >= 0)]
        day.add("unit_index_rows", "error" if bad else "ok", f"{len(bad)} row(s) with an unknown tech or bad MW, e.g. {bad[:3]}" if bad else "techs known, MW non-negative")
        c = ui.get("columns", [])
        if "old_name" in c:          # batteries renamed for RTC+B: one ESR per old name, and the old name not a unit of its own
            io = c.index("old_name")
            olds = [r[io] for r in rows if r[io]]
            twice = len(olds) - len(set(olds))
            left = sorted(set(olds) & set(names))
            day.add("unit_index_battery_names", "error" if twice or left else "ok",
                    f"{twice} old name(s) on two batteries, {len(left)} still a unit of their own, e.g. {left[:3]}" if twice or left
                    else f"{len(olds)} batteries carry their pre-RTC+B name")
        if "dam_days" in c:          # commitment shares: thermal only, each 0 to 1, over at most the window's days
            ix = {k: c.index(k) for k in ("tech", "type", "qs", "self", "dam", "dam_days", *(k for k in ("out", "offer") if k in c))}
            win = (ui.get("commit_window") or [None, None, 0])[2]
            sh = lambda r: [r[ix[k]] for k in ("qs", "self", "dam", "out", "offer") if k in ix]
            bad = [r[0] for r in rows if (r[ix["tech"]] not in UNIT_INDEX_THERMAL and any(v is not None for v in sh(r) + [r[ix["dam_days"]]]))
                   or any(v is not None and not 0 <= v <= 1 for v in sh(r))
                   or (r[ix["dam_days"]] is not None and not 0 < r[ix["dam_days"]] <= win)
                   or (r[ix["type"]] is not None and not isinstance(r[ix["type"]], str))]
            n = sum(1 for r in rows if r[ix["qs"]] is not None)
            day.add("unit_index_commit", "error" if bad or not n else "ok",
                    f"{len(bad)} row(s) with a bad share, day count or type, e.g. {bad[:3]}" if bad else
                    f"{n} thermal units with shares over {win} DAM days" if n else "no thermal unit has commitment shares")
    return day


def _battery_bench_checks(day):
    """Batteries against a perfect battery (battery_bench.py): one value per day per field, the
    perfect battery never below zero unless it ended the day net charging, cycles and average prices in a sane range, spreads in order."""
    from .battery_bench import FIELDS as BB_FIELDS, PATH as BB_PATH, TB_FIELDS, UNITS_PATH as BB_UNITS_PATH
    bb = read_json_gz(BB_PATH, default=None)
    if bb is None:
        return
    n, f = len(bb.get("dates", [])), bb.get("fleet", {})
    bad_len = [k for k in BB_FIELDS + TB_FIELDS if len(f.get(k, [])) != n]
    day.add("bench_rows", "error" if bad_len else "ok", f"field(s) {bad_len} not one value per day" if bad_len else f"{n} days")
    if bad_len:
        return
    bad = []
    for i, d in enumerate(bb["dates"]):
        r = {k: f[k][i] for k in BB_FIELDS}
        if r["n"] is None:
            continue
        cyc = r["dis_mwh"] / r["mwh"] if r["mwh"] else None
        prices = [r[a] / r[b] for a, b in (("dis_usd", "dis_mwh"), ("chg_usd", "chg_mwh"), ("p_dis_usd", "p_dis_mwh"), ("p_chg_usd", "p_chg_mwh")) if r[b]]
        # The perfect battery must end the day at least as full as the real one, so on a day the
        # fleet banks energy for later (Oct 2 2026: 6 GWh to 18 GWh, flat prices) it has to buy
        # that energy too and can come out below zero.  Negative is an error only when it did not
        # end the day net charging.
        neg = r["perfect"] < 0 and r["p_chg_mwh"] <= r["p_dis_mwh"]
        if neg or r["p_dis_mwh"] > r["mwh"] * 1.01 or (cyc is not None and not 0 <= cyc <= 3) \
                or any(not -1000 <= p <= 10000 for p in prices):
            bad.append(d)
    bu = read_json_gz(BB_UNITS_PATH, default=None)
    if bu is not None:
        rows = [u for u, r in bu.get("units", {}).items() if set(r) != set(bu.get("fields", [])) or any(len(v) != n for v in r.values())]
        day.add("bench_units", "error" if rows or bu.get("dates") != bb["dates"] else "ok",
                f"{len(rows)} battery row(s) not one value per day per field, e.g. {rows[:3]}" if rows
                else "dates differ from bench.json.gz" if bu.get("dates") != bb["dates"] else f"{len(bu.get('units', {}))} batteries")
    day.add("bench_values", "error" if bad else "ok",
            f"{len(bad)} day(s) with a negative perfect battery (not net charging), over one cycle, cycles outside 0 to 3 or prices outside "
            f"-$1,000 to $10,000, e.g. {bad[:3]}" if bad else "perfect battery >= 0 (or net charging) and within one cycle; cycles and prices in range")
    # top-bottom spreads: 1-hour >= 2-hour >= 4-hour >= 0 in each market (each battery's are, so
    # their weighted averages are too, up to rounding)
    tb_bad = [d for i, d in enumerate(bb["dates"]) for m in ("rt", "da")
              if None not in (v := [f[f"tb_{m}{h}"][i] for h in (1, 2, 4)]) and not v[0] + 0.02 >= v[1] >= v[2] - 0.02 >= -0.02]
    day.add("bench_spreads", "error" if tb_bad else "ok",
            f"{len(tb_bad)} day(s) where the 1-, 2- and 4-hour spreads don't fall in order or go below zero, e.g. {tb_bad[:3]}" if tb_bad
            else "1-hour >= 2-hour >= 4-hour >= 0 every day")
    # the spread on offer ($, duration-matched, one cycle, no losses): never below zero, and the
    # fleet's monthly capture of it (By month panel) between -20% and 120%
    if "tb_usd_rt" in f:
        from collections import defaultdict
        mo = defaultdict(lambda: [0.0, 0.0, 0.0])
        usd_bad = []
        for i, d in enumerate(bb["dates"]):
            a, rt, da = f["actual"][i], f["tb_usd_rt"][i], f["tb_usd_da"][i]
            if a is None or rt is None:
                continue
            if rt < 0 or (da is not None and da < 0):
                usd_bad.append(d)
            m = mo[d[:7]]
            m[0] += a
            m[1] += rt
            m[2] += da or 0
        cap_bad = [k for k, (a, rt, da) in mo.items() if any(t > 0 and not -0.2 <= a / t <= 1.2 for t in (rt, da))]
        day.add("bench_capture", "error" if usd_bad or cap_bad else "ok",
                f"{len(usd_bad)} day(s) with a negative spread on offer, {len(cap_bad)} month(s) with capture outside -20% to 120%, "
                f"e.g. {(usd_bad + cap_bad)[:3]}" if usd_bad or cap_bad else f"spread on offer >= 0; monthly capture in range over {len(mo)} months")


def _thermal_years_checks(day):
    """Thermal across the years (thermal_years.py): one value per day per field, energy, starts and
    start cost never below zero, realised $/MWh in range on a day with real output, every
    technology present on every day."""
    from .thermal_years import FIELDS as TY_FIELDS, PATH as TY_PATH, TECHS as TY_TECHS
    ty = read_json_gz(TY_PATH, default=None)
    if ty is None:
        return
    dates = ty.get("dates", [])
    n = len(dates)
    bad_len = [t for t in TY_TECHS if any(len(((ty.get("techs") or {}).get(t) or {}).get(k, [])) != n for k in TY_FIELDS)]
    bad_len += [k for k in ("src", "hub_rt") if len(ty.get(k) or []) != n]
    bad, missing = [], []
    if not bad_len:
        for t in TY_TECHS:
            f = ty["techs"][t]
            for i, d in enumerate(dates):
                g = f["gen"][i]
                if g is None:
                    missing.append(f"{t} {d}")
                    continue
                if g < 0 or (f["starts"][i] or 0) < 0 or (f["start"][i] or 0) < 0 \
                        or (g >= 1000 and not -1000 <= (f["rev"][i] or 0) / g <= 10000):
                    bad.append(f"{t} {d}")
    day.add("thermal_years_rows", "error" if bad_len else "ok",
            f"{bad_len[:3]} not one value per day" if bad_len else f"{n} days, {dates[0] if dates else '-'} to {dates[-1] if dates else '-'}")
    day.add("thermal_years_values", "error" if bad else "ok",
            f"{len(bad)} technology-day(s) with negative energy, starts or start cost, or a realised price out of range, "
            f"e.g. {bad[:3]}" if bad else "energy, starts and realised prices in range")
    day.add("thermal_years_days", "warning" if missing else "ok",
            f"{len(missing)} technology-day(s) with no units, e.g. {missing[:3]}" if missing else "every technology on every day")


def _renew_earned_checks(day):
    """What wind and solar earned (renew_earned.py): one value per day per field, energy and
    curtailment never below zero, realised $/MWh in range on a day with real output."""
    from .renew_earned import FIELDS as RE_FIELDS, PATH as RE_PATH, TECHS as RE_TECHS
    f = read_json_gz(RE_PATH, default=None)
    if f is None:
        return
    dates = f.get("dates", [])
    n = len(dates)
    bad_len = [t for t in RE_TECHS if any(len(((f.get("techs") or {}).get(t) or {}).get(k, [])) != n for k in RE_FIELDS)]
    bad_len += [k for k in ("src", "hub_rt", "sys_gen", "sys_rev") if len(f.get(k) or []) != n]
    bad = []
    if not bad_len:
        for t in RE_TECHS:
            x = f["techs"][t]
            for i, d in enumerate(dates):
                g = x["gen"][i]
                if g is None:
                    continue
                if g < 0 or (x["curt"][i] or 0) < 0 or (g >= 1000 and not -1000 <= (x["rev"][i] or 0) / g <= 10000):
                    bad.append(f"{t} {d}")
    day.add("renew_earned_rows", "error" if bad_len else "ok",
            f"{bad_len[:3]} not one value per day" if bad_len else f"{n} days, {dates[0] if dates else '-'} to {dates[-1] if dates else '-'}")
    day.add("renew_earned_values", "error" if bad else "ok",
            f"{len(bad)} technology-day(s) with negative energy or curtailment, or a realised price out of range, e.g. {bad[:3]}"
            if bad else "energy, curtailment and realised prices in range")


def _renew_years_checks(day):
    """Wind and solar across the years (renew_years.py): one value per period per field, fleet
    size and energy never below zero, energy no more than the fleet could make, capture prices and
    the $0-or-below share in range."""
    import calendar
    from .renew_years import FIELDS as RY_FIELDS, PATH as RY_PATH, TECHS as RY_TECHS
    ry = read_json_gz(RY_PATH, default=None)
    if ry is None:
        return
    bad_len, bad = [], []
    for kind, periods in (("monthly", ry.get("months", [])), ("daily", ry.get("dates", []))):
        for t in RY_TECHS:
            f = (ry.get(kind) or {}).get(t) or {}
            short = [f"{kind} {t} {k}" for k in RY_FIELDS if len(f.get(k, [])) != len(periods)]
            bad_len += short
            if short:
                continue
            for i, p in enumerate(periods):
                r = {k: f[k][i] for k in RY_FIELDS}
                if r["gen"] is None:
                    continue
                hours = 24 * (calendar.monthrange(*map(int, p.split("-")[:2]))[1] if kind == "monthly" else 1)
                if (r["gw"] is not None and (r["gw"] < 0 or r["gen"] > r["gw"] * hours * 1.02)) or r["gen"] < 0 or r["curt"] < 0 \
                        or (r["neg"] is not None and not 0 <= r["neg"] <= 1) \
                        or any(r[c] is not None and not -1000 <= r[c] <= 10000 for c in ("capture", "rt_capture", "avg", "rt_avg", "hub_da", "hub_rt", "hub_da_gen", "hub_rt_gen")):
                    bad.append(f"{t} {p}")
    day.add("renew_years_rows", "error" if bad_len else "ok",
            f"{bad_len[:3]} not one value per period" if bad_len else f"{len(ry.get('months', []))} months, {len(ry.get('dates', []))} days")
    day.add("renew_years_values", "error" if bad else "ok",
            f"{len(bad)} period(s) with negative size or energy, more energy than the fleet could make, or shares or prices "
            f"out of range, e.g. {bad[:3]}" if bad else "sizes, energy, shares and prices in range")


def _dam_offer_checks(day):
    """Day-ahead offer signatures and events (dam_offers.py): the markup is the offer less the
    fuel-cost line (at the unit's own heat rate at minimum, dam_offers.fuel_hr), filing matches having an offer, awards only on cheap days, fleet counts and
    shares in range, and every offer event sits on a day its units have a signature value."""
    from .dam_offers import FIELDS, KINDS as DAM_KINDS, PATH as DO_PATH, REF_HR, SIG_DIR, _gas_lookup, fuel_hr
    do = read_json_gz(DO_PATH, default=None)
    if do is None:
        return
    dates, cheap = do.get("dates") or [], do.get("cheap") or []
    pos = {d: k for k, d in enumerate(dates)}
    sig = {}
    for p in sorted(SIG_DIR.glob("sig-*.json.gz")):
        s = read_json_gz(p, default={}) or {}
        for n, u in (s.get("units") or {}).items():
            r = sig.setdefault(n, {"tech": u["tech"], "hub": u.get("hub")})
            for f in FIELDS["thermal"] + FIELDS["renew"]:
                if f in u:
                    r.setdefault(f, {}).update(zip(s["dates"], u[f]))
    gas = _gas_lookup(private.read("gas_hubs.json.gz", default={}) or {})
    bad_mk, bad_f, bad_aw = [], [], []
    for n, r in sig.items():
        if r["tech"] not in REF_HR:
            continue
        hr = fuel_hr(r["tech"], n)      # the builder's line (dam_offers.unit_day); the sig files don't store it
        for d, mg in r.get("mg", {}).items():
            f, mk, aw = r["f"].get(d), r["mk"].get(d), r["aw"].get(d)
            if (mg is None) != (f != 1):
                bad_f.append(f"{n} {d}")
            g = gas(r["hub"], d) if mg is not None else None
            if g and (mk is None or abs(mg - hr * g - mk) > 0.011):
                bad_mk.append(f"{n} {d}")
            if aw is not None and not (d in pos and cheap[pos[d]]):
                bad_aw.append(f"{n} {d}")
    day.add("dam_offers_markup", "error" if bad_mk else "ok",
            f"{len(bad_mk)} unit-day(s) whose markup is not the offer less the fuel-cost line, e.g. {bad_mk[:3]}" if bad_mk else f"{len(sig)} units")
    day.add("dam_offers_filed", "error" if bad_f or bad_aw else "ok",
            f"{len(bad_f)} unit-day(s) with filing not matching an offer, {len(bad_aw)} awarded off a cheap day, e.g. {(bad_f + bad_aw)[:3]}"
            if bad_f or bad_aw else "filing and awards consistent")
    fl, n = do.get("fleet") or {}, len(dates)
    bad = [k for k, v in fl.items() if len(v) != n]
    bad += [k for k in ("below_mw_share",) if any(x is not None and not 0 <= x <= 1 for x in fl.get(k, []))]
    bad += [f"trains {dates[i]}" for i, (a, f) in enumerate(zip(fl.get("trains_aw", []), fl.get("trains_filed", [])))
            if a is not None and not 0 <= a <= f]
    bad += [f"{k} row {r[0]}" for k, c in (("trains", "train_cols"), ("renew", "renew_cols")) for r in do.get(k) or [] if len(r) != len(do.get(c) or [])]
    bad += [f"renew share {r[0]}" for r in do.get("renew") or [] if r[6] is not None and not 0 <= r[6] <= 1.5]
    day.add("dam_offers_fleet", "error" if bad else "ok", f"bad fleet series or table rows: {bad[:5]}" if bad else f"{n} days")
    orphan = []
    for e in do.get("events", []):
        if e.get("kind") not in DAM_KINDS:
            orphan.append(f"{e.get('plant')} {e.get('kind')}"); continue
        if e["kind"] in ("filing_off", "filing_on", "renew_off", "renew_on"):
            continue
        f = "fl" if e["kind"] == "renew_floor" else "mg"
        if not any((sig.get(u, {}).get(f) or {}).get(e["date"]) is not None for u in e.get("units") or []):
            orphan.append(f"{e['plant']} {e['date']} {e['kind']}")
    day.add("dam_offers_events", "error" if orphan else "ok",
            f"{len(orphan)} event(s) on a day without a signature, e.g. {orphan[:3]}" if orphan else f"{len(do.get('events', []))} events")


def _have(index):
    have = {k: set(index["days"].get(k, [])) for k in ("2d", "60d", "2dgen", "dam", "prices")}
    have["storage"] = set(index["days"].get("storage", []))
    have["as"] = {p.name[:10] for p in (DATA_DIR / "as").glob("20*.json.gz")}      # pipeline/ancillary.py
    have["operator"] = set((read_json_gz(DATA_DIR / "operator" / "index.json.gz", default=None) or {}).get("days", []))
    return have


def _level(results):
    levels = {r[1] for r in results}
    return "error" if "error" in levels else "warning" if "warning" in levels else "ok"


def run(dates, index, fail=True):
    have = _have(index)
    report = json.loads(REPORT_PATH.read_text()) if REPORT_PATH.exists() else {"days": {}}
    # errors already recorded for a day (committed with "ignore checks") do not fail a later
    # run that re-checks the day because a new source arrived; only new errors do
    known = {(date, c[0]) for date, e in report["days"].items() for c in e.get("checks", []) if c[1] == "error"}
    checked = []
    for date in sorted(dates):
        day = check_day(date, have)
        if not day.results:
            continue
        # sources present, so a day is re-checked once its 60-day data arrives
        # only checks that did not pass are kept, to keep the file small
        report["days"][date] = {"sources": sorted(k for k in have if date in have[k]),
                                "level": _level(day.results), "n_checks": len(day.results),
                                "checks": [r for r in day.results if r[1] != "ok"]}
        checked.append(day)
    files = check_files(index)
    if files.results:
        report["days"]["events"] = {"sources": ["events"], "level": _level(files.results), "n_checks": len(files.results),
                                    "checks": [r for r in files.results if r[1] != "ok"]}
        checked.append(files)
    if checked:     # leave the file untouched when nothing new was checked (no empty data commits)
        report["updated"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        report["days"] = dict(sorted(report["days"].items()))
        REPORT_PATH.write_text(json.dumps(report, separators=(",", ":")))

    errors = [(d.date, r) for d in checked for r in d.results if r[1] == "error"]
    warnings_ = [(d.date, r) for d in checked for r in d.results if r[1] == "warning"]
    new_errors = [(date, r) for date, r in errors if (date, r[0]) not in known]
    for date, r in errors:
        tag = "" if (date, r[0]) not in known else " (already recorded, not blocking)"
        print(f"::error::validation {date} {r[0]}: {r[2]}{tag}" if _gha() else f"  ERROR {date} {r[0]}: {r[2]}{tag}")
    for date, r in warnings_:
        warn(f"validation {date} {r[0]}: {r[2]}")
    lines = ["### Accuracy checks", "",
             f"{len(checked)} day(s) checked: {len(errors)} error(s) ({len(new_errors)} new), {len(warnings_)} warning(s).", ""]
    if errors or warnings_:
        lines += ["| Day | Check | Level | Detail |", "|---|---|---|---|"]
        lines += [f"| {d} | {r[0]} | {r[1]} | {r[2]} |" for d, r in (errors + warnings_)[:80]]
    write_summary(lines)
    print("\n".join(lines))
    return 1 if (new_errors and fail) else 0


def _gha():
    import os
    return os.environ.get("GITHUB_ACTIONS") == "true"


def pending_days(index):
    """Days whose sources changed since they were last checked (or never checked)."""
    report = json.loads(REPORT_PATH.read_text()) if REPORT_PATH.exists() else {"days": {}}
    have = _have(index)
    out = []
    for date in set().union(*have.values()):
        now = sorted(k for k in have if date in have[k])
        if report["days"].get(date, {}).get("sources") != now:
            out.append(date)
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("dates", nargs="*", help="operating days to check (default: new or changed days)")
    ap.add_argument("--all", action="store_true", help="check every day")
    ap.add_argument("--no-fail", action="store_true", help="exit 0 even if a check fails")
    args = ap.parse_args(argv)
    index = json.loads((DATA_DIR / "index.json").read_text())
    if args.all:
        dates = set().union(*(set(v) for v in index["days"].values()))
    else:
        dates = args.dates or pending_days(index)
    return run(dates, index, fail=not args.no_fail)


if __name__ == "__main__":
    sys.exit(main())
