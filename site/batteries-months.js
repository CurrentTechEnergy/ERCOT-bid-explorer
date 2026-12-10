/* Batteries, by month: the fleet's performance averaged month by month, as Renewables' Across the
   years does for wind and solar. Revenue per kW-month (energy and day-ahead AS), the share of the
   spread on offer that the fleet captured and of a perfect battery's revenue, the prices it charged
   and discharged at, and how hard it worked. Reads data/storage/bench.json.gz
   (pipeline/battery_bench.py), summed by month here; starts Dec 2025 (no battery data before RTC+B). */
(() => {
"use strict";

const { tryJSON, showTip, hideTip, setCSV, css, axisFmt, fmtKind } = window.CX;
const $ = (id) => document.getElementById(id);
const fmtPct = d3.format(".0%"), fmtPrice = (v) => (v == null || isNaN(v) ? "–" : d3.format("$,.2f")(v));
const fmtKw = (v) => (v == null || isNaN(v) ? "–" : `${d3.format("$,.2f")(v)}/kW-month`);
const DAYS_PER_MONTH = 30.4;
const S = { BB: null, M: null };

function emptyMsg(el, msg) { el.innerHTML = `<p class="empty">${msg}</p>`; }
function staticLegend(el, list) {
  el.innerHTML = list.filter((s) => !s.hide).map((s) => `<span><span class="sw" style="background:var(${s.color});${s.dash || s.faint ? "opacity:.55" : ""}"></span>${s.label}</span>`).join("");
}

// {keys: ["2025-12", ...], days: [priced days], full: [days in the month], f: {field: [month sum]}}
// a month's sums cover only its priced days; per-day and per-month figures divide by those
function months(bb) {
  const keys = [], at = new Map(), f = {}, days = [];
  const fields = Object.keys(bb.fleet);
  fields.forEach((k) => { f[k] = []; });
  bb.dates.forEach((d, i) => {
    if (bb.fleet.actual[i] == null) return;
    const m = d.slice(0, 7);
    if (!at.has(m)) { at.set(m, keys.length); keys.push(m); days.push(0); fields.forEach((k) => f[k].push(null)); }
    const j = at.get(m);
    days[j] += 1;
    fields.forEach((k) => { const v = bb.fleet[k][i]; if (v != null) f[k][j] = (f[k][j] || 0) + v; });
  });
  const full = keys.map((m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate());
  return { keys, days, full, f };
}
const div = (a, b) => a.map((v, i) => (v == null || !(b[i] > 0) ? null : v / b[i]));

// lines (series) over stacked bars (opts.bars) by month; values past opts.yMax / yMin run off the
// chart and keep their real value in the tooltip
function monthChart(el, series, opts) {
  const M = S.M, dates = M.keys.map((m) => new Date(m + "-15T12:00:00")), bars = opts.bars || [];
  const w = Math.max(280, el.clientWidth || 600), H = opts.H || 200, m = { t: 18, r: 14, b: 26, l: 60 };
  const half = 15 * 864e5;
  const x = d3.scaleTime().domain([new Date(+dates[0] - half), new Date(+dates.at(-1) + half)]).range([m.l, w - m.r]);
  const tops = dates.map((_, i) => d3.sum(bars, (b) => Math.max(0, b.values[i] || 0)));
  const all = series.filter((s) => !s.hide).flatMap((s) => s.values).concat(bars.length ? tops : []).filter((v) => v != null);
  if (!all.length) return emptyMsg(el, "No data.");
  const lo = Math.min(0, opts.yMin != null ? Math.max(opts.yMin, d3.min(all)) : d3.min(all));
  const y = d3.scaleLinear().domain([lo, opts.yMax != null ? Math.min(opts.yMax, d3.max(all)) : d3.max(all)]).nice().range([H - m.b, m.t]);
  const svg = d3.create("svg").attr("viewBox", `0 0 ${w} ${H}`);
  svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(w - m.l - m.r)).tickFormat(""));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(axisFmt(d3.axisLeft(y), 5, fmtKind(opts.yFmt)).tickSizeOuter(0));
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`).call(d3.axisBottom(x).tickValues(dates.filter((_, i) => w >= 560 || i % 3 === 0)).tickFormat(d3.timeFormat("%b %y")).tickSizeOuter(0));
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", 10).text(opts.title);
  if (y.domain()[0] < 0) svg.append("line").attr("class", "zero").attr("x1", m.l).attr("x2", w - m.r).attr("y1", y(0)).attr("y2", y(0));
  const bw = Math.max(2, ((w - m.l - m.r) / dates.length) * 0.7);
  bars.forEach((b, j) => dates.forEach((d, i) => {
    const v = b.values[i];
    if (v == null || v <= 0) return;
    const base = d3.sum(bars.slice(0, j), (o) => Math.max(0, o.values[i] || 0));
    const y0 = y(Math.min(base, y.domain()[1])), y1 = y(Math.min(base + v, y.domain()[1]));
    svg.append("rect").attr("x", x(d) - bw / 2).attr("width", bw).attr("y", y1).attr("height", Math.max(0, y0 - y1)).attr("fill", css(b.color))
      .attr("opacity", M.days[i] < M.full[i] ? 0.55 : 1);
  }));
  const clamp = (v) => (v == null ? null : Math.max(y.domain()[0], Math.min(y.domain()[1], v)));
  series.filter((s) => !s.hide).forEach((s) => {
    svg.append("path").attr("fill", "none").attr("stroke", css(s.color)).attr("stroke-width", s.width || 2).attr("stroke-dasharray", s.dash || null)
      .attr("d", d3.line().defined((v) => v != null).x((_, i) => x(dates[i])).y((v) => y(clamp(v)))(s.values));
    svg.append("g").selectAll("circle").data(s.values.map((v, i) => [v, i]).filter(([v]) => v != null)).join("circle")
      .attr("cx", ([, i]) => x(dates[i])).attr("cy", ([v]) => y(clamp(v))).attr("r", 2.5).attr("fill", css(s.color));
  });
  const shown = bars.concat(series), tf = opts.tipFmt || d3.format(",.1f"), fmtM = d3.timeFormat("%B %Y");
  const cross = svg.append("line").attr("class", "crosshair").attr("y1", m.t).attr("y2", H - m.b).style("display", "none");
  svg.append("rect").attr("x", m.l).attr("y", m.t).attr("width", w - m.l - m.r).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("pointermove", (ev) => {
      const t = x.invert(d3.pointer(ev)[0]), i = d3.minIndex(dates, (d) => Math.abs(d - t));
      cross.style("display", null).attr("x1", x(dates[i])).attr("x2", x(dates[i]));
      const part = M.days[i] < M.full[i] ? ` <span class="muted">(${M.days[i]} of ${M.full[i]} days)</span>` : "";
      showTip(ev, `<h4>${fmtM(dates[i])}${part}</h4><table>` + shown.filter((s) => s.values[i] != null).map((s) =>
        `<tr><td><span class="sw" style="background:var(${s.color})"></span></td><td>${s.label}</td><td class="n">${(s.fmt || tf)(s.values[i])}</td></tr>`).join("") + "</table>");
    })
    .on("pointerleave", () => { cross.style("display", "none"); hideTip(); });
  el.replaceChildren(svg.node());
  setCSV(el, ["month", "days", ...shown.map((s) => s.label)], M.keys.map((k, i) => [k, M.days[i], ...shown.map((s) => s.values[i])]), opts.csvTitle || opts.title);
}

function draw() {
  const ids = ["mo-rev", "mo-capture", "mo-price", "mo-use"];
  if (!S.M || !S.M.keys.length) { ids.forEach((id) => emptyMsg($(id), "No benchmark yet. It is built by the data update workflow.")); return; }
  const { f, days } = S.M;
  const mwAvg = div(f.mw, days);          // the month's average priced MW
  const perKw = (a) => a.map((v, i) => (v == null || !(mwAvg[i] > 0) ? null : (v / (mwAvg[i] * 1000)) * (DAYS_PER_MONTH / days[i])));
  const rev = [
    { label: "Energy (two-settlement)", color: "--c7", values: perKw(f.actual), fmt: fmtKw },
    { label: "Day-ahead AS", color: "--as", values: perKw(f.dam_as), fmt: fmtKw },
  ];
  const revLines = [
    { label: "Perfect battery, energy", color: "--ink-2", width: 1.4, dash: "4 3", values: perKw(f.perfect), fmt: fmtKw },
    { label: "Fleet size", color: "--c-other", hide: true, values: div(f.mw, days).map((v) => (v == null ? null : v / 1000)), fmt: (v) => `${d3.format(",.1f")(v)} GW` },
  ];
  staticLegend($("mo-rev-legend"), rev.concat(revLines));
  monthChart($("mo-rev"), revLines, { bars: rev, title: "Revenue, $/kW-month (scaled to 30.4 days)", yFmt: d3.format("$,.1f"), tipFmt: fmtKw, H: 210 });

  const hasTb = !!(f.tb_usd_rt && f.tb_usd_rt.some((v) => v != null));
  const cap = [
    { label: "Real-time spread captured", color: "--c7", values: hasTb ? div(f.actual, f.tb_usd_rt) : [], fmt: fmtPct },
    { label: "Day-ahead spread captured", color: "--c7-soft", values: hasTb ? div(f.actual, f.tb_usd_da) : [], fmt: fmtPct },
    { label: "Share of the perfect battery", color: "--c3", values: div(f.actual, f.perfect), fmt: fmtPct },
  ].filter((s) => s.values.length);
  staticLegend($("mo-capture-legend"), cap);
  monthChart($("mo-capture"), cap, { title: "Capture rate: energy revenue ÷ what was on offer", yFmt: d3.format(".0%"), tipFmt: fmtPct, yMin: -0.2, yMax: 1.2 });

  const chg = div(f.chg_usd, f.chg_mwh), dis = div(f.dis_usd, f.dis_mwh);
  const price = [
    { label: "Charged at", color: "--c1", values: chg, fmt: fmtPrice },
    { label: "Discharged at", color: "--c7", values: dis, fmt: fmtPrice },
    { label: "Perfect battery charged at", color: "--c1", dash: "4 3", width: 1.2, values: div(f.p_chg_usd, f.p_chg_mwh), fmt: fmtPrice },
    { label: "Perfect battery discharged at", color: "--c7", dash: "4 3", width: 1.2, values: div(f.p_dis_usd, f.p_dis_mwh), fmt: fmtPrice },
    { label: "Spread earned", color: "--ink-2", hide: true, values: dis.map((v, i) => (v == null || chg[i] == null ? null : v - chg[i])), fmt: fmtPrice },
  ];
  staticLegend($("mo-price-legend"), price);
  monthChart($("mo-price"), price, { title: "Price paid to charge and earned discharging, $/MWh (real-time, at the node)", yFmt: d3.format("$,.0f"), tipFmt: fmtPrice, H: 210 });

  const fmtC = d3.format(".2f");
  const use = [
    { label: "Full cycles a day", color: "--c7", values: div(f.dis_mwh, f.mwh), fmt: fmtC },
    { label: "Discharged ÷ charged", color: "--c3", values: div(f.dis_mwh, f.chg_mwh), fmt: fmtPct },
  ];
  staticLegend($("mo-use-legend"), use);
  monthChart($("mo-use"), use, { title: "Full cycles a day; MWh out ÷ MWh in", yFmt: d3.format(".1f"), H: 180 });

  // the summary: the latest full month against the months before
  const n = S.M.keys.length, last = d3.range(n).reverse().find((i) => days[i] >= S.M.full[i] - 1) ?? n - 1;
  const fm = d3.timeFormat("%B %Y")(new Date(S.M.keys[last] + "-15T12:00:00"));
  const kw = (perKw(f.actual)[last] || 0) + (perKw(f.dam_as)[last] || 0), asShare = (perKw(f.dam_as)[last] || 0) / kw;
  const capNow = hasTb ? div(f.actual, f.tb_usd_rt)[last] : null;
  $("mo-note").textContent = `In ${fm} the fleet (${d3.format(",.1f")(mwAvg[last] / 1000)} GW) earned ${fmtKw(kw)}, ${fmtPct(asShare)} of it from day-ahead AS` +
    (capNow != null ? `, and captured ${fmtPct(capNow)} of the real-time top-bottom spread on offer at its nodes` : "") +
    `. It charged at ${fmtPrice(chg[last])}/MWh and discharged at ${fmtPrice(dis[last])}/MWh.`;
}

async function boot() {
  S.BB = await tryJSON("data/storage/bench.json.gz");
  S.M = S.BB ? months(S.BB) : null;
  draw();
  let t, lastW = 0;
  new ResizeObserver((e) => { const w = Math.round(e[0].contentRect.width); if (w === lastW) return; lastW = w; clearTimeout(t); t = setTimeout(draw, 120); }).observe(document.querySelector("main"));
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", draw);
}
boot();
})();
