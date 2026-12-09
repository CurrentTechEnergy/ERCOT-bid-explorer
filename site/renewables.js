/* Renewables: one day's curtailment by hour, wind and solar offer prices and curtailment (one
   panel: daily by cause, by price at lambda or at the node, value, units). Lifted from trends.js
   (drawRenewBands, drawCurtailment, drawNodeCurtail) and the retired Day view (drawCurtail). Reads
   data/curve_trends.json.gz, data/curtail_nodes.json.gz, data/renewables/unit_revenue.json.gz
   (each unit's revenue and MWh, pipeline/econ.py: the units table's realised $/MWh) and
   data/renew/sig-YYYY.json.gz (each unit's offer on its curtailed days). The hedge signals on
   the same page are renewables-hedge.js. This file owns the status line and the shared chart
   controls (CX.init). */
(() => {
"use strict";

const TECHS = [
  { id: "wind", keys: ["wind"], label: "Wind", color: "--c3" },
  { id: "solar", keys: ["solar"], label: "Solar", color: "--c4" },
];
const techLabel = (t) => TECHS.find((x) => x.id === t)?.label || t;
// wind and solar offer price bands (pipeline/curve_trends.py), ordered from cheapest
const BANDS = [
  { id: "deep", label: "−$250 to −$50", color: "--bid1" },     // the site's offer-price ramp (style.css --bid*), as Real-time offers
  { id: "ptc_mid", label: "−$50 to −$35", color: "--bid2" },
  { id: "ptc_low", label: "−$35 to −$20 (shallow tax-credit bids)", color: "--bid3" },
  { id: "neg", label: "−$20 to −$1", color: "--bid4" },
  { id: "zero", label: "About $0 (−$1 to $0)", color: "--c-other" },
  { id: "pos", label: "Above $0", color: "--bid-pos" },
];
const S = { C: null, N: null, SIG: [], cday: null, span: null, last60: null, ncAll: false, ncSort: "curt", ncDir: -1, pbasis: "lambda", unBy: "zone", unTech: "all", unLam: "all" };
const { tryJSON, showTip, hideTip, setCSV, tickFormat, fmtKind, axisFmt, css, esc } = window.CX;
const $ = (id) => document.getElementById(id);
const fmtMW = d3.format(",.0f");
const fmtPct = d3.format(".0%");
const fmtPrice = (v) => (v == null || isNaN(v) ? "–" : d3.format("$,.2f")(v));
const fmtPrice0 = (v) => d3.format("$,.0f")(v);
const fmtM = (v) => (Math.abs(v) >= 1e6 ? d3.format("$,.2f")(v / 1e6) + "M" : d3.format("$,.0f")(v / 1e3) + "k");
const parseDate = (d) => new Date(d + "T12:00:00");
const fmtDate = d3.timeFormat("%a %b %-d, %Y");

function setSeg(id, value) { $(id).querySelectorAll("button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.v === value))); }
function bindSeg(id, key, after) {
  $(id).addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    S[key] = b.dataset.v; setSeg(id, S[key]); after(); saveView();
  });
}
function bindSelect(id, key, options, after) {
  $(id).innerHTML = options.map((s) => `<option value="${s.id}">${s.label}</option>`).join("");
  if (!options.some((s) => s.id === S[key])) S[key] = options[0].id;
  $(id).value = S[key];
  $(id).onchange = (e) => { S[key] = e.target.value; after(); saveView(); };
}
function emptyMsg(el, msg) { el.innerHTML = `<p class="empty">${msg}</p>`; }
function staticLegend(el, list) { el.innerHTML = list.map((s) => `<span><span class="sw" style="background:var(${s.color})"></span>${s.label}</span>`).join(""); }


const HOUR_MS = 36e5;
const hourTime = (d, h) => new Date(parseDate(d).getTime() + (h - 11.5) * HOUR_MS);   // middle of hour ending h + 1
const heLabel = (h) => `HE ${String(h + 1).padStart(2, "0")}`;

// ---- shared date range --------------------------------------------------------------
// S.span: first and last day of any daily series on the page (set in init). Every daily chart
// uses the same x scale, padded half a day each side so the end days (and bars) sit fully inside.
function dateX(w, m) {
  const a = parseDate(S.span[0]), b = parseDate(S.span[1]);
  return d3.scaleTime().domain([d3.timeHour.offset(a, -12), d3.timeHour.offset(b, 12)]).range([m.l, w - m.r]);
}
// bottom date axis, plus a light band over the days after the last 60-day report
function dateAxis(svg, x, w, H, m) {
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(w < 560 ? 4 : 8).tickSizeOuter(0));
  if (!S.last60 || S.last60 >= S.span[1]) return;
  const x0 = x(d3.timeHour.offset(parseDate(S.last60), 12)), x1 = w - m.r;
  svg.insert("rect", ":first-child").attr("class", "no60").attr("x", x0).attr("y", m.t).attr("width", x1 - x0).attr("height", H - m.t - m.b)
    .attr("fill", css("--grid")).attr("fill-opacity", 0.35);
  if (x1 - x0 > 70) svg.append("text").attr("class", "axis-title").attr("x", x1 - 4).attr("y", m.t + 10).attr("text-anchor", "end").text("No 60-day data yet");
}

// ---- time-series chart with hover crosshair ---------------------------------------
// series: [{ label, color, values, dash?, width?, opacity? }]
// opts: { title, yFmt, tipFmt, H, markers, dots, dates (defaults to the 60-day dates), stack (100% areas), yScale,
//         hourly (values are one per hour of each date: dates.length * 24) }
// Every chart shares the page's date range (dateX); days outside it are dropped.
function timeChart(el, series, opts) {
  let dstr = opts.dates || S.T.dates;
  const per = opts.hourly ? 24 : 1;
  const keep = dstr.map((d) => d >= S.span[0] && d <= S.span[1]);
  if (keep.includes(false)) {
    dstr = dstr.filter((_, i) => keep[i]);
    series = series.map((s) => ({ ...s, values: s.values.filter((_, i) => keep[Math.floor(i / per)]) }));
  }
  const dates = opts.hourly ? dstr.flatMap((d) => d3.range(24).map((h) => hourTime(d, h))) : dstr.map(parseDate);
  const w = Math.max(280, el.clientWidth || 600);
  const H = opts.H || 260, m = { t: 16, r: 16, b: 26, l: 64 };
  const x = dateX(w, m);
  const all = series.flatMap((s) => s.values).filter((v) => v != null);
  if (!all.length) return emptyMsg(el, opts.empty || "No data.");
  let y;
  if (opts.stack) y = d3.scaleLinear().domain([0, opts.stackMax || 1]).range([H - m.b, m.t]);
  else if (opts.yScale === "symlog") y = d3.scaleSymlog().constant(10).domain([Math.min(0, d3.min(all)), d3.max(all)]).range([H - m.b, m.t]);
  else y = d3.scaleLinear().domain([Math.min(0, d3.min(all)), Math.max(opts.yMin || 1, d3.max(all))]).nice().range([H - m.b, m.t]);
  const yTicks = opts.yTicks ? opts.yTicks.filter((v) => v >= y.domain()[0] && v <= y.domain()[1]) : y.ticks(5);
  const svg = d3.create("svg").attr("viewBox", `0 0 ${w} ${H}`);
  const yAxis = () => d3.axisLeft(y).tickValues(yTicks);
  svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`).call(yAxis().tickSize(-(w - m.l - m.r)).tickFormat(""));
  dateAxis(svg, x, w, H, m);
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(yAxis().tickFormat(tickFormat(yTicks, fmtKind(opts.yFmt))).tickSizeOuter(0));
  if (y.domain()[0] < 0) svg.append("line").attr("class", "zero").attr("x1", m.l).attr("x2", w - m.r).attr("y1", y(0)).attr("y2", y(0));
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", 10).text(opts.title);
  // markers: dates, or { d, color } to color each line
  (opts.markers || []).forEach((mk) => {
    const xm = x(parseDate(mk.d || mk));
    svg.append("line").attr("class", "crosshair").attr("x1", xm).attr("x2", xm).attr("y1", m.t).attr("y2", H - m.b).style("stroke", css(mk.color || "--accent"));
  });
  if (opts.stack) {
    // stacked areas in series order; a day missing from every series is a gap
    const ok = dates.map((_, i) => series.some((s) => s.values[i] != null));
    let base = dates.map(() => 0);
    series.forEach((s) => {
      const lo = base, hi = lo.map((b, i) => b + (s.values[i] || 0));
      svg.append("path").attr("fill", css(s.color))
        .attr("d", d3.area().defined((_, i) => ok[i]).x((_, i) => x(dates[i])).y0((_, i) => y(lo[i])).y1((_, i) => y(hi[i]))(dates));
      base = hi;
    });
  } else {
    const line = d3.line().defined((v) => v != null).x((v, i) => x(dates[i])).y((v) => y(v));
    series.forEach((s) => svg.append("path").attr("fill", "none").attr("stroke", css(s.color)).attr("stroke-width", s.width || (opts.hourly ? 1 : 2))
      .attr("stroke-opacity", s.opacity ?? null).attr("stroke-dasharray", s.dash || null).attr("d", line(s.values)));
    // single points between gaps draw no line segment, so mark every point when asked (hourly
    // charts mark the lone hours)
    if (opts.dots || opts.hourly) series.forEach((s) => {
      const lone = s.values.map((v, i) => [v, i]).filter(([v, i]) => v != null && (opts.dots || (s.values[i - 1] == null && s.values[i + 1] == null)));
      svg.append("g").selectAll("circle").data(lone).join("circle").attr("cx", ([, i]) => x(dates[i])).attr("cy", ([v]) => y(v))
        .attr("r", opts.hourly ? 1.2 : 2).attr("fill", css(s.color));
    });
  }
  const cross = svg.append("line").attr("class", "crosshair").attr("y1", m.t).attr("y2", H - m.b).style("display", "none");
  const tf = opts.tipFmt || opts.yFmt || fmtMW;
  const when = (i) => opts.hourly ? `${fmtDate(parseDate(dstr[Math.floor(i / 24)]))} · ${heLabel(i % 24)}` : fmtDate(dates[i]);
  svg.append("rect").attr("x", m.l).attr("y", m.t).attr("width", w - m.l - m.r).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("pointermove", (ev) => {
      const t = x.invert(d3.pointer(ev)[0]);
      const i = d3.minIndex(dates, (d) => Math.abs(d - t));
      cross.style("display", null).attr("x1", x(dates[i])).attr("x2", x(dates[i]));
      const rows = series.filter((s) => s.values[i] != null);
      if (!opts.stack) rows.sort((a, b) => b.values[i] - a.values[i]);
      showTip(ev, `<h4>${when(i)}${opts.tipNote ? opts.tipNote(i) : ""}</h4><table>` + (opts.stack ? [...rows].reverse() : rows).map((s) =>
        `<tr><td><span class="sw" style="background:var(${s.color})"></span></td><td>${s.label}</td><td class="n">${tf(s.values[i])}</td></tr>`).join("") + "</table>");
    })
    .on("pointerleave", () => { cross.style("display", "none"); hideTip(); });
  el.replaceChildren(svg.node());
  if (opts.hourly) setCSV(el, ["date", "hour_ending", ...series.map((s) => s.label)], dates.map((_, i) => [dstr[Math.floor(i / 24)], i % 24 + 1, ...series.map((s) => s.values[i])]), opts.title);
  else setCSV(el, ["date", ...series.map((s) => s.label)], dstr.map((d, i) => [d, ...series.map((s) => s.values[i])]), opts.title);
}

// ---- panels ----------------------------------------------------------------------
function drawRenewBands() {
  const rs = S.C && S.C.rs;
  ["wind", "solar"].forEach((t) => {
    const el = $(`rs-${t}`);
    if (!rs) return emptyMsg(el, "No curve trends yet. They are built by the data update workflow.");
    timeChart(el, BANDS.map((b) => ({ ...b, values: rs[t][b.id] })), {
      dates: rs.dates, stack: true, H: 220, yFmt: fmtPct, tipFmt: d3.format(".1%"),
      title: `${t === "wind" ? "Wind" : "Solar"}: share of offered MW in each price band`,
      tipNote: (i) => ` · ${rs.src[i] === "2d" ? "2-day" : "60-day"} curves`,
    });
  });
}

const CURT = [
  { id: "wind", label: "Wind", color: "--c3" },
  { id: "solar", label: "Solar", color: "--c4" },
];

// ---- curtailment priced at the node ------------------------------------------------
const NC_SERIES = [
  { id: "wind_cong", tech: "wind", key: "cong", label: "Wind, congestion", color: "--c3" },
  { id: "wind_over", tech: "wind", key: "over", label: "Wind, oversupply", color: "--c3", dash: "5 3" },
  { id: "wind_dir", tech: "wind", key: "directed", label: "Wind, operator-directed", color: "--c3", dash: "1 3", width: 1.5 },
  { id: "solar_cong", tech: "solar", key: "cong", label: "Solar, congestion", color: "--c4" },
  { id: "solar_over", tech: "solar", key: "over", label: "Solar, oversupply", color: "--c4", dash: "5 3" },
  { id: "solar_dir", tech: "solar", key: "directed", label: "Solar, operator-directed", color: "--c4", dash: "1 3", width: 1.5 },
];
function drawNodeCurtail() {
  const N = S.N, el = $("nc-daily"), vel = $("nc-value"), bel = $("nc-bins"), uel = $("nc-units");
  $("nc-legend").innerHTML = NC_SERIES.map((s) => `<span><span class="sw" style="background:var(${s.color});${s.dash ? "opacity:.5" : ""}"></span>${s.label}</span>`).join("") +
    `<span><span class="sw" style="background:var(--muted);opacity:.5"></span>Total, 2-day estimate (days with no 60-day data yet)</span>`;
  staticLegend($("nc-bins-legend"), CURT);
  if (!N || !N.dates.length) { emptyMsg(el, "No node-priced curtailment yet. It is built by the data update workflow once node prices are loaded."); vel.innerHTML = bel.innerHTML = uel.innerHTML = ""; return; }
  const nNodes = N.has_nodes.filter(Boolean).length, nOv = (N.has_overrides || []).filter(Boolean).length;
  $("nc-note").textContent = `${N.dates.length} days`;
  const gwh = (v) => (v == null ? null : v / 1000);
  // daily split on the full curtailment axis: 60-day days carry the node split, later days with only
  // the 2-day reports carry a dashed total
  const c = S.C && S.C.curt, dates = c && c.dates.length ? c.dates : N.dates, ni = new Map(N.dates.map((d, i) => [d, i]));
  const onAxis = (arr) => dates.map((d) => { const i = ni.get(d); return i == null ? null : gwh(arr[i]); });
  const est = c ? CURT.map((t) => ({ label: `${t.label}, total (2-day estimate)`, color: t.color, dash: "2 2", width: 1.5,
    values: c.dates.map((d, i) => (ni.has(d) && N.daily[t.id].curt[ni.get(d)] != null ? null : gwh(c[t.id].c2d[i]))) })).filter((s) => s.values.some((v) => v != null)) : [];
  timeChart(el, [...NC_SERIES.filter((s) => N.daily[s.tech][s.key]).map((s) => ({ label: s.label, color: s.color, dash: s.dash, width: s.width, values: onAxis(N.daily[s.tech][s.key]) })), ...est],
    { dates, H: 240, title: "Curtailed energy by cause, GWh per day", yFmt: d3.format(",.1f"), tipFmt: d3.format(",.1f"), dots: true,
      tipNote: (i) => { const j = ni.get(dates[i]); if (j == null) return " · 2-day estimate"; const u = (N.daily.wind.unmapped[j] || 0) + (N.daily.solar.unmapped[j] || 0);
        const share = c ? CURT.map((t) => { const k = c.dates.indexOf(dates[i]), a = k < 0 ? null : c[t.id].a60[k], v = N.daily[t.id].curt[j]; return a ? `${t.label} ${fmtPct(v / a)}` : null; }).filter(Boolean) : [];
        return (share.length ? ` · of available: ${share.join(", ")}` : "") + (u ? ` · ${fmtMW(u)} MWh unmatched` : ""); } });
  // the totals by cause, and how much was curtailed while the node paid something
  const tot = (k) => d3.sum(CURT, (t) => d3.sum(N.daily[t.id][k] || [], (v) => v || 0)) / 1000;
  const all = tot("curt"), cong = tot("cong"), over = tot("over"), dir = tot("directed");
  const ed = N.bins.edges, pos = d3.sum(N.bins.labels, (_, i) => (ed[i] != null && ed[i] >= 0 ? (N.bins.wind.mwh[i] || 0) + (N.bins.solar.mwh[i] || 0) : 0)) / 1000;
  const nAll = d3.sum(N.bins.labels, (_, i) => (N.bins.wind.mwh[i] || 0) + (N.bins.solar.mwh[i] || 0)) / 1000;
  vel.textContent = all ? `Over ${N.dates.length} days, ${d3.format(",.0f")(all)} GWh of wind and solar was curtailed: ${fmtPct(cong / all)} congestion, ${fmtPct(over / all)} oversupply and ${fmtPct(dir / all)} operator-directed. ` +
    (nAll ? `${d3.format(",.0f")(pos)} GWh (${fmtPct(pos / nAll)} of the curtailment priced at a node) was curtailed while the price at the unit's node was $0/MWh or more, energy the unit gave up although its node would have paid for it.` : "") : "";

  drawCurtPrice();

  drawNcUnits();
}

// most curtailed units (the file holds every unit, most curtailed first). Sorts the whole list, then
// shows the first 40 unless "Show all"; ties fall back to curtailed energy.
const NC_COLS = [
  { k: "unit", h: "Unit", t: true, f: (r) => `<a href="unit.html?unit=${encodeURIComponent(r.unit)}">${esc(r.unit)}</a>` },
  { k: "tech", h: "Technology", t: true, f: (r) => techLabel(r.tech), v: (r) => techLabel(r.tech) },
  { k: "sp", h: "Settlement point", t: true, f: (r) => esc(r.sp || "–") },
  { k: "pmwh", h: "Realized $/MWh", f: (r) => fmtPrice(r.pmwh), v: (r) => r.pmwh },
  { k: "rev", h: "Revenue", f: (r) => (r.rev == null ? "–" : fmtM(r.rev)) },
  { k: "curt", h: "Curtailed, GWh", f: (r) => d3.format(",.1f")(r.curt / 1000) },
  { k: "cf", h: "Capacity factor", f: (r) => (r.cf == null ? "–" : fmtPct(r.cf) + (r.capCdr ? "" : " *")) },
  { k: "cfp", h: "Capacity factor before curtailment", f: (r) => (r.cfp == null ? "–" : fmtPct(r.cfp) + (r.capCdr ? "" : " *")) },
  { k: "shr", h: "Share of available", f: (r) => (r.avail ? fmtPct(r.curt / r.avail) : "–"), v: (r) => (r.avail ? r.curt / r.avail : null) },
  { k: "cong", h: "Congestion share", f: (r) => (r.cong != null && r.curt ? fmtPct(r.cong / r.curt) : "–"), v: (r) => (r.cong != null && r.curt ? r.cong / r.curt : null) },
  { k: "dir", h: "Operator-directed share", f: (r) => (r.dir != null && r.curt ? fmtPct(r.dir / r.curt) : "–"), v: (r) => (r.dir != null && r.curt ? r.dir / r.curt : null) },
  { k: "node", h: "Mean node price when curtailed, $/MWh", f: (r) => fmtPrice(r.node) },
  { k: "bid", h: "Average offer on curtailed days, $/MWh", f: (r) => (r.bid === undefined ? "…" : fmtPrice(r.bid)) },
  { k: "value", h: "Worth at the node, $ over the period", f: (r) => (r.value == null ? "–" : fmtPrice0(r.value)) },
  { k: "days", h: "Days with a node price", f: (r) => r.days },
];
const NC_TEXT = ["unit", "tech", "sp"];
function drawNcUnits() {
  const N = S.N, uel = $("nc-units");
  if (!N || !N.dates.length) { uel.innerHTML = ""; return; }
  const RV = (S.RV && S.RV.units) || {}, MIN_MWH = 10000;   // realised $/MWh shown from 10 GWh up (a small or new unit's is noise)
  const all = N.units.map((r) => {
    const v = RV[r[0]], rev = v ? v[0] : null, mwh = v ? v[1] : null;
    // capacity factor over the unit's days with a node price: available (HSL) energy less curtailed,
    // and available, over capacity (the CDR rating, else the 95th percentile of daily highest HSL) x hours
    const cu = S.CAP && S.CAP[r[0]], cap = (cu && (cu.cap_mw || cu.mw)) || null, h = cap && r[8] ? cap * 24 * r[8] : null;
    return { unit: r[0], tech: r[1], sp: r[2], curt: r[3], cong: r[4], value: r[5], node: r[6], avail: r[7], days: r[8], dir: r[9], bid: bidWhenCurtailed(r[0], N.dates),
      rev, mwh, pmwh: mwh >= MIN_MWH ? rev / mwh : null,
      cf: h ? (r[7] - r[3]) / h : null, cfp: h ? r[7] / h : null, capCdr: !!(cu && cu.cap_mw) };
  });
  const col = NC_COLS.find((c) => c.k === S.ncSort) || NC_COLS[3], val = col.v || ((r) => r[col.k]);
  const sorted = all.map((r) => ({ r, x: val(r) })).sort((a, b) => {
    const x = a.x, y = b.x;
    if (x !== y) { if (x == null) return 1; if (y == null) return -1; const c = (typeof x === "string" ? x.localeCompare(y) : x - y) * S.ncDir; if (c) return c; }
    return b.r.curt - a.r.curt;
  }).map((o) => o.r);
  const rows = S.ncAll ? sorted : sorted.slice(0, 40);
  $("nc-more").hidden = S.ncAll || N.units.length <= 40;
  $("nc-more").textContent = `Show all ${N.units.length}`;
  uel.innerHTML = rows.length ? `<table class="data"><thead><tr>${NC_COLS.map((c) => `<th class="sortable${c.t ? " t" : ""}" data-k="${c.k}">${c.h}${S.ncSort === c.k ? (S.ncDir < 0 ? " ▾" : " ▴") : ""}</th>`).join("")}</tr></thead><tbody>` +
    rows.map((r) => `<tr>${NC_COLS.map((c) => `<td${c.t ? ' class="t"' : ""}>${c.f(r)}</td>`).join("")}</tr>`).join("") + "</tbody></table>" : "";
  uel.querySelectorAll("th[data-k]").forEach((th) => th.addEventListener("click", () => {
    const k = th.dataset.k; if (S.ncSort === k) S.ncDir = -S.ncDir; else { S.ncSort = k; S.ncDir = NC_TEXT.includes(k) ? 1 : -1; }
    drawNcUnits(); saveView();
  }));
  const noCdr = rows.filter((r) => r.cf != null && !r.capCdr).length;
  if (noCdr) uel.insertAdjacentHTML("beforeend", `<p class="note">* ${noCdr} unit${noCdr === 1 ? " has" : "s have"} no rating in ERCOT's capacity report (most are newer than its edition); capacity is the 95th percentile of ${noCdr === 1 ? "its" : "their"} daily highest HSL.</p>`);
  setCSV(uel, ["unit", "technology", "settlement_point", "capacity_factor", "capacity_factor_before_curtailment", "revenue", "mwh", "curtailed_mwh", "available_mwh", "congestion_mwh", "directed_mwh", "value_at_node", "mean_node_price", "avg_offer_curtailed_days", "days"],
    sorted.map((r) => [r.unit, r.tech, r.sp, r.cf, r.cfp, r.rev, r.mwh, r.curt, r.avail, r.cong, r.dir, r.value, r.node, r.bid ?? null, r.days]), "Curtailed units");
}


// curtailed energy by price band, priced at system lambda or at the unit's node. Both use the node
// file's bands and days; the lambda view reads curve_trends' hourly rows (every hour, curtailed or
// not), so it can also give the average curtailed MW over the hours at each lambda.
function drawCurtPrice() {
  const N = S.N, bel = $("nc-bins"), node = S.pbasis === "node";
  setSeg("nc-basis", S.pbasis);
  if (!N || !N.dates.length) { bel.innerHTML = ""; return; }
  const labels = N.bins.labels, ed = N.bins.edges.map((e, i) => (e == null ? (i ? Infinity : -Infinity) : e));
  let bins;
  if (node) bins = labels.map((lb, i) => ({ label: lb, wind: N.bins.wind.mwh[i], solar: N.bins.solar.mwh[i], uh: { wind: N.bins.wind.uh[i], solar: N.bins.solar.uh[i] } }));
  else {
    const c = S.C && S.C.curt;
    if (!c) { emptyMsg(bel, "No hourly curtailment data yet."); return; }
    const ci = Object.fromEntries(c.hours.columns.map((k, i) => [k, i])), days = new Set(N.dates.filter((_, i) => N.has_nodes[i]));
    bins = labels.map((lb) => ({ label: lb, wind: 0, solar: 0, wa: 0, sa: 0, n: 0 }));
    c.hours.rows.forEach((r) => {
      const l = r[ci.lambda];
      if (l == null || !days.has(r[ci.date])) return;
      const b = bins[d3.bisectRight(ed, l) - 1];
      if (!b) return;
      b.n++; b.wind += r[ci.wind] || 0; b.solar += r[ci.solar] || 0; b.wa += r[ci.wind_avail] || 0; b.sa += r[ci.solar_avail] || 0;
    });
  }
  const w = Math.max(280, bel.clientWidth || 600), narrow = w < 560, H = 260, m = { t: 18, r: 12, b: narrow ? 74 : 58, l: 56 };
  const x = d3.scaleBand().domain(labels).range([m.l, w - m.r]).paddingInner(0.18);
  const y = d3.scaleLinear().domain([0, Math.max(1, d3.max(bins, (b) => b.wind + b.solar) / 1000)]).nice().range([H - m.b, m.t]);
  const svg = d3.create("svg").attr("viewBox", `0 0 ${w} ${H}`);
  svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(w - m.l - m.r)).tickFormat(""));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(axisFmt(d3.axisLeft(y), 5).tickSizeOuter(0));
  const xa = svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`).call(d3.axisBottom(x).tickSizeOuter(0));
  if (narrow) xa.selectAll("text").attr("transform", "rotate(-45)").attr("text-anchor", "end").attr("dx", "-0.4em").attr("dy", "0.5em");
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", 10).text(node ? "Curtailed energy by the price at the unit's node (GWh)" : "Curtailed energy by the hour's system lambda (GWh)");
  svg.append("text").attr("class", "axis-title").attr("x", w - m.r).attr("y", H - 2).attr("text-anchor", "end").text(node ? "Node price when curtailed ($/MWh)" : "Hour's average system lambda ($/MWh)");
  const gw = d3.format(",.1f");
  bins.forEach((b) => {
    const cx = x(b.label), bw = x.bandwidth(), op = !node && b.n < 24 ? 0.45 : 1;
    let acc = 0;
    CURT.forEach((t) => {
      const v = b[t.id] / 1000;
      if (v > 0) svg.append("rect").attr("x", cx).attr("width", bw).attr("y", y(acc + v)).attr("height", Math.max(0, y(acc) - y(acc + v) - 1)).attr("fill", css(t.color)).attr("opacity", op);
      acc += v;
    });
    if (!node && !narrow) svg.append("text").attr("class", "axis-title").attr("x", cx + bw / 2).attr("y", H - m.b + 32).attr("text-anchor", "middle").text(`${b.n.toLocaleString()} h`);
    const tip = node
      ? `<h4>Node price ${b.label}</h4><table>` + CURT.map((t) => `<tr><td><span class="sw" style="background:var(${t.color})"></span></td><td>${t.label}</td><td class="n">${gw(b[t.id] / 1000)} GWh</td><td class="n">${b.uh[t.id].toLocaleString()} unit-hours</td></tr>`).join("") + "</table>"
      : `<h4>System lambda ${b.label}</h4>${b.n.toLocaleString()} hours${b.n && b.n < 24 ? " (few hours: read with care)" : ""}<table><tr><td></td><td></td><td class="n">GWh</td><td class="n">Average MW</td><td class="n">Of available</td></tr>` +
        CURT.map((t) => { const a = t.id === "wind" ? b.wa : b.sa; return `<tr><td><span class="sw" style="background:var(${t.color})"></span></td><td>${t.label}</td><td class="n">${gw(b[t.id] / 1000)}</td><td class="n">${b.n ? fmtMW(b[t.id] / b.n) : "–"}</td><td class="n">${a > 0 ? fmtPct(b[t.id] / a) : "–"}</td></tr>`; }).join("") + "</table>";
    svg.append("rect").attr("x", cx - 2).attr("width", bw + 4).attr("y", m.t).attr("height", H - m.t - m.b).attr("fill", "transparent")
      .on("pointermove", (ev) => showTip(ev, tip)).on("pointerleave", hideTip);
  });
  bel.replaceChildren(svg.node());
  if (node) setCSV(bel, ["node_price_bin", "wind_gwh", "solar_gwh", "wind_unit_hours", "solar_unit_hours"],
    bins.map((b) => [b.label, b.wind / 1000, b.solar / 1000, b.uh.wind, b.uh.solar]), "Curtailment by node price");
  else setCSV(bel, ["lambda_bin", "hours", "wind_gwh", "solar_gwh", "wind_avg_mw", "solar_avg_mw", "wind_available_mwh", "solar_available_mwh"],
    bins.map((b) => [b.label, b.n, b.wind / 1000, b.solar / 1000, b.n ? b.wind / b.n : null, b.n ? b.solar / b.n : null, b.wa, b.sa]), "Curtailment by system lambda");
}

// one day by hour, lifted from the retired Day view; drawn by common.js (drawCurtailDay), which the
// Real-time offers page shares
function drawCurtail() {
  CX.drawCurtailDay($("curt-chart"), $("curt-day-legend"), $("curt-title-note"), S.C && S.C.curt, S.cday);
}


// a unit's average offer on the days it was curtailed: the mean of its daily median offer while
// online (data/renew/sig-YYYY, "md") over the days in the window with a curtailed share above 0.5%;
// undefined until the bidding-history files have loaded
function bidWhenCurtailed(name, dates) {
  if (!S.SIG.length) return undefined;
  const lo = dates[0], hi = dates.at(-1), v = [];
  S.SIG.forEach((f) => { const u = f && f.units[name]; if (!u) return; f.dates.forEach((d, i) => { if (d >= lo && d <= hi && u.md[i] != null && u.cur[i] > 0.005) v.push(u.md[i]); }); });
  return v.length ? d3.mean(v) : null;
}

// ---- links ------------------------------------------------------------------------
// the hedge-signal panels (renewables-hedge.js) keep their own keys in the same address bar
const VIEW_KEYS = { date: "cday", pb: "pbasis", unb: "unBy", unt: "unTech", unl: "unLam", ncs: "ncSort" };
function saveView() { window.CX.writeHash({ ...window.CX.readHash(), cday: null, ...Object.fromEntries(Object.entries(VIEW_KEYS).map(([k, sk]) => [k, S[sk]])), ncd: S.ncDir === (NC_TEXT.includes(S.ncSort) ? 1 : -1) ? null : S.ncDir }); }
// links from before the shared day picker carry the day as cday
function loadView() { const v = window.CX.readHash(); if (v.cday && !v.date) v.date = v.cday; Object.entries(VIEW_KEYS).forEach(([k, sk]) => { if (v[k] != null) S[sk] = v[k]; });
  S.ncDir = v.ncd != null ? (+v.ncd < 0 ? -1 : 1) : NC_TEXT.includes(S.ncSort) ? 1 : -1; }


// ---- unused wind and solar, by region and offer price ----------------------------------
const UN_ZONES = { WEST: ["West", "--c2"], PANHANDLE: ["Panhandle", "--c4"], NORTH: ["North", "--c1"], SOUTH: ["South", "--c8"],
  COASTAL: ["Coastal", "--c3"], HOUSTON: ["Houston", "--c7"], unmapped: ["No zone in the CDR", "--c-other"] };
const UN_BAND_COLORS = ["--c7", "--c1", "--c3", "--c2", "--c-other"];
const UN_LAM = { all: () => true, le10: (l) => l != null && l <= 10, gt10: (l) => l != null && l > 10 };
function drawUnused() {
  const U = S.N && S.N.unused, el = $("un-daily"), tel = $("un-table");
  setSeg("un-by", S.unBy); setSeg("un-tech", S.unTech); setSeg("un-lam", S.unLam);
  if (!U || !U.rows.length) { emptyMsg(el, "No unused wind and solar data yet. It is built by the data update workflow."); tel.innerHTML = $("un-legend").innerHTML = ""; return; }
  const ci = Object.fromEntries(U.columns.map((c, i) => [c, i]));
  const nb = U.bands.length, b0 = ci.b0, lamOk = UN_LAM[S.unLam] || UN_LAM.all;
  const zones = U.zones.map((z) => ({ id: z, label: (UN_ZONES[z] || [z])[0], color: (UN_ZONES[z] || [, "--c-other"])[1] }));
  const bands = U.bands.map((b, i) => ({ id: i, label: b, color: UN_BAND_COLORS[i] || "--c-other" }));
  const groups = S.unBy === "band" ? bands : zones;
  const day = new Map(), cell = new Map();
  U.rows.forEach((r) => {
    if ((S.unTech !== "all" && r[ci.tech] !== S.unTech) || !lamOk(r[ci.lambda])) return;
    const a = day.get(r[ci.date]) || day.set(r[ci.date], new Array(groups.length).fill(0)).get(r[ci.date]);
    const zi = U.zones.indexOf(r[ci.zone]);
    const c = cell.get(r[ci.zone]) || cell.set(r[ci.zone], new Array(nb).fill(0)).get(r[ci.zone]);
    for (let i = 0; i < nb; i++) {
      const v = r[b0 + i] || 0;
      if (!v) continue;
      a[S.unBy === "band" ? i : zi] += v / 1000;
      c[i] += v / 1000;
    }
  });
  const dts = S.N.dates.filter((d) => day.has(d));
  const total = d3.sum([...cell.values()], (c) => d3.sum(c));
  const what = S.unTech === "all" ? "wind and solar" : S.unTech;
  $("un-note").textContent = `${d3.format(",.0f")(total)} GWh of ${what} went unused over ${dts.length} days` + (S.unLam === "all" ? "" : ` in hours with lambda ${S.unLam === "le10" ? "≤" : ">"} $10/MWh`);
  const zSum = [...cell.entries()].map(([z, c]) => [z, d3.sum(c)]).sort((a, b) => b[1] - a[1]);
  const bSum = d3.range(nb).map((i) => d3.sum([...cell.values()], (c) => c[i]));
  const bTop = d3.maxIndex(bSum);
  $("un-sum").textContent = total && zSum.length ? `${(UN_ZONES[zSum[0][0]] || [zSum[0][0]])[0]} held ${d3.format(",.0f")(zSum[0][1])} of the ${d3.format(",.0f")(total)} GWh (${fmtPct(zSum[0][1] / total)}). Across all regions the largest share, ${fmtPct(bSum[bTop] / total)}, was offered at ${U.bands[bTop]}.` : "";
  staticLegend($("un-legend"), groups);
  const series = groups.map((g, j) => ({ ...g, values: dts.map((d) => day.get(d)[j]) }));
  timeChart(el, series, { dates: dts, stack: true, stackMax: Math.max(1, d3.max(dts, (d) => d3.sum(day.get(d)))) * 1.05, H: 240,
    yFmt: d3.format(",.0f"), tipFmt: (v) => `${d3.format(",.1f")(v)} GWh`, empty: "No unused wind and solar in this selection.",
    title: `Unused ${what} by ${S.unBy === "band" ? "offer price" : "region"}, GWh per day` });
  // region by offer price, GWh over the selection, with each row's share by band
  tel.innerHTML = `<table class="data"><thead><tr><th class="t">Region</th><th>GWh</th>${bands.map((b) => `<th>${b.label}</th>`).join("")}</tr></thead><tbody>` +
    zones.filter((z) => cell.has(z.id)).map((z) => { const c = cell.get(z.id), t = d3.sum(c);
      return `<tr><td class="t">${z.label}</td><td>${d3.format(",.0f")(t)}</td>${c.map((v) => `<td>${t ? fmtPct(v / t) : "–"}</td>`).join("")}</tr>`; }).join("") +
    `<tr><td class="t"><b>All regions</b></td><td><b>${d3.format(",.0f")(total)}</b></td>${bands.map((b, i) => { const v = d3.sum([...cell.values()], (c) => c[i]); return `<td><b>${total ? fmtPct(v / total) : "–"}</b></td>`; }).join("")}</tr></tbody></table>`;
  setCSV(tel, ["region", "gwh", ...bands.map((b) => `${b.label} GWh`)], zones.filter((z) => cell.has(z.id)).map((z) => [z.id, d3.sum(cell.get(z.id)), ...cell.get(z.id)]), "Unused wind and solar by region and offer price");
}

// ---- boot ---------------------------------------------------------------------------
function drawAll() { drawRenewBands(); drawCurtail(); drawNodeCurtail(); drawUnused(); }

async function boot() {
  let ui;
  [S.C, S.N, S.RV, ui] = await Promise.all([tryJSON("data/curve_trends.json.gz"), tryJSON("data/curtail_nodes.json.gz"), tryJSON("data/renewables/unit_revenue.json.gz"), window.CX.unitIndex()]);
  S.CAP = ui ? Object.fromEntries(ui.map((u) => [u.unit, u])) : {};
  if (!S.C) { $("status").textContent = "No renewables data yet. It is built by the data update workflow."; return; }
  const spans = [S.C?.rs?.dates, S.C?.curt?.dates, S.N?.dates].filter((d) => d && d.length);
  S.span = [d3.min(spans, (d) => d[0]), d3.max(spans, (d) => d.at(-1))];
  S.last60 = S.N ? S.N.dates.at(-1) : null;
  $("status").textContent = `Wind and solar offers and curtailment ${S.span[0]} to ${S.span[1]} · 60-day data through ${S.last60 || "–"}`;
  loadView();
  staticLegend($("rs-legend"), BANDS);
  const cdays = S.C.curt.dates;
  S.picker = CX.dayPicker("cday", { days: cdays, main: true, value: cdays.includes(S.cday) ? S.cday : await CX.latest60(),
    onChange: (d) => { S.cday = d; drawCurtail(); saveView(); } });
  S.cday = S.picker.get();
  bindSeg("nc-basis", "pbasis", drawCurtPrice);
  [["un-by", "unBy"], ["un-tech", "unTech"], ["un-lam", "unLam"]].forEach(([id, key]) => bindSeg(id, key, drawUnused));
  $("nc-more").onclick = () => { S.ncAll = true; drawNcUnits(); };
  drawAll();
  window.CX.init();
  saveView();
  // the curtailment table's offer column needs the bidding-history files: load them after the rest
  const lastY = +S.C.curt.dates.at(-1).slice(0, 4);
  S.SIG = await Promise.all([tryJSON(`data/renew/sig-${lastY - 1}.json.gz`), tryJSON(`data/renew/sig-${lastY}.json.gz`)]);
  drawNodeCurtail();
  let t, lastW = 0;
  new ResizeObserver((e) => { const w = Math.round(e[0].contentRect.width); if (w === lastW) return; lastW = w; clearTimeout(t); t = setTimeout(drawAll, 120); }).observe(document.querySelector("main"));
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", drawAll);
}
boot();
})();
