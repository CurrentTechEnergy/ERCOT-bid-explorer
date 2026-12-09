/* Unit page, capacity factor: output over installed capacity by month across the 60-day days, with
   hours online and how hard the unit ran while online (thermal), and the uncurtailed capacity factor
   (wind and solar). Capacity is the unit's ERCOT CDR rating (unit_index cap_mw, pipeline/unit_index.py),
   else the 95th percentile of its daily highest HSL (econ hsl). Reads the unit's econ file (already
   loaded by unit.js as window.UNIT.econ), the unit index, and for wind and solar
   data/curtail_nodes.json.gz (available and curtailed energy over the period). */
(() => {
"use strict";

const { tryJSON, showTip, hideTip, setCSV, css, axisFmt, fmtKind } = window.CX;
const $ = (id) => document.getElementById(id);
const fmtPct = d3.format(".0%"), fmt0 = d3.format(",.0f");
const THERMAL = new Set(["nuclear", "coal", "combined_cycle", "gas_steam", "combustion_turbine"]);
const S = { ui: undefined, curt: undefined };

const pct = (v) => (v == null || !isFinite(v) ? "–" : fmtPct(v));
const pct1 = (v) => (v == null || !isFinite(v) ? "–" : d3.format(".1%")(v));

function months(U, u) {
  const D = U.econ.dates, ch = U.econ.cheap_h || [], by = new Map();
  D.forEach((d, i) => {
    if (u.mwh[i] == null) return;
    const m = d.slice(0, 7), a = by.get(m) || { m, days: 0, mwh: 0, on: 0, mc: 0, ch: 0, onc: 0 };
    a.days++; a.mwh += u.mwh[i] || 0; a.on += (u.hours_on && u.hours_on[i]) || 0;
    if (ch[i]) { a.ch += ch[i]; a.mc += (u.mwh_cheap && u.mwh_cheap[i]) || 0; a.onc += (u.hours_on_cheap && u.hours_on_cheap[i]) || 0; }
    by.set(m, a);
  });
  return [...by.values()];
}

function chart(el, rows, cap, thermal) {
  const w = Math.max(280, el.clientWidth || 600), H = 200, m = { t: 18, r: 14, b: 26, l: 48 };
  const x = d3.scaleBand().domain(rows.map((r) => r.m)).range([m.l, w - m.r]).padding(0.25);
  const cf = (r) => r.mwh / (cap * 24 * r.days), on = (r) => r.on / (24 * r.days);
  const top = Math.max(1, d3.max(rows, (r) => Math.max(cf(r), thermal ? on(r) : 0)) || 1);
  const y = d3.scaleLinear().domain([0, Math.min(1.2, top)]).nice().range([H - m.b, m.t]);
  const svg = d3.create("svg").attr("viewBox", `0 0 ${w} ${H}`);
  svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(w - m.l - m.r)).tickFormat(""));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(axisFmt(d3.axisLeft(y), 5, fmtKind(d3.format(".0%"))).tickSizeOuter(0));
  const lab = (k) => d3.timeFormat(w < 560 ? "%b" : "%b %y")(new Date(k + "-15T12:00:00"));
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`).call(d3.axisBottom(x).tickFormat(lab).tickSizeOuter(0));
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", 10).text(`Capacity factor each month${thermal ? "; line: share of hours online" : ""}`);
  svg.selectAll("rect.b").data(rows).join("rect").attr("x", (r) => x(r.m)).attr("width", x.bandwidth())
    .attr("y", (r) => y(Math.min(y.domain()[1], cf(r)))).attr("height", (r) => y(0) - y(Math.min(y.domain()[1], cf(r)))).attr("fill", css("--c1"));
  if (thermal) svg.append("path").attr("fill", "none").attr("stroke", css("--c2")).attr("stroke-width", 2)
    .attr("d", d3.line().x((r) => x(r.m) + x.bandwidth() / 2).y((r) => y(on(r)))(rows));
  svg.selectAll("rect.h").data(rows).join("rect").attr("x", (r) => x(r.m)).attr("width", x.bandwidth()).attr("y", m.t).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("pointermove", (ev, r) => showTip(ev, `<h4>${d3.timeFormat("%B %Y")(new Date(r.m + "-15T12:00:00"))}</h4><table>` +
      `<tr><td><span class="sw" style="background:var(--c1)"></span></td><td>Capacity factor</td><td class="n">${pct(cf(r))}</td></tr>` +
      (thermal ? `<tr><td><span class="sw" style="background:var(--c2)"></span></td><td>Hours online</td><td class="n">${pct(on(r))}</td></tr>` +
        `<tr><td></td><td>While online</td><td class="n">${pct(r.on ? r.mwh / (cap * r.on) : null)}</td></tr>` +
        (r.ch ? `<tr><td></td><td>Cheap hours: capacity factor</td><td class="n">${pct(r.mc / (cap * r.ch))}</td></tr><tr><td></td><td>Cheap hours: online</td><td class="n">${pct(r.onc / r.ch)}</td></tr>` : "") : "") +
      `<tr><td></td><td>Days with data</td><td class="n">${r.days}</td></tr></table>`))
    .on("pointerleave", hideTip);
  el.replaceChildren(svg.node());
  setCSV(el, ["month", "days", "mwh", "capacity_mw", "capacity_factor", "hours_online_share", "cf_while_online", "cheap_hours", "cf_cheap", "online_cheap"],
    rows.map((r) => [r.m, r.days, Math.round(r.mwh), cap, cf(r), thermal ? on(r) : null, thermal && r.on ? r.mwh / (cap * r.on) : null, r.ch || null, r.ch ? r.mc / (cap * r.ch) : null, r.ch ? r.onc / r.ch : null]), "Capacity factor by month");
}

async function draw() {
  const U = window.UNIT, box = $("cf-panel");
  if (!U) return;
  const u = U.econ && U.econ.units && U.econ.units[U.name], renew = U.tech === "wind" || U.tech === "solar", thermal = THERMAL.has(U.tech);
  if (!u || !(renew || thermal)) { box.hidden = true; return; }
  if (S.ui === undefined) S.ui = await window.CX.unitIndex();
  if (renew && S.curt === undefined) S.curt = await tryJSON("data/curtail_nodes.json.gz");
  if (window.UNIT !== U) return;
  const ix = (S.ui || []).find((r) => r.unit === U.name), cdr = ix && ix.cap_mw, cap = cdr || u.hsl;
  const rows = months(U, u);
  box.hidden = !cap || !rows.length;
  if (box.hidden) return;
  const all = rows.reduce((a, r) => ({ days: a.days + r.days, mwh: a.mwh + r.mwh, on: a.on + r.on, mc: a.mc + r.mc, ch: a.ch + r.ch, onc: a.onc + r.onc }), { days: 0, mwh: 0, on: 0, mc: 0, ch: 0, onc: 0 });
  const D = U.econ.dates, fd = (d) => d3.timeFormat("%b %-d, %Y")(new Date(d + "T12:00:00"));
  const capTxt = `${fmt0(cap)} MW ${cdr ? "installed (ERCOT CDR)" : "(its 95th-percentile daily highest HSL; ERCOT's capacity report has no rating for it)"}`;
  let lead = `From ${fd(D[0])} to ${fd(D.at(-1))} it produced at ${(renew ? pct1 : pct)(all.mwh / (cap * 24 * all.days))} of its ${capTxt}`;
  if (thermal) {
    lead += `. It was online ${pct(all.on / (24 * all.days))} of the hours and ran at ${pct(all.on ? all.mwh / (cap * all.on) : null)} of capacity while online.`;
    if (all.ch) lead += ` In the ${fmt0(all.ch)} cheap hours (day-ahead system lambda at or below $10/MWh) it was online ${pct(all.onc / all.ch)} of the time, at ${pct(all.onc ? all.mc / (cap * all.onc) : null)} of capacity while on.`;
  } else {
    const n = S.curt && S.curt.units ? S.curt.units.find((r) => r[0] === U.name) : null;
    // curtailed MWh over the same days (curtail_nodes covers the econ window), added to what it produced
    lead += n && n[3] != null
      ? `. ${fmt0(n[3])} MWh was curtailed over the same period; if added back in, the unit could have produced at a ${pct1((all.mwh + n[3]) / (cap * 24 * all.days))} capacity factor.`
      : ".";
  }
  $("cf-lead").textContent = lead;
  chart($("cf-chart"), rows, cap, thermal);
}
window.addEventListener("unitchange", draw);
})();
