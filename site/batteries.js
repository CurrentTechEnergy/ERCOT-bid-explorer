/* Batteries: the fleet's charging and discharging by hour against its day-ahead awards, the same
   hours sorted by hub price (a price duration view), state of
   charge, offer prices, MW bid to charge (or offered to discharge) at set prices, unused room, and
   the same across days.  Reads data/storage/series.json.gz (pipeline/storage.py: every day's
   fleet block, [day][24] per field), data/hourly_context_60d.json.gz (real-time hub price) and
   data/dam_hubs.json.gz (day-ahead hub price); the across-days charts also read
   data/storage/bench.json.gz (pipeline/battery_bench.py: the fleet against a perfect battery).  Hour profiles are for one day or averaged over the
   7 / 30 days ending on it, or every day: MW are means across days, prices medians. */
(() => {
"use strict";

const { tryJSON, showTip, hideTip, setCSV, tickFormat, fmtKind, axisFmt, css } = window.CX;
const $ = (id) => document.getElementById(id);
const S = { B: null, H: null, D: null, BB: null, day: null, win: "1", side: "chg", pdc: "da" };
const HUB = "HB_HUBAVG";
const fmtMW = d3.format(",.0f");
const fmtGW = d3.format(",.1f");
const fmtPct = d3.format(".0%");
const fmtPrice = (v) => (v == null || isNaN(v) ? "–" : d3.format("$,.2f")(v));
const parseDate = (d) => new Date(d + "T12:00:00");
const fmtDate = d3.timeFormat("%a %b %-d, %Y");
const heLabel = (h) => `HE ${String(h + 1).padStart(2, "0")}`;
const HOURS = d3.range(24);

function setSeg(id, value) { $(id).querySelectorAll("button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.v === value))); }
function bindSeg(id, key, after) {
  $(id).addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    S[key] = b.dataset.v; setSeg(id, S[key]); after(); saveView();
  });
}
function emptyMsg(el, msg) { el.innerHTML = `<p class="empty">${msg}</p>`; }
function staticLegend(el, list) {
  el.innerHTML = list.filter((s) => !s.hide).map((s) => `<span><span class="sw" style="background:var(${s.color});${s.dash || s.faint ? "opacity:.55" : ""}"></span>${s.label}</span>`).join("");
}

// ---- the chosen days --------------------------------------------------------------
// indices into the series file's dates for the chosen window ending on S.day
function dayIdx() {
  const dates = S.B.dates, end = dates.indexOf(S.day);
  if (S.win === "all") return dates.map((_, i) => i);
  const n = +S.win;
  return d3.range(Math.max(0, end - n + 1), end + 1);
}
function winLabel() {
  const idx = dayIdx(), d = S.B.dates;
  return idx.length === 1 ? fmtDate(parseDate(d[idx[0]])) : `${idx.length} days, ${d[idx[0]]} to ${d[idx.at(-1)]}`;
}
// one hourly profile over the chosen days: mean (MW) or median (prices), nulls skipped
function profile(rows, how = "mean") {
  const idx = dayIdx();
  return HOURS.map((h) => {
    const v = idx.map((i) => rows[i] && rows[i][h]).filter((x) => x != null);
    return v.length ? (how === "median" ? d3.median(v) : d3.mean(v)) : null;
  });
}
const F = (k, how) => profile(S.B.fleet[k], how);
function rtHub() {
  if (!S.H) return HOURS.map(() => null);
  const at = new Map(S.H.dates.map((d, i) => [d, S.H.hub[i]]));
  return profile(S.B.dates.map((d) => at.get(d)), "median");
}
function daHub() {
  if (!S.D) return HOURS.map(() => null);
  return profile(S.B.dates.map((d) => (S.D.days[d] || {})[HUB]), "median");
}

// ---- hourly chart -------------------------------------------------------------------
// lines: [{ label, color, values, dash?, width?, halo? }]; bars: [{ label, color, values }] stacked from
// zero in order (negative values stack downward); opts: { title, H, yFmt, tipFmt, yScale ("price"),
// csvName, tipExtra(h) }
function hourChart(el, opts) {
  const lines = opts.lines || [], bars = opts.bars || [];
  const w = Math.max(280, el.clientWidth || 600), H = opts.H || 280, m = { t: 18, r: 14, b: 30, l: 64 };
  const x = d3.scaleLinear().domain([0.5, 24.5]).range([m.l, w - m.r]);
  const up = HOURS.map((h) => d3.sum(bars, (b) => Math.max(0, b.values[h] || 0)));
  const dn = HOURS.map((h) => d3.sum(bars, (b) => Math.min(0, b.values[h] || 0)));
  const all = [...lines.flatMap((s) => s.values), ...up, ...dn].filter((v) => v != null);
  if (!all.length) return emptyMsg(el, opts.empty || "No data for these days.");
  let y;
  if (opts.yScale === "price") {
    // linear to $10, log above: battery offers run from a few dollars to the $2,000 cap
    const lo = Math.min(-10, d3.min(all)), hi = Math.max(50, d3.max(all));
    y = d3.scaleSymlog().constant(10).domain([lo, hi]).range([H - m.b, m.t]);
  } else {
    y = d3.scaleLinear().domain([Math.min(0, d3.min(all)), Math.max(opts.yMin || 0, d3.max(all))]).nice().range([H - m.b, m.t]);
  }
  const yTicks = opts.yScale === "price"
    ? [-250, -50, -10, 0, 10, 25, 50, 100, 250, 500, 1000, 2000].filter((v) => v >= y.domain()[0] && v <= y.domain()[1])
    : y.ticks(6);
  const svg = d3.create("svg").attr("viewBox", `0 0 ${w} ${H}`);
  svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`)
    .call(d3.axisLeft(y).tickValues(yTicks).tickSize(-(w - m.l - m.r)).tickFormat(""));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`)
    .call(d3.axisLeft(y).tickValues(yTicks).tickFormat(tickFormat(yTicks, fmtKind(opts.yFmt))).tickSizeOuter(0));
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`)
    .call(d3.axisBottom(x).tickValues(w < 560 ? [1, 6, 12, 18, 24] : d3.range(1, 25)).tickFormat(d3.format("d")).tickSizeOuter(0));
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", 10).text(opts.title);
  svg.append("text").attr("class", "axis-title").attr("x", w - m.r).attr("y", H - 2).attr("text-anchor", "end").text("Hour ending");
  if (y.domain()[0] < 0) svg.append("line").attr("class", "zero").attr("x1", m.l).attr("x2", w - m.r).attr("y1", y(0)).attr("y2", y(0));
  const bw = Math.max(2, (x(2) - x(1)) * 0.72);
  const accUp = HOURS.map(() => 0), accDn = HOURS.map(() => 0);
  bars.forEach((b) => HOURS.forEach((h) => {
    const v = b.values[h];
    if (!v) return;
    const acc = v > 0 ? accUp : accDn, y0 = acc[h], y1 = y0 + v;
    acc[h] = y1;
    svg.append("rect").attr("x", x(h + 1) - bw / 2).attr("width", bw)
      .attr("y", y(Math.max(y0, y1))).attr("height", Math.max(0, Math.abs(y(y0) - y(y1)))).attr("fill", css(b.color));
  }));
  const line = d3.line().defined((v) => v != null).x((_, h) => x(h + 1)).y((v) => y(v));
  lines.forEach((s) => {
    // halo: a surface-coloured line underneath, so the line reads over dark bars; left out near
    // zero, where it would cover the small bars
    if (s.halo) svg.append("path").attr("fill", "none").attr("stroke", css("--surface")).attr("stroke-width", (s.width || 2) + 3)
      .attr("d", line(s.values.map((v) => (v != null && Math.abs(y(v) - y(0)) > 8 ? v : null))));
    svg.append("path").attr("fill", "none").attr("stroke", css(s.color)).attr("stroke-width", s.width || 2)
      .attr("stroke-dasharray", s.dash || null).attr("d", line(s.values));
    const lone = s.values.map((v, h) => [v, h]).filter(([v, h]) => v != null && s.values[h - 1] == null && s.values[h + 1] == null);
    svg.append("g").selectAll("circle").data(lone).join("circle").attr("cx", ([, h]) => x(h + 1)).attr("cy", ([v]) => y(v)).attr("r", 2.2).attr("fill", css(s.color));
  });
  const tf = opts.tipFmt || fmtMW;
  const cross = svg.append("line").attr("class", "crosshair").attr("y1", m.t).attr("y2", H - m.b).style("display", "none");
  svg.append("rect").attr("x", m.l).attr("y", m.t).attr("width", w - m.l - m.r).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("pointermove", (ev) => {
      const h = Math.max(0, Math.min(23, Math.round(x.invert(d3.pointer(ev)[0])) - 1));
      cross.style("display", null).attr("x1", x(h + 1)).attr("x2", x(h + 1));
      const rows = [...bars, ...lines].filter((s) => s.values[h] != null && !s.noTip);
      showTip(ev, `<h4>${heLabel(h)}</h4><table>` + rows.map((s) =>
        `<tr><td><span class="sw" style="background:var(${s.color})"></span></td><td>${s.label}</td><td class="n">${(s.fmt || tf)(s.values[h])}</td></tr>`).join("") +
        "</table>" + (opts.tipExtra ? opts.tipExtra(h) : ""));
    })
    .on("pointerleave", () => { cross.style("display", "none"); hideTip(); });
  el.replaceChildren(svg.node());
  const cols = [...bars, ...lines];
  setCSV(el, ["hour_ending", ...cols.map((s) => s.label)], HOURS.map((h) => [h + 1, ...cols.map((s) => s.values[h])]), `${opts.csvName || opts.title} ${S.day}${S.win === "1" ? "" : ` (${S.win} days)`}`);
}

const priceTip = (rt, da) => (h) => `<p class="tip-body">Hub price: real-time ${fmtPrice(rt[h])}, day-ahead ${fmtPrice(da[h])}</p>`;

// ---- panels --------------------------------------------------------------------------
function drawFlow() {
  const gw = (a) => a.map((v) => (v == null ? null : v / 1000));
  const neg = (a) => a.map((v) => (v == null ? null : -v));
  const dis = gw(F("dis")), chg = gw(neg(F("chg")));
  const dDis = gw(F("dam_dis")), dChg = gw(neg(F("dam_chg")));
  const list = [
    { label: "Discharging (real time)", color: "--c7", values: dis },
    { label: "Charging (real time)", color: "--c7-soft", values: chg },
  ];
  const dam = [
    // the site's award teal (style.css); one key entry, since the sign already says which way
    { label: "Day-ahead discharge award", color: "--award", dash: "5 3", halo: true, values: dDis },
    { label: "Day-ahead charging award", color: "--award", dash: "5 3", halo: true, values: dChg },
  ];
  staticLegend($("flow-legend"), [...list, { label: "Day-ahead award (dashed)", color: "--award" }]);
  const rt = rtHub(), da = daHub();
  hourChart($("flow-chart"), { bars: list, lines: dam, title: "Fleet charging and discharging by hour, GW (charging below zero)", yFmt: fmtGW, tipFmt: (v) => `${fmtGW(v)} GW`,
    tipExtra: priceTip(rt, da), csvName: "Battery charging and discharging" });
  const gwh = (a) => d3.sum(a, (v) => Math.abs(v || 0));
  $("flow-note").textContent = winLabel();
  const hc = d3.minIndex(chg, (v) => v ?? Infinity), hd = d3.maxIndex(dis, (v) => v ?? -Infinity), per = S.win === "1" ? "" : " a day";
  $("flow-sum").textContent = `The fleet charged ${fmtGW(gwh(chg))} GWh and discharged ${fmtGW(gwh(dis))} GWh${per}` +
    (dDis.some((v) => v != null) ? `; only ${fmtGW(gwh(dChg))} GWh of the charging and ${fmtGW(gwh(dDis))} GWh of the discharging was awarded day-ahead, and the rest was bought and sold in real time` : "") +
    (hc >= 0 && hd >= 0 ? `. Charging peaked in ${heLabel(hc)} (${fmtGW(Math.abs(chg[hc]))} GW) and discharging in ${heLabel(hd)} (${fmtGW(dis[hd])} GW).` : ".");
}

// ---- charging and discharging by price (a price duration view) -----------------------------
// every hour of the chosen days, sorted by the hub price (day-ahead or real-time), with the
// fleet's real-time discharging and charging and its day-ahead awards drawn over them
function pdcHours() {
  const rtAt = S.H ? new Map(S.H.dates.map((d, i) => [d, S.H.hub[i]])) : new Map();
  const f = S.B.fleet, out = [];
  dayIdx().forEach((i) => {
    const d = S.B.dates[i], pr = S.pdc === "rt" ? rtAt.get(d) : (S.D && S.D.days[d] || {})[HUB];
    if (!pr) return;
    HOURS.forEach((h) => {
      const p = pr[h], dis = f.dis[i] && f.dis[i][h], chg = f.chg[i] && f.chg[i][h];
      if (p == null || dis == null || chg == null) return;
      const dd = f.dam_dis[i] && f.dam_dis[i][h], dc = f.dam_chg[i] && f.dam_chg[i][h];
      out.push({ d, h, p, dis: dis / 1000, chg: -chg / 1000, ddis: dd == null ? null : dd / 1000, dchg: dc == null ? null : -dc / 1000 });
    });
  });
  return out.sort((a, b) => a.p - b.p);
}
// centred moving mean over k points either side (nulls skipped)
const smooth = (a, k) => (k < 1 ? a : a.map((_, i) => {
  const v = a.slice(Math.max(0, i - k), i + k + 1).filter((x) => x != null);
  return v.length ? d3.mean(v) : null;
}));

function drawPdc() {
  const el = $("pdc-chart");
  $("pdc-note").textContent = winLabel();
  const rows = pdcHours(), n = rows.length;
  const which = S.pdc === "rt" ? "real-time" : "day-ahead";
  if (n < 2) { $("pdc-sum").textContent = ""; staticLegend($("pdc-legend"), []); return emptyMsg(el, `No ${which} hub prices for these days.`); }
  const k = n > 240 ? Math.round(n / 100) : 0;
  // smoothed curves sit at each hour's middle; with few hours each is a step across its own share
  const pct = rows.map((_, i) => ((k ? i + 0.5 : i) / n) * 100);
  const xs = k ? pct : [...pct, 100];
  const ext = (a) => (k ? a : [...a, a.at(-1)]);
  const ser = [
    // battery purples as in the flow chart above; the day-ahead award in the site's award teal
    // (style.css: one meaning, one color), drawn over the real-time area
    { key: "dis", label: "Discharged in real time", color: "--c7" },
    { key: "chg", label: "Charged in real time", color: "--c7-soft" },
    { key: "ddis", label: "Day-ahead award (sold or bought)", color: "--award" },
    { key: "dchg", label: "Day-ahead charging award", color: "--award", noKey: true },
  ];
  ser.forEach((s) => { s.values = smooth(rows.map((r) => r[s.key]), k); });
  staticLegend($("pdc-legend"), ser.filter((s) => !s.noKey));

  const w = Math.max(280, el.clientWidth || 600), m = { t: 18, r: 14, b: 30, l: 64 }, H1 = 150, gap = 26, H2 = 270, H = H1 + gap + H2;
  const x = d3.scaleLinear().domain([0, 100]).range([m.l, w - m.r]);
  const ps = rows.map((r) => r.p);
  const yp = d3.scaleSymlog().constant(10).domain([Math.min(-10, d3.min(ps)), Math.max(100, d3.max(ps))]).range([H1, m.t]);
  const pTicks = [-250, -50, -10, 0, 10, 25, 50, 100, 250, 1000, 5000].filter((v) => v >= yp.domain()[0] && v <= yp.domain()[1]);
  const vals = ser.flatMap((s) => s.values).filter((v) => v != null);
  const yg = d3.scaleLinear().domain([Math.min(0, d3.min(vals)), Math.max(0.5, d3.max(vals))]).nice().range([H - m.b, H1 + gap + 4]);
  const svg = d3.create("svg").attr("viewBox", `0 0 ${w} ${H}`);
  const axisY = (y, ticks, fmt) => {
    svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).tickValues(ticks).tickSize(-(w - m.l - m.r)).tickFormat(""));
    svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).tickValues(ticks).tickFormat(fmt).tickSizeOuter(0));
  };
  axisY(yp, pTicks, (v) => d3.format("$,")(v));
  axisY(yg, yg.ticks(6), (v) => fmtGW(v));
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", 10).text(w < 560 ? `Hub price, ${which} ($/MWh)` : `Hub average price, ${which} ($/MWh, log scale above $10)`);
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", H1 + gap - 2).text(w < 560 ? "Fleet GW (charging below zero)" : "Fleet discharging and charging in those hours, GW (charging below zero)");
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`)
    .call(d3.axisBottom(x).tickValues(w < 560 ? [0, 25, 50, 75, 100] : [0, 10, 25, 50, 75, 90, 100]).tickFormat((v) => `${v}%`).tickSizeOuter(0));
  svg.append("text").attr("class", "axis-title").attr("x", w - m.r).attr("y", H - 2).attr("text-anchor", "end").text("Share of hours, cheapest first");
  [10, 90].forEach((q) => {
    const xq = x(q), pq = d3.quantile(ps, q / 100);
    svg.append("line").attr("class", "gridline-v").attr("x1", xq).attr("x2", xq).attr("y1", m.t).attr("y2", H - m.b).attr("stroke", css("--line")).attr("stroke-dasharray", "2 3");
    svg.append("text").attr("class", "axis-title").attr("x", q < 50 ? xq + 4 : xq - 4).attr("text-anchor", q < 50 ? "start" : "end").attr("y", m.t + 12).text(`${q}%: ${fmtPrice(pq)}`);
  });
  svg.append("line").attr("class", "zero").attr("x1", m.l).attr("x2", w - m.r).attr("y1", yp(0)).attr("y2", yp(0));
  svg.append("path").attr("fill", "none").attr("stroke", css("--ink-2")).attr("stroke-width", 2)
    .attr("d", d3.line().curve(k ? d3.curveLinear : d3.curveStepAfter).x((_, i) => x(xs[i])).y((v) => yp(v))(ext(ps)));
  ser.forEach((s) => svg.append("path").attr("fill", css(s.color)).attr("stroke", "none")
    .attr("d", d3.area().defined((v) => v != null).curve(k ? d3.curveLinear : d3.curveStepAfter).x((_, i) => x(xs[i])).y0(yg(0)).y1((v) => yg(v))(ext(s.values))));
  svg.append("line").attr("class", "zero").attr("x1", m.l).attr("x2", w - m.r).attr("y1", yg(0)).attr("y2", yg(0));
  const cross = svg.append("line").attr("class", "crosshair").attr("y1", m.t).attr("y2", H - m.b).style("display", "none");
  svg.append("rect").attr("x", m.l).attr("y", m.t).attr("width", w - m.l - m.r).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("pointermove", (ev) => {
      const i = Math.max(0, Math.min(n - 1, Math.floor((x.invert(d3.pointer(ev)[0]) / 100) * n))), r = rows[i];
      cross.style("display", null).attr("x1", x(((i + 0.5) / n) * 100)).attr("x2", x(((i + 0.5) / n) * 100));
      showTip(ev, `<h4>${fmtPct(i / n)} of hours were cheaper</h4><p class="tip-body">${fmtDate(parseDate(r.d))}, ${heLabel(r.h)}: ${which} hub ${fmtPrice(r.p)}</p><table>` +
        ser.filter((s) => s.values[i] != null).map((s) => `<tr><td><span class="sw" style="background:var(${s.color})"></span></td><td>${s.label}</td><td class="n">${fmtGW(Math.abs(s.values[i]))} GW</td></tr>`).join("") +
        `</table>${k ? '<p class="tip-body">GW smoothed over nearby hours.</p>' : ""}`);
    })
    .on("pointerleave", () => { cross.style("display", "none"); hideTip(); });
  el.replaceChildren(svg.node());
  setCSV(el, ["date", "hour_ending", `${which}_hub_price`, "discharging_gw", "charging_gw", "da_discharge_award_gw", "da_charging_award_gw"],
    rows.map((r) => [r.d, r.h + 1, r.p, r.dis, -r.chg, r.ddis, r.dchg == null ? null : -r.dchg]), `Battery charging and discharging by ${which} price ${S.day}${S.win === "1" ? "" : ` (${S.win} days)`}`);

  // the cheapest and dearest tenth of hours, unsmoothed
  const tenth = Math.max(1, Math.round(n / 10)), lo = rows.slice(0, tenth), hi = rows.slice(n - tenth);
  const share = (a, num, den) => { const d = d3.sum(a, (r) => Math.abs(r[den])); return d > 0 ? d3.sum(a, (r) => Math.abs(r[num] || 0)) / d : null; };
  const sl = share(lo, "dchg", "chg"), sh = share(hi, "ddis", "dis");
  $("pdc-sum").textContent = (n <= 24 ? "One day has only 24 hours; pick 30 days or All days for the full curve. " : "") +
    `In the cheapest tenth of hours (${which} hub up to ${fmtPrice(d3.quantile(ps, 0.1))}) the fleet charged ${fmtGW(d3.mean(lo, (r) => -r.chg))} GW on average` +
    (sl == null ? "" : `, ${fmtPct(sl)} of it bought day-ahead`) +
    `. In the dearest tenth (from ${fmtPrice(d3.quantile(ps, 0.9))}) it discharged ${fmtGW(d3.mean(hi, (r) => r.dis))} GW` +
    (sh == null ? "." : `, ${fmtPct(sh)} of it sold day-ahead.`);
}

function drawSoc() {
  const soc = F("soc"), mx = F("soc_max"), mn = F("soc_min");
  const share = HOURS.map((h) => (soc[h] != null && mx[h] ? soc[h] / mx[h] : null));
  const floor = HOURS.map((h) => (mn[h] != null && mx[h] ? mn[h] / mx[h] : null));
  const el = $("soc-chart");
  if (!share.some((v) => v != null)) { $("soc-text").textContent = ""; $("soc-note").textContent = ""; return emptyMsg(el, "No state of charge for these days."); }
  hourChart(el, {
    H: 220, yMin: 1, title: "Fleet state of charge, share of its maximum", yFmt: fmtPct, tipFmt: fmtPct,
    lines: [
      { label: "State of charge", color: "--c7", values: share },
      { label: "Operating floor (the minimum state of charge owners keep)", color: "--c-other", dash: "4 3", width: 1.5, values: floor },
    ],
    tipExtra: (h) => `<p class="tip-body">${soc[h] == null ? "–" : fmtGW(soc[h] / 1000)} GWh of ${mx[h] == null ? "–" : fmtGW(mx[h] / 1000)} GWh</p>`,
    csvName: "Battery fleet state of charge",
  });
  const top = d3.maxIndex(share, (v) => v ?? -1), low = d3.minIndex(share, (v) => v ?? 2);
  const full = share.findIndex((v) => v != null && v >= 0.9 * share[top]);
  $("soc-note").textContent = winLabel();
  $("soc-text").textContent = `The fleet was emptiest in ${heLabel(low)} (${fmtPct(share[low])} full) and fullest in ${heLabel(top)} (${fmtPct(share[top])} full, ${fmtGW(soc[top] / 1000)} of ${fmtGW(mx[top] / 1000)} GWh). ` +
    (full >= 0 && full !== top ? `It was already above ${fmtPct(0.9 * share[top])}, nine-tenths of that peak, from ${heLabel(full)}: after that it has little room left to buy.` : "");
}

const OFFERS = [
  { id: "chg50", label: "Charging: price below which it bids half its range", color: "--c1", dash: "5 3" },
  { id: "chg0", label: "Charging: highest price it still bids to charge", color: "--c1" },
  { id: "dis0", label: "Discharge: lowest price it offers any", color: "--c7" },
  { id: "dis50", label: "Discharge: price at which it offers half its range", color: "--c7", dash: "5 3" },
];
function drawOffers() {
  const rt = rtHub(), da = daHub();
  const lines = [
    ...OFFERS.map((o) => ({ ...o, values: F(o.id, "median") })),
    { label: "Hub price, real time", color: "--c-other", width: 1.5, values: rt },
    { label: "Hub price, day-ahead", color: "--c-other", dash: "2 3", width: 1.5, values: da },
  ];
  staticLegend($("offer-legend"), lines);
  hourChart($("offer-chart"), { lines, yScale: "price", H: 300, title: "Fleet offer prices by hour ($/MWh)", yFmt: d3.format("$,.0f"), tipFmt: fmtPrice, csvName: "Battery offer prices" });
  const c0 = F("chg0", "median"), d0 = F("dis0", "median"), hh = 11;
  $("offer-sum").textContent = c0[hh] != null && d0[hh] != null ? `In ${heLabel(hh)} the fleet stopped bidding to charge above about ${fmtPrice(c0[hh])}/MWh and started offering to discharge at about ${fmtPrice(d0[hh])}/MWh.` : "";
}

const BID_PRICES = { chg: ["-20", "0", "10", "20", "30", "50"], dis: ["20", "30", "50", "100", "250"] };
const BID_COLORS = ["--c6", "--c3", "--c4", "--c2", "--c8", "--c5"];
function drawBids() {
  setSeg("bside", S.side);
  const chg = S.side === "chg", key = chg ? "chg_ge" : "dis_le";
  const lines = BID_PRICES[S.side].map((p, i) => ({
    label: chg ? `Bid to charge at ${p < 0 ? "−$" + -p : "$" + p} or more` : `Offered to discharge at $${p} or less`,
    color: BID_COLORS[i], values: profile(S.B[key][p] || []).map((v) => (v == null ? null : v / 1000)),
  }));
  staticLegend($("bid-legend"), lines);
  const rt = rtHub(), da = daHub();
  hourChart($("bid-chart"), { lines, title: `${chg ? "GW the fleet bids to charge" : "GW the fleet offers to discharge"} at each price`,
    yFmt: fmtGW, tipFmt: (v) => `${fmtGW(v)} GW`, tipExtra: priceTip(rt, da), csvName: chg ? "Battery charging bids by price" : "Battery discharge offers by price" });
  $("bid-text").textContent = chg
    ? "How much charging the fleet bids at each price or above it: if the price clears at $10, batteries keep buying the GW on the $10 line. This is demand that competes with flexible load for cheap hours, and it falls away in the afternoon as batteries fill. From the submitted curves, capped at each battery's charging limit (LSL) in each SCED run."
    : "How much discharge the fleet offers at each price or below it, from the submitted curves capped at each battery's HSL in each SCED run. Off-peak most of it is priced high; it moves down toward the expected price in the peak hours.";
}

function drawHeadroom() {
  if (!$("head-panel").open) return;
  const gw = (a) => a.map((v) => (v == null ? null : v / 1000));
  const hd = F("head_dis"), hc = F("head_chg"), au = F("as_up"), ad = F("as_dn");
  const pos = (a, b) => HOURS.map((h) => (a[h] == null ? null : Math.max(0, a[h] - (b[h] || 0))));
  const bars = [
    { label: "Discharge room held for AS", color: "--as", values: gw(au.map((v, h) => (v == null || hd[h] == null ? null : Math.min(v, hd[h])))) },
    { label: "Discharge room free, not used", color: "--c7", values: gw(pos(hd, au)) },
    { label: "Charging room held for AS (Reg-Down)", color: "--as", values: gw(ad.map((v, h) => (v == null || hc[h] == null ? null : -Math.min(v, hc[h])))) },
    { label: "Charging room free, not used", color: "--c7-soft", values: gw(pos(hc, ad).map((v) => (v == null ? null : -v))) },
  ];
  staticLegend($("head-legend"), bars);
  const rt = rtHub(), da = daHub();
  hourChart($("head-chart"), { bars, title: "Unused room by hour, GW (charging below zero)", yFmt: fmtGW,
    tipFmt: (v) => `${fmtGW(Math.abs(v))} GW`, tipExtra: priceTip(rt, da), csvName: "Battery unused room" });
}

// ---- across days ------------------------------------------------------------------------
// opts.bars: [{label, color, values}] stacked from zero (positive values); series: lines, with
// optional dash, width and faint (drawn light, behind)
function dayChart(el, series, opts) {
  const dates = S.B.dates.map(parseDate), bars = opts.bars || [];
  const w = Math.max(280, el.clientWidth || 600), H = opts.H || 240, m = { t: 18, r: 14, b: 26, l: 64 };
  const x = d3.scaleTime().domain([d3.timeHour.offset(dates[0], -12), d3.timeHour.offset(dates.at(-1), 12)]).range([m.l, w - m.r]);
  const tops = dates.map((_, i) => d3.sum(bars, (b) => b.values[i] || 0));
  const all = series.filter((s) => !s.hide).flatMap((s) => s.values).concat(bars.length ? tops : []).filter((v) => v != null);
  if (!all.length) return emptyMsg(el, "No data.");
  const lo = opts.yMin != null ? Math.max(opts.yMin, Math.min(0, d3.min(all))) : Math.min(0, d3.min(all));
  const y = d3.scaleLinear().domain([lo, opts.yMax != null ? Math.min(opts.yMax, d3.max(all)) : d3.max(all)]).nice().range([H - m.b, m.t]);
  const svg = d3.create("svg").attr("viewBox", `0 0 ${w} ${H}`);
  svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(w - m.l - m.r)).tickFormat(""));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(axisFmt(d3.axisLeft(y), 5, fmtKind(opts.yFmt)).tickSizeOuter(0));
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(w < 560 ? 4 : 8).tickSizeOuter(0));
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", 10).text(opts.title);
  if (y.domain()[0] < 0) svg.append("line").attr("class", "zero").attr("x1", m.l).attr("x2", w - m.r).attr("y1", y(0)).attr("y2", y(0));
  const bw = Math.max(1, (w - m.l - m.r) / dates.length - 1);
  const plot = svg.append("g").attr("clip-path", null);
  bars.forEach((b, j) => dates.forEach((d, i) => {
    const v = b.values[i];
    if (v == null || v <= 0) return;
    const base = d3.sum(bars.slice(0, j), (o) => Math.max(0, o.values[i] || 0));
    const y0 = y(Math.min(base, y.domain()[1])), y1 = y(Math.min(base + v, y.domain()[1]));
    plot.append("rect").attr("x", x(d) - bw / 2).attr("width", bw).attr("y", y1).attr("height", Math.max(0, y0 - y1)).attr("fill", css(b.color));
  }));
  const xm = x(parseDate(S.day));
  svg.append("line").attr("class", "crosshair").attr("x1", xm).attr("x2", xm).attr("y1", m.t).attr("y2", H - m.b).style("stroke", css("--accent"));
  // lines past the scale run off the chart (opts.overrun, clipped to the plot) or flatten at its edge
  const clamp = (v) => (v == null ? null : opts.overrun ? v : Math.max(y.domain()[0], Math.min(y.domain()[1], v)));
  const line = d3.line().defined((v) => v != null).x((_, i) => x(dates[i])).y((v) => y(clamp(v)));
  const clipId = `clip-${el.id}`;
  if (opts.overrun) svg.append("clipPath").attr("id", clipId).append("rect").attr("x", m.l).attr("y", m.t - 2).attr("width", w - m.l - m.r).attr("height", H - m.t - m.b + 2);
  series.filter((s) => !s.hide).forEach((s) => svg.append("path").attr("fill", "none").attr("stroke", css(s.color)).attr("stroke-width", s.width || 1.6)
    .attr("stroke-opacity", s.faint ? 0.35 : 1).attr("stroke-dasharray", s.dash || null).attr("clip-path", opts.overrun ? `url(#${clipId})` : null).attr("d", line(s.values)));
  const tf = opts.tipFmt || fmtGW, shown = bars.concat(series);
  const cross = svg.append("line").attr("class", "crosshair").attr("y1", m.t).attr("y2", H - m.b).style("display", "none");
  svg.append("rect").attr("x", m.l).attr("y", m.t).attr("width", w - m.l - m.r).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("pointermove", (ev) => {
      const t = x.invert(d3.pointer(ev)[0]), i = d3.minIndex(dates, (d) => Math.abs(d - t));
      cross.style("display", null).attr("x1", x(dates[i])).attr("x2", x(dates[i]));
      showTip(ev, `<h4>${fmtDate(dates[i])}</h4><table>` + shown.filter((s) => s.values[i] != null).map((s) =>
        `<tr><td><span class="sw" style="background:var(${s.color})"></span></td><td>${s.label}</td><td class="n">${(s.fmt || tf)(s.values[i])}</td></tr>`).join("") + "</table>" +
        `<p class="tip-body">Click to show this day above.</p>`);
    })
    .on("click", (ev) => { const t = x.invert(d3.pointer(ev)[0]); setDay(S.B.dates[d3.minIndex(dates, (d) => Math.abs(d - t))]); })
    .on("pointerleave", () => { cross.style("display", "none"); hideTip(); });
  el.replaceChildren(svg.node());
  setCSV(el, ["date", ...shown.map((s) => s.label)], S.B.dates.map((d, i) => [d, ...shown.map((s) => s.values[i])]), opts.title);
}

// trailing sum of num over sum of den across `n` days (days with either missing are skipped)
const rolling = (num, den, n = 7) => num.map((_, i) => {
  let a = 0, b = 0;
  for (let j = Math.max(0, i - n + 1); j <= i; j++) if (num[j] != null && den[j] != null) { a += num[j]; b += den[j]; }
  return b > 0 ? a / b : null;
});
// trailing mean of the days with a value across `n` days
const rollMean = (a, n = 7) => rolling(a, a.map((v) => (v == null ? null : 1)), n);
// null where the denominator is 0 or below: a share of a perfect battery that lost money (it had to
// bank energy the real fleet banked) means nothing
const ratio = (num, den) => num.map((v, i) => (v == null || !(den[i] > 0) ? null : v / den[i]));

function drawDays() {
  const bb = S.BB;
  if (!bb) { ["days-size", "days-cycles", "days-value", "days-tb", "days-capture", "days-price"].forEach((id) => emptyMsg($(id), "No benchmark yet. It is built by the data update workflow.")); return; }
  // the benchmark's days on the series file's days
  const at = new Map(bb.dates.map((d, i) => [d, i]));
  const f = Object.fromEntries(Object.entries(bb.fleet).map(([k, v]) => [k, S.B.dates.map((d) => (at.has(d) ? v[at.get(d)] : null))]));
  const k = (a, by) => a.map((v) => (v == null ? null : v / by));
  const size = [
    { label: "Power, GW", color: "--c7", values: k(f.mw, 1000), fmt: (v) => `${fmtGW(v)} GW` },
    { label: "Energy, GWh", color: "--c-other", values: k(f.mwh, 1000), fmt: (v) => `${fmtGW(v)} GWh` },
  ];
  staticLegend($("days-size-legend"), size);
  dayChart($("days-size"), size, { title: "Fleet size (GW of power, GWh it can hold)", H: 170 });
  const cyc = ratio(f.dis_mwh, f.mwh), fmtC = d3.format(".2f");
  const cycles = [
    { label: "Each day", color: "--c7", faint: true, width: 1.2, values: cyc, fmt: fmtC },
    { label: "7-day average", color: "--c7", width: 2, values: rolling(f.dis_mwh, f.mwh), fmt: fmtC },
  ];
  staticLegend($("days-cycles-legend"), cycles);
  dayChart($("days-cycles"), cycles, { title: "Full cycles a day (energy discharged ÷ energy it can hold)", H: 170, tipFmt: fmtC });
  const M = (a) => k(a, 1e6), fmtM = (v) => `$${d3.format(",.2f")(v)}M`;
  const value = [{ label: "Perfect battery, energy", color: "--ink-2", width: 1.4, values: M(f.perfect), fmt: fmtM }];
  const bars = [
    { label: "Energy earned", color: "--c7", values: M(f.actual), fmt: fmtM },
    { label: "Day-ahead AS earned", color: "--as", values: M(f.dam_as), fmt: fmtM },
  ];
  staticLegend($("days-value-legend"), bars.concat(value));
  const top = d3.quantile(M(f.perfect).filter((v) => v != null).sort(d3.ascending), 0.98);
  dayChart($("days-value"), value, { bars, title: "Earned each day against the perfect battery ($M; scale stops at the 98th percentile day)", yFmt: d3.format("$,.1f"), yMax: top, tipFmt: fmtM });
  const TB = { 1: "--c7", 2: "--c7-soft", 4: "--c3" }, mk = S.tb === "da" ? "da" : "rt";
  const tbs = [1, 2, 4].flatMap((n) => [
    { label: `${n}-hour, 7-day average`, color: TB[n], width: 2, values: rollMean(f[`tb_${mk}${n}`] || []), fmt: fmtPrice },
    { label: `${n}-hour, this day`, color: TB[n], hide: true, values: f[`tb_${mk}${n}`] || [], fmt: fmtPrice },
  ]);
  staticLegend($("days-tb-legend"), tbs);
  const tbtop = d3.quantile(tbs.filter((s) => s.hide).flatMap((s) => s.values).filter((v) => v != null).sort(d3.ascending), 0.98);
  if (!f.tb_rt1) emptyMsg($("days-tb"), "No spreads yet. They are added by the next data update.");
  else dayChart($("days-tb"), tbs, { title: `What a 1-, 2- or 4-hour battery could make per MWh in one cycle, $/MWh (top N hours minus bottom N at each battery's node, ${mk === "da" ? "day-ahead" : "real-time"}; scale cut at the 98th percentile day)`, H: 200, yFmt: d3.format("$,.0f"), yMax: tbtop, overrun: true, tipFmt: fmtPrice });
  const cap = [
    { label: "Each day", color: "--c3", faint: true, width: 1.2, values: ratio(f.actual, f.perfect), fmt: fmtPct },
    { label: "7-day average", color: "--c3", width: 2, values: rolling(f.actual, f.perfect), fmt: fmtPct },
  ];
  staticLegend($("days-capture-legend"), cap);
  dayChart($("days-capture"), cap, { title: "Share of the perfect battery's energy revenue earned (scale cut at −50% and 150%)", H: 170, yMin: -0.5, yMax: 1.5, yFmt: d3.format(".0%"), tipFmt: fmtPct });
  const prices = [
    { label: "Charged at", color: "--c1", values: ratio(f.chg_usd, f.chg_mwh) },
    { label: "Discharged at", color: "--c7", values: ratio(f.dis_usd, f.dis_mwh) },
    { label: "Perfect battery charged at", color: "--c1", dash: "4 3", width: 1.2, values: ratio(f.p_chg_usd, f.p_chg_mwh) },
    { label: "Perfect battery discharged at", color: "--c7", dash: "4 3", width: 1.2, values: ratio(f.p_dis_usd, f.p_dis_mwh) },
  ];
  staticLegend($("days-price-legend"), prices);
  const ptop = d3.quantile(prices.flatMap((s) => s.values).filter((v) => v != null).sort(d3.ascending), 0.98);
  dayChart($("days-price"), prices, { title: "Average price paid to charge and earned discharging ($/MWh, real-time at each battery's node)", yFmt: d3.format("$,.0f"), yMax: ptop, tipFmt: fmtPrice, H: 220 });
  const sum = (a) => d3.sum(a.filter((v) => v != null));
  const tot = (a) => sum(a.filter((_, i) => f.perfect[i] != null && f.actual[i] != null));
  const pc = sum(f.chg_usd) / sum(f.chg_mwh), ppc = sum(f.p_chg_usd) / sum(f.p_chg_mwh), pd = sum(f.dis_usd) / sum(f.dis_mwh), ppd = sum(f.p_dis_usd) / sum(f.p_dis_mwh);
  $("days-note").textContent = `Over ${bb.fleet.perfect.filter((v) => v != null).length} days batteries earned ${fmtPct(tot(f.actual) / tot(f.perfect))} of what a perfect battery would have on energy. ` +
    `They charged at an average ${fmtPrice(pc)}/MWh (a perfect battery: ${fmtPrice(ppc)}/MWh) and discharged at ${fmtPrice(pd)}/MWh (perfect: ${fmtPrice(ppd)}/MWh)` +
    (pc > ppc && pd < ppd ? `: they bought ${pc - ppc > ppd - pd ? "well" : "a little"} too high and sold ${ppd - pd > pc - ppc ? "well" : "a little"} below the peak.` : ".");
}

const VIEW_KEYS = { date: "day", win: "win", side: "side", tb: "tb", pdc: "pdc" };
function saveView() { window.CX.writeHash({ ...window.CX.readHash(), day: null, ...Object.fromEntries(Object.entries(VIEW_KEYS).map(([k, sk]) => [k, S[sk]])) }); }
// links from before the shared day picker carry the day as day
function loadView() { const v = window.CX.readHash(); if (v.day && !v.date) v.date = v.day; Object.entries(VIEW_KEYS).forEach(([k, sk]) => { if (v[k] != null) S[sk] = v[k]; }); }
// d: a picker day, or any day of the series (a chart click); the picker settles it on a listed day
function setDay(d) { S.day = S.picker.set(d); drawAll(); saveView(); }

function drawAll() { ["offer-note", "bid-note", "head-note"].forEach((id) => { $(id).textContent = winLabel(); }); drawFlow(); drawPdc(); drawSoc(); drawOffers(); drawBids(); drawHeadroom(); drawDays(); }

async function boot() {
  [S.B, S.H, S.D, S.BB] = await Promise.all([tryJSON("data/storage/series.json.gz"), tryJSON("data/hourly_context_60d.json.gz"), tryJSON("data/dam_hubs.json.gz"), tryJSON("data/storage/bench.json.gz")]);
  if (!S.B || !S.B.dates.length) { $("status").textContent = "No battery data yet. It is built by the data update workflow."; return; }
  // the series file starts before RTC+B; keep the days with batteries on the single-curve model
  const first = S.B.dates.findIndex((_, i) => (S.B.fleet.dis0[i] || []).some((v) => v != null));
  if (first > 0) {
    const cut = (a) => a.slice(first);
    S.B.dates = cut(S.B.dates);
    Object.keys(S.B.fleet).forEach((k) => { S.B.fleet[k] = cut(S.B.fleet[k]); });
    ["chg_ge", "dis_le"].forEach((k) => Object.keys(S.B[k]).forEach((p) => { S.B[k][p] = cut(S.B[k][p]); }));
    S.B.n_units = cut(S.B.n_units);
    if (S.B.n_online) S.B.n_online = cut(S.B.n_online);
  }
  const dates = CX.fromStart(S.B.dates);    // the picker's days; the charts keep every day
  $("status").textContent = `Battery offers and dispatch ${dates[0]} to ${dates.at(-1)} · ${S.B.n_online ? `${S.B.n_online.at(-1)} batteries online on the last day, of ${S.B.n_units.at(-1)} in ERCOT's dispatch file` : `${S.B.n_units.at(-1)} batteries on the last day`}`;
  loadView();
  if (!["1", "7", "30", "all"].includes(S.win)) S.win = "1";
  if (!["chg", "dis"].includes(S.side)) S.side = "chg";
  if (!["rt", "da"].includes(S.tb)) S.tb = "rt";
  if (!["rt", "da"].includes(S.pdc)) S.pdc = "da";
  S.picker = CX.dayPicker("bday", { days: dates, main: true, value: dates.includes(S.day) ? S.day : await CX.latest60(), onChange: setDay });
  S.day = S.picker.get();
  setSeg("bwin", S.win);
  bindSeg("bwin", "win", drawAll);
  bindSeg("bside", "side", drawBids);
  setSeg("tbm", S.tb);
  bindSeg("tbm", "tb", drawDays);
  setSeg("pdcm", S.pdc);
  bindSeg("pdcm", "pdc", drawPdc);
  drawAll();
  window.CX.init();
  saveView();
  let t, lastW = 0;
  new ResizeObserver((e) => { const w = Math.round(e[0].contentRect.width); if (w === lastW) return; lastW = w; clearTimeout(t); t = setTimeout(drawAll, 120); }).observe(document.querySelector("main"));
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", drawAll);
  $("head-panel").addEventListener("toggle", drawHeadroom);
}
boot();
})();
