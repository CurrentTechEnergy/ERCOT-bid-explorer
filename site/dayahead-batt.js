/* Day-ahead offers, "Battery day-ahead offers": the wind and solar table's counterpart for batteries.
   Per battery over the chosen period: days it filed a day-ahead energy curve, its day-ahead discharge
   offer in its peak hours and charging bid in its cheapest hours against the same from its real-time
   curves, and the share of what it discharged and charged that its own DAM award covered.  Reads
   data/storage/units.json.gz (pipeline/storage.py, format 3).  The page only reads and draws. */
(function () {
"use strict";
const { tryJSON, setCSV, esc } = window.CX;
const $ = (id) => document.getElementById(id);
const fmt0 = d3.format(",.0f"), fmtPct = d3.format(".0%");
const fmt$ = (v) => (v == null || isNaN(v) ? "–" : (v < 0 ? "−" : "") + "$" + d3.format(",.2f")(Math.abs(v)));
const unitURL = window.CX.unitPageURL;
const MIN_MW = 5, MIN_DAYS = 5, PEAK = 4;
const S = { win: "90", SU: null, sort: [1, -1] };
const med = (a) => { const v = a.filter((x) => x != null); return v.length ? d3.median(v) : null; };

function rowsFor() {
  const SU = S.SU, n = SU.dates.length, from = S.win === "all" ? 0 : Math.max(0, n - +S.win);
  const rows = [];
  for (const [name, r] of Object.entries(SU.units)) {
    const idx = d3.range(from, n).filter((i) => r.da_h[i] != null || r.out_dis[i] != null);
    const mw = d3.max(idx, (i) => r.hsl[i]);
    if (idx.length < MIN_DAYS || !(mw >= MIN_MW)) continue;
    const filed = idx.filter((i) => r.da_h[i] > 0);
    const sum = (k) => d3.sum(idx, (i) => r[k][i] || 0), ratio = (c, o) => (sum(o) > 1 ? sum(c) / sum(o) : null);
    const gap = (a, b) => med(filed.map((i) => (r[a][i] != null && r[b][i] != null ? r[a][i] - r[b][i] : null)));
    rows.push([name, mw, filed.length / idx.length,
      med(filed.map((i) => r.da_dis_pk[i])), med(idx.map((i) => r.rt_dis_pk[i])), gap("da_dis_pk", "rt_dis_pk"),
      med(filed.map((i) => r.da_chg_lo[i])), med(idx.map((i) => r.rt_chg_lo[i])), gap("da_chg_lo", "rt_chg_lo"),
      ratio("da_dis_cov", "out_dis"), ratio("da_chg_cov", "out_chg"),
      idx.filter((i) => r.da_h[i] === 0 && (r.dam_as[i] || 0) > 0).length / idx.length, idx.length,
      sum("out_dis"), sum("da_dis_cov"), sum("out_chg"), sum("da_chg_cov")]);
  }
  return rows;
}

const bar = (v) => `<span class="bar-cell" style="width:${Math.round((v || 0) * 56)}px;margin:0 6px 0 0"></span>${v == null ? "–" : fmtPct(v)}`;
const COLS = [
  { h: "Battery", t: true, csv: "unit", f: (v) => `<a class="u" href="${unitURL(v)}">${esc(v)}</a>` },
  { h: "MW", csv: "mw", f: fmt0 },
  { h: "Days filed", csv: "share_days_filed", tip: "Share of its days in the period with a day-ahead energy curve", f: bar },
  { h: "DA discharge", csv: "median_da_discharge_peak", tip: `Median lowest price at which it offers any discharge day-ahead, in the day's ${PEAK} highest-priced DAM hours at its node, days it filed, $/MWh`, f: fmt$ },
  { h: "RT discharge", csv: "median_rt_discharge_peak", tip: "The same from its real-time curves (median over each hour's SCED runs), $/MWh", f: fmt$ },
  { h: "DA − RT", csv: "median_discharge_gap", tip: "Median of the day's day-ahead less real-time discharge price", f: fmt$ },
  { h: "DA charging", csv: "median_da_charge_cheap", tip: `Median highest price at which it still bids to charge day-ahead, in the day's ${PEAK} cheapest DAM hours at its node, $/MWh; about −$250 is no real bid`, f: fmt$ },
  { h: "RT charging", csv: "median_rt_charge_cheap", tip: "The same from its real-time curves, $/MWh", f: fmt$ },
  { h: "DA − RT", csv: "median_charge_gap", tip: "Median of the day's day-ahead less real-time charging bid", f: fmt$ },
  { h: "Discharge sold DA", csv: "share_discharge_sold_da", tip: "Share of what it discharged that its own DAM award covered, hour by hour", f: bar },
  { h: "Charging bought DA", csv: "share_charge_bought_da", tip: "Share of what it charged that its own DAM charging award covered, hour by hour", f: bar },
  { h: "AS only", csv: "share_days_as_only", tip: "Share of days with a day-ahead ancillary service award but no energy curve", f: (v) => (v ? fmtPct(v) : "–") },
];

function table() {
  const el = $("bda-table"), rows = rowsFor(), [k, dir] = S.sort;
  const sorted = rows.slice().sort((a, b) => { const va = a[k], vb = b[k]; if (va == null) return 1; if (vb == null) return -1; return (va > vb ? 1 : va < vb ? -1 : 0) * dir; });
  el.innerHTML = `<table class="data"><thead><tr>${COLS.map((c, j) => `<th class="sortable${c.t ? " t" : ""}${c.tip ? " has-tip" : ""}" data-j="${j}" scope="col"${c.tip ? ` title="${esc(c.tip)}"` : ""}>${c.h}${j === k ? (dir < 0 ? " ↓" : " ↑") : ""}</th>`).join("")}</tr></thead>` +
    `<tbody>${sorted.map((r) => `<tr>${COLS.map((c, j) => `<td${c.t ? ' class="t"' : ""}>${c.f(r[j], r)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  el.querySelectorAll("th").forEach((th) => th.addEventListener("click", () => { const j = +th.dataset.j; S.sort = [j, j === k ? -dir : COLS[j].t ? 1 : -1]; table(); }));
  setCSV(el, COLS.map((c) => c.csv).concat(["days"]), sorted.map((r) => r.slice(0, COLS.length + 1)), "Battery day-ahead offers");
  // answer line: fleet totals over the period
  const tot = (j) => d3.sum(rows, (r) => r[j]), mwAll = d3.sum(rows, (r) => r[1]);
  const mwFiled = d3.sum(rows, (r) => r[1] * r[2]);
  const floorBid = rows.filter((r) => r[6] != null && r[6] <= -200).length, withChg = rows.filter((r) => r[6] != null).length;
  const n = S.SU.dates.length, from = S.win === "all" ? 0 : Math.max(0, n - +S.win);
  $("bda-status").textContent = `${S.SU.dates[from]} to ${S.SU.dates[n - 1]} · ${rows.length} batteries`;
  $("bda-answer").innerHTML = rows.length
    ? `<b>Batteries filed a day-ahead energy curve on ${fmtPct(mwAll ? mwFiled / mwAll : 0)} of their MW-days, and their own DAM awards covered ${fmtPct(tot(13) ? tot(14) / tot(13) : 0)} of what they discharged and ${fmtPct(tot(15) ? tot(16) / tot(15) : 0)} of what they charged.</b> ` +
      `Of the ${withChg} that filed, ${floorBid} bid to charge day-ahead only at the price floor (about −$250) in their cheapest hours, so they buy their charging in real time.`
    : "No batteries in this period.";
}

function setSeg(v) { $("bda-win").querySelectorAll("button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.v === v))); }

(async function () {
  const SU = await tryJSON("data/storage/units.json.gz");
  if (!SU || !(SU.fields || []).includes("da_h")) { $("bda-status").textContent = "Data not available yet."; return; }
  S.SU = SU;
  window.CX.setNote($("bda-note"), "How each battery uses the day-ahead market, beside the wind and solar table above. A battery files one curve per hour that runs from charging to discharging. Discharge is read in its peak hours and charging in its cheapest, day-ahead against real time; a day-ahead price far above real time is a battery that keeps its energy for the real-time market. Click a name for its Unit page.",
    `Each day, from each battery's own curves: the lowest price at which it offers any discharge, median over the day's ${PEAK} highest-priced day-ahead hours at its node, and the highest price at which it still bids to charge, median over the ${PEAK} cheapest. Day-ahead from its DAM energy bid/offer curve (DAM ESR Data file), real time from its SCED curves (median over each hour's runs). The table shows each battery's median over the days it filed. ` +
    "Discharge sold and charging bought day-ahead are what its own DAM energy award covered of its telemetered output, hour by hour, over the period. Batteries of 5 MW or more present on at least 5 days.");
  setSeg(S.win);
  $("bda-win").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; S.win = b.dataset.v; setSeg(S.win); table(); });
  table();
})();
})();
