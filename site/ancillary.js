/* Ancillary services: offer curves for one hour (data/as/{date}.json.gz), and who holds each service,
   prices and pay across days (data/as.json.gz).  Both are built by pipeline/ancillary.py; the page
   only adds up and draws what the files hold. */
(() => {
const CX = window.CX;
const { tryJSON, showTip, hideTip, setCSV, css, esc } = CX;
const $ = (id) => document.getElementById(id);
const S = { P: null, D: null, day: null, hour: "13", mkt: "da", svc: "rrs", xr: "low", mode: "lines", axes: "price_x",
  hsvc: "all", win: "all", hidden: new Set(), picker: null };
const RTCB = "2025-12";                           // first month with real-time AS
const HOURS = d3.range(1, 25);
const SVC = { regup: "Reg Up", regdn: "Reg Down", rrs: "RRS", ecrs: "ECRS", nspin: "Non-Spin" };
const WIN = { all: "all hours", cheap: "cheap hours", top4: "each day's 4 priciest hours" };
const MKT = { da: "Day-ahead", rt: "Real time" };
// stacking order from the bottom: the fossil units that must be online to sell, then the rest
const TECH = [
  { id: "coal", label: "Coal & lignite", color: "--c8" },
  { id: "gas_steam", label: "Gas steam", color: "--c6" },
  { id: "combined_cycle", label: "Combined cycle", color: "--c1" },
  { id: "combustion_turbine", label: "Combustion turbine and recip", color: "--c2" },
  { id: "storage", keys: ["storage", "storage_hydro"], label: "Batteries", color: "--c7" },
  { id: "load", label: "Load resources", color: "--as-load" },
  { id: "other", keys: ["hydro", "other", "nuclear", "wind", "solar"], label: "Hydro and other", color: "--c-other" },
  { id: "as_only", label: "No resource behind it (AS-only)", color: "--as-only" },
].map((t) => ({ keys: [t.id], ...t }));
const FOSSIL = TECH.slice(0, 3);
const GROUPS = [                                  // for the by-hour lines, where eight techs would tangle
  { id: "fossil", keys: ["coal", "gas_steam", "combined_cycle"], label: "Coal, gas steam and combined cycle", color: "--thermal" },
  { id: "ct", keys: ["combustion_turbine"], label: "Combustion turbine and recip", color: "--c2" },
  { id: "storage", keys: ["storage"], label: "Batteries", color: "--c7" },
  { id: "load", keys: ["load"], label: "Load resources", color: "--as-load" },
];

const gw = (mw, n = 2) => (mw == null ? "–" : d3.format(`,.${n}f`)(mw / 1000));
const usd = (v) => (v == null ? "–" : (v < 0 ? "−$" : "$") + d3.format(",.2f")(Math.abs(v)));
const usd0 = (v) => (v < 0 ? "−$" : "$") + d3.format(",")(Math.abs(v));
const money = (v) => (v == null ? "–" : (v < 0 ? "−$" : "$") + (Math.abs(v) >= 1e6 ? d3.format(",.1f")(Math.abs(v) / 1e6) + "M" : d3.format(",.0f")(Math.abs(v) / 1e3) + "k"));
const monthLabel = (m) => `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+m.slice(5) - 1]} ${m.slice(0, 4)}`;
const width = (el) => Math.max(280, el.clientWidth || 640);
const empty = (el, msg) => { el.innerHTML = `<p class="empty">${esc(msg)}</p>`; };
const services = () => (S.hsvc === "all" ? S.P.services : [S.hsvc]);
const svcName = () => (S.hsvc === "all" ? "all services" : SVC[S.hsvc]);
// adds the keys that have a value; null only when none has
const add = (vals) => { const v = vals.filter((x) => x != null); return v.length ? d3.sum(v) : null; };

function frame(el, W, H, m) {
  el.innerHTML = "";
  const svg = d3.select(el).append("svg").attr("viewBox", `0 0 ${W} ${H}`);
  return { svg, g: svg.append("g").attr("transform", `translate(${m.l},${m.t})`), w: W - m.l - m.r, h: H - m.t - m.b };
}
function yAxis(g, y, w, fmt, vals) {
  const set = (a) => (vals ? a.tickValues(vals) : a.ticks(5));
  g.append("g").attr("class", "gridline").call(set(d3.axisLeft(y)).tickSize(-w).tickFormat(""));
  g.append("g").attr("class", "axis").call(set(d3.axisLeft(y)).tickFormat(fmt).tickSizeOuter(0));
}
const titles = (svg, m, H, y, x) => {
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", 11).text(y);
  if (x) svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", H - 4).text(x);
};
const row = (color, k, v, dash) => `<tr><td>${color ? `<span class="sw" style="background:${color}${dash ? ";opacity:.5" : ""}"></span> ` : ""}${esc(k)}</td><td class="n">${v}</td></tr>`;
const table = (rows) => `<table>${rows.join("")}</table>`;
const swatches = (id, items) => { $(id).className = "legend legend-static"; $(id).innerHTML = items.map(([c, t, k]) => `<span>${k === "line" || k === "dash" ? `<span style="width:16px;border-top:2px ${k === "dash" ? "dashed" : "solid"} ${c}"></span>` : `<span class="sw" style="background:${c}${k === "light" ? ";opacity:.45" : ""}"></span>`}${esc(t)}</span>`).join(""); };
// month ticks: Januaries when the span is years, else every month that fits
function monthTicks(months, w) {
  if (months.length > 24) return months.filter((m) => m.endsWith("-01"));
  const step = Math.ceil(months.length / Math.max(2, Math.floor(w / 62)));
  return months.filter((_, i) => i % step === 0);
}
const monthTick = (months) => (m) => (months.length > 24 ? m.slice(0, 4) : `${monthLabel(m).slice(0, 3)} ${m.slice(2, 4)}`);

// ------------------------------------------------------------- one hour ---
const LOG_TICKS = [0, 1, 5, 25, 100, 500, 2000, 5000];
function priceDomain(p) {
  if (S.xr === "full") return [0, 5000];
  if (S.xr === "mid") return [0, 100];
  return [0, Math.max(25, Math.ceil((p || 0) * 1.25 / 5) * 5)];
}
function hourOffers() {
  const D = S.D, h = +S.hour - 1, by = D?.offers?.[S.mkt]?.[S.svc] || {}, aw = D?.award || {};
  const G = D?.grid || [], price = D?.mcpc?.[S.mkt]?.[S.svc]?.[h] ?? null;
  const at = price == null ? -1 : d3.bisectRight(G, price + 1e-9) - 1;
  const sold = (m, t) => add(t.keys.map((k) => aw[m]?.[S.svc]?.[k]?.[h]));
  return { price, G, rows: TECH.map((t) => {
    const ks = t.keys.filter((k) => by[k]?.[h]);
    const v = ks.length ? G.map((_, i) => d3.sum(ks, (k) => by[k][h][i])) : null;
    return { t, v, all: v ? v.at(-1) : null, at: v && at >= 0 ? v[at] : null, da: sold("da", t), rt: sold("rt", t) };
  }) };
}
function drawOffers() {
  const el = $("offers-chart"), D = S.D, name = SVC[S.svc];
  $("ahour-out").textContent = `HE ${S.hour}`;
  $("offers-h").textContent = S.day ? `${name}, ${MKT[S.mkt].toLowerCase()} · ${CX.dayLabel(S.day)}, HE ${S.hour}` : "";
  $("offers-legend").innerHTML = ""; $("offers-table").innerHTML = ""; $("offers-note").textContent = "";
  if (!D) return empty(el, "No AS offers for this day yet. They arrive with the 60-day data.");
  const { price, G, rows } = hourOffers(), have = rows.filter((r) => r.v && r.all > 0);
  if (!have.length) return empty(el, `No ${name} offers ${S.mkt === "da" ? "day-ahead" : "in real time"} in this hour.`);
  $("offers-legend").innerHTML = have.map((r) => `<button type="button" data-id="${r.t.id}" aria-pressed="${!S.hidden.has(r.t.id)}"><span class="sw" style="background:var(${r.t.color})"></span>${esc(r.t.label)}</button>`).join("");
  drawCurves(el, G, have.filter((r) => !S.hidden.has(r.t.id)), price);
  offersTable(rows, price);
  const n = D.n || {}, part = (id, what) => (n[id] ? `${d3.format(",")(n[id][0])} of ${d3.format(",")(n[id][1])} ${what}` : null);
  const who = [part("storage", "batteries"), part("combined_cycle", "combined-cycle trains"), part("combustion_turbine", "combustion turbines and recips")].filter(Boolean);
  $("offers-note").textContent = (who.length ? `Day-ahead on this day, ${who.join(", ")} offered at least one service. ` : "") +
    (S.mkt === "rt" && S.svc === "rrs" && D.rrs_reported === false ? "ERCOT's file for this day has no RRS capability, so the cap is estimated (a battery's full range, 20% of an online thermal unit's maximum), which probably makes batteries look larger than they were." : "");
}
function drawCurves(el, G, rows, price) {
  const flip = S.axes === "price_y", W = width(el), H = Math.round(flip ? Math.max(340, Math.min(500, W * 0.5)) : Math.max(300, Math.min(430, W * 0.42)));
  const m = { l: 56, r: 16, t: 20, b: 36 };
  if (!rows.length) return empty(el, "Every technology is switched off in the legend.");
  const { svg, g, w, h } = frame(el, W, H, m), dom = priceDomain(price);
  const idx = d3.range(G.length).filter((i) => G[i] <= dom[1]);
  const total = idx.map((i) => d3.sum(rows, (r) => r.v[i]));
  const top = S.mode === "stack" ? total.at(-1) : d3.max(rows, (r) => r.v[idx.at(-1)]);
  const p = (S.xr === "full" ? d3.scaleSymlog().constant(1) : d3.scaleLinear()).domain(dom).range(flip ? [h, 0] : [0, w]);
  const v = d3.scaleLinear().domain([0, top || 1]).nice().range(flip ? [0, w] : [h, 0]);
  const pv = S.xr === "full" ? LOG_TICKS : p.ticks(flip ? 7 : W < 520 ? 5 : 9), gwf = CX.tickFormat ? CX.tickFormat(v.ticks(5).map((x) => x / 1000)) : d3.format(".1f"), fv = (x) => gwf(x / 1000);
  if (flip) {
    yAxis(g, p, w, usd0, pv);
    g.append("g").attr("class", "axis").attr("transform", `translate(0,${h})`).call(d3.axisBottom(v).ticks(6).tickFormat(fv).tickSizeOuter(0));
    titles(svg, m, H, "Offer price, $/MW per hour", "GW offered at or below price");
  } else {
    yAxis(g, v, w, fv);
    g.append("g").attr("class", "axis").attr("transform", `translate(0,${h})`).call(d3.axisBottom(p).tickValues(pv).tickFormat(usd0).tickSizeOuter(0));
    titles(svg, m, H, "GW offered at or below price", "Offer price, $/MW per hour");
  }
  // the curves are steps: MW holds from one grid price to the next, and on to the edge of the chart
  const xs = [...idx.map((i) => G[i]), dom[1]], ext = (a) => [...a, a.at(-1)];
  const curve = flip ? d3.curveStepBefore : d3.curveStepAfter;
  if (S.mode === "stack") {
    let base = xs.map(() => 0);
    rows.forEach((r) => {
      const a = ext(idx.map((i) => r.v[i])), b0 = base, b1 = base.map((q, j) => q + a[j]);
      const ar = flip ? d3.area().y((_, j) => p(xs[j])).x0((_, j) => v(b0[j])).x1((_, j) => v(b1[j])) : d3.area().x((_, j) => p(xs[j])).y0((_, j) => v(b0[j])).y1((_, j) => v(b1[j]));
      g.append("path").attr("d", ar.curve(curve)(xs)).attr("fill", css(r.t.color));
      base = b1;
    });
  } else rows.forEach((r) => {
    const a = ext(idx.map((i) => r.v[i]));
    const ln = flip ? d3.line().x((_, j) => v(a[j])).y((_, j) => p(xs[j])) : d3.line().x((_, j) => p(xs[j])).y((_, j) => v(a[j]));
    g.append("path").attr("d", ln.curve(curve)(xs)).attr("fill", "none").attr("stroke", css(r.t.color)).attr("stroke-width", 2).attr("stroke-linejoin", "round");
  });
  if (price != null && price <= dom[1]) {
    const q = p(price), right = !flip && q > w * 0.7;
    g.append("line").attr("class", "price-rule").attr("x1", flip ? 0 : q).attr("x2", flip ? w : q).attr("y1", flip ? q : 0).attr("y2", flip ? q : h);
    g.append("text").attr("class", "dlabel").attr("x", flip ? w - 4 : q + (right ? -6 : 6)).attr("y", flip ? q - 6 : 10).attr("text-anchor", flip || right ? "end" : "start").text(`Cleared ${usd(price)}`);
  }
  const cross = g.append("line").attr("class", "crosshair").attr("visibility", "hidden");
  g.append("rect").attr("width", w).attr("height", h).attr("fill", "transparent")
    .on("pointermove", (ev) => {
      const [mx, my] = d3.pointer(ev), at = Math.max(0, Math.min(dom[1], p.invert(flip ? my : mx))), i = Math.max(0, d3.bisectRight(G, at) - 1), q = p(at);
      cross.attr("x1", flip ? 0 : q).attr("x2", flip ? w : q).attr("y1", flip ? q : 0).attr("y2", flip ? q : h).attr("visibility", "visible");
      showTip(ev, `<h4>GW offered at ${usd(G[i])} or less</h4>` + table(rows.map((r) => row(css(r.t.color), r.t.label, gw(r.v[i])))));
    })
    .on("pointerleave", () => { cross.attr("visibility", "hidden"); hideTip(); });
  setCSV(el, ["price_usd_mw_h", ...rows.map((r) => `${r.t.id}_mw_at_or_below`)], G.map((x, i) => [x, ...rows.map((r) => r.v[i])]), `AS offers ${S.svc} ${S.mkt} ${S.day} HE${S.hour}`);
}
function offersTable(rows, price) {
  const list = rows.filter((r) => r.all || r.da || r.rt), T = (k) => add(list.map((r) => r[k]));
  const cells = (r) => `<td>${gw(r.all)}</td><td>${gw(r.at)}</td><td>${gw(r.da)}</td><td>${gw(r.rt)}</td>`;
  $("offers-table").innerHTML = `<table class="data"><thead><tr><th>GW, ${esc(SVC[S.svc])}</th><th>Offered at any price</th><th>Offered at or below ${price == null ? "clearing price" : usd(price)}</th><th>Awarded day-ahead</th><th>Awarded real time</th></tr></thead><tbody>` +
    list.map((r) => `<tr><td><span class="sw" style="background:var(${r.t.color})"></span> ${esc(r.t.label)}</td>${cells(r)}</tr>`).join("") +
    `<tr><td>Total</td>${cells({ all: T("all"), at: T("at"), da: T("da"), rt: T("rt") })}</tr></tbody></table>`;
}

// ---------------------------------------------------------- across days ---
// MW a tech holds of the chosen service(s), by month
const heldAt = (mkt, t, j, svcs = services(), win = S.win) => add(svcs.flatMap((s) => t.keys.map((k) => S.P.held[mkt]?.[s]?.[k]?.[win]?.[j])));
function stackBars(el, months, techs, val, tip, csvName, opt = {}) {
  const W = width(el), H = Math.round(Math.max(240, Math.min(340, W * 0.3))), m = { l: 48, r: 10, t: 20, b: 24 };
  const data = months.map((mo) => { const v = techs.map((t) => val(t, mo)); return { mo, v, sum: add(v) }; });
  if (!data.some((d) => d.sum)) return empty(el, "No hours like these in the data yet.");
  const { svg, g, w, h } = frame(el, W, H, m);
  const x = d3.scaleBand().domain(months).range([0, w]).paddingInner(months.length > 24 ? 0.12 : 0.25);
  const y = d3.scaleLinear().domain([0, d3.max(data, (d) => d.sum)]).nice().range([h, 0]);
  yAxis(g, y, w, (v) => v / 1000);
  g.append("g").attr("class", "axis").attr("transform", `translate(0,${h})`).call(d3.axisBottom(x).tickValues(monthTicks(months, w)).tickFormat(monthTick(months)).tickSizeOuter(0));
  titles(svg, m, H, opt.y || "GW, average");
  data.forEach((d) => {
    let b = 0;
    d.v.forEach((v, i) => {
      if (!(v > 0)) return;
      g.append("rect").attr("x", x(d.mo)).attr("width", x.bandwidth()).attr("y", y(b + v)).attr("height", y(b) - y(b + v)).attr("fill", css(techs[i].color));
      b += v;
    });
  });
  if (months.includes(RTCB) && months.length > 24) {
    const q = x(RTCB) - x.step() * x.paddingInner() / 2;
    g.append("line").attr("x1", q).attr("x2", q).attr("y1", -4).attr("y2", h).attr("stroke", css("--ink")).attr("stroke-dasharray", "3 3");
    g.append("text").attr("class", "dlabel").attr("x", q - 5).attr("y", 4).attr("text-anchor", "end").text("RTC+B");
  }
  g.append("rect").attr("width", w).attr("height", h).attr("fill", "transparent")
    .on("pointermove", (ev) => { const i = Math.max(0, Math.min(months.length - 1, Math.floor(d3.pointer(ev)[0] / x.step()))); showTip(ev, tip(data[i], i)); })
    .on("pointerleave", hideTip);
  setCSV(el, ["month", ...techs.map((t) => `${t.id}_mw`)], data.map((d) => [d.mo, ...d.v]), csvName);
}
const heldTip = (techs) => (d) => { const hrs = S.P.hours[S.win][S.P.months.indexOf(d.mo)];
  return `<h4>${monthLabel(d.mo)}</h4>` + table([...techs.map((t, i) => (d.v[i] ? row(css(t.color), t.label, gw(d.v[i]) + " GW") : "")), row(null, "Total", gw(d.sum) + " GW"), row(null, "Hours", d3.format(",")(hrs ?? 0))]); };
function drawHeld() {
  const P = S.P, val = (t, mo) => heldAt("da", t, P.months.indexOf(mo));
  const used = TECH.filter((t) => P.months.some((mo) => val(t, mo) > 0));
  $("held-h").textContent = `${svcName()}, ${WIN[S.win]}`;
  $("held-note").textContent = "Average GW awarded in the day-ahead market, by month. Before December 2025 the data doesn't separate batteries from hydro, so batteries include a little hydro, and AS sold with no resource behind it didn't exist. AS a company arranged for itself is not included." +
    (S.win === "cheap" ? ` Cheap hours have a day-ahead system lambda of $${P.cheap} or less; months with none are blank.` : "");
  swatches("held-legend", used.map((t) => [css(t.color), t.label]));
  stackBars($("held-chart"), P.months, used, val, heldTip(used), `AS held day-ahead ${S.hsvc} ${S.win}`);
}
// average over the months since RTC+B, each weighted by its hours in the window
function sinceRtcb(fn) {
  let n = 0, s = 0;
  S.P.months.forEach((mo, j) => { const hrs = mo >= RTCB ? S.P.hours[S.win][j] : 0; if (!hrs) return; n += hrs; s += hrs * (fn(j) || 0); });
  return n ? s / n : null;
}
// by_hour is a mean over the month's days, so months are weighted by their days
function hourly(get) {
  const d = S.P.pay.days, tot = d3.sum(d);
  return HOURS.map((_, h) => { const v = d.map((n, i) => [n, get(i, h)]).filter((q) => q[1] != null); return v.length && tot ? d3.sum(v, (q) => q[0] * q[1]) / d3.sum(v, (q) => q[0]) : null; });
}
function drawSold() {
  const P = S.P, el = $("sold-svc"), sv = services();
  if (!P.days) { empty(el, "No days since RTC+B yet."); empty($("sold-hour"), "No days since RTC+B yet."); return; }
  $("sold-h").textContent = `${WIN[S.win]}, ${CX.dayLabel(P.from)} to ${CX.dayLabel(P.through)}`;
  const cols = sv.flatMap((s) => ["da", "rt"].map((k) => { const v = TECH.map((t) => sinceRtcb((j) => heldAt(k, t, j, [s]))); return { s, k, v, sum: d3.sum(v) }; }));
  const used = TECH.filter((_, i) => cols.some((c) => c.v[i] > 0));
  swatches("sold-legend", used.map((t) => [css(t.color), t.label]));
  const W = width(el), H = 300, m = { l: 44, r: 8, t: 20, b: 40 }, { svg, g, w, h } = frame(el, W, H, m);
  const x0 = d3.scaleBand().domain(sv).range([0, w]).padding(sv.length > 1 ? 0.18 : 0.5), x1 = d3.scaleBand().domain(["da", "rt"]).range([0, x0.bandwidth()]).padding(0.1);
  const y = d3.scaleLinear().domain([0, d3.max(cols, (c) => c.sum) || 1]).nice().range([h, 0]);
  yAxis(g, y, w, (v) => v / 1000);
  titles(svg, m, H, "GW awarded, average");
  cols.forEach((c) => {
    let b = 0; const x = x0(c.s) + x1(c.k);
    c.v.forEach((v, i) => { if (!(v > 0)) return; g.append("rect").attr("x", x).attr("width", x1.bandwidth()).attr("y", y(b + v)).attr("height", y(b) - y(b + v)).attr("fill", css(TECH[i].color)); b += v; });
    g.append("text").attr("class", "dlabel").attr("x", x + x1.bandwidth() / 2).attr("y", y(b) - 4).attr("text-anchor", "middle").text(gw(b, 1));
    g.append("text").attr("class", "axis-title").attr("x", x + x1.bandwidth() / 2).attr("y", h + 14).attr("text-anchor", "middle").text(c.k.toUpperCase());
    g.append("rect").attr("x", x).attr("width", x1.bandwidth()).attr("y", 0).attr("height", h).attr("fill", "transparent")
      .on("pointermove", (ev) => showTip(ev, `<h4>${SVC[c.s]}, ${MKT[c.k].toLowerCase()}</h4>` + table([...TECH.map((t, i) => (c.v[i] > 0 ? row(css(t.color), t.label, gw(c.v[i]) + " GW") : "")), row(null, "Total", gw(c.sum) + " GW")]))).on("pointerleave", hideTip);
  });
  sv.forEach((s) => g.append("text").attr("class", "dlabel").attr("x", x0(s) + x0.bandwidth() / 2).attr("y", h + 32).attr("text-anchor", "middle").text(SVC[s]));
  setCSV(el, ["service", "market", ...TECH.map((t) => `${t.id}_mw`)], cols.map((c) => [c.s, c.k, ...c.v.map((v) => Math.round(v || 0))]), `AS sold day-ahead and real time ${S.win}`);

  $("sold-svc-h").textContent = `By service, ${WIN[S.win]}`;
  $("sold-hour-h").textContent = `By hour of day, ${svcName()}, every day`;
  swatches("sold-hour-legend", [...GROUPS.map((q) => [css(q.color), q.label, "line"]), [css("--muted"), "Dashed: day-ahead", "dash"]]);
  const lines = GROUPS.flatMap((q) => ["da", "rt"].map((k) => ({ label: `${q.label}, ${MKT[k].toLowerCase()}`, short: `${q.id}_${k}_mw`, color: css(q.color), dash: k === "da",
    v: hourly((i, hh) => add(sv.flatMap((s) => q.keys.map((t) => P.by_hour.held[k]?.[s]?.[t]?.[i]?.[hh])))) }))).filter((l) => d3.max(l.v) > 0);
  lineChart($("sold-hour"), HOURS, lines, { y: "GW awarded, average", x: "Hour ending (Central)", fmt: (v) => v / 1000, val: (v) => gw(v) + " GW", head: (h) => `HE ${h}`, csv: [`AS sold by hour ${S.hsvc}`, "hour_ending"], h: 300 });
}
// lines over an ordered list of keys (hours or months)
function lineChart(el, keys, lines, o) {
  const W = width(el), H = o.h || 260, m = { l: 48, r: 10, t: 20, b: o.x ? 36 : 24 };
  const vals = lines.flatMap((l) => l.v).filter((v) => v != null);
  if (!vals.length) return empty(el, "No hours like these in the data yet.");
  const { svg, g, w, h } = frame(el, W, H, m), num = typeof keys[0] === "number";
  const x = d3.scalePoint().domain(keys).range([4, w - 4]);
  const y = (o.log ? d3.scaleSymlog().constant(1) : d3.scaleLinear()).domain([Math.min(0, d3.min(vals)), d3.max(vals) || 1]);
  if (!o.log) y.nice();
  y.range([h, 0]);
  yAxis(g, y, w, o.fmt, o.log ? [0, 1, 3, 10, 30, 100, 300, 1000, 3000].filter((t) => t <= y.domain()[1]) : null);
  g.append("g").attr("class", "axis").attr("transform", `translate(0,${h})`).call(d3.axisBottom(x).tickValues(num ? keys.filter((k) => (W < 420 ? k % 6 === 0 || k === 1 : k % 3 === 0 || k === 1)) : monthTicks(keys, w)).tickFormat(num ? (k) => k : monthTick(keys)).tickSizeOuter(0));
  titles(svg, m, H, o.y, o.x);
  lines.forEach((l) => {
    g.append("path").attr("d", d3.line().defined((v) => v != null).x((_, i) => x(keys[i])).y((v) => y(v))(l.v)).attr("fill", "none").attr("stroke", l.color).attr("stroke-width", 2).attr("stroke-dasharray", l.dash ? "5 4" : null);
    // a month with no neighbour on either side has no line to show it
    l.v.forEach((v, i) => { if (v != null && l.v[i - 1] == null && l.v[i + 1] == null) g.append("circle").attr("cx", x(keys[i])).attr("cy", y(v)).attr("r", 2.5).attr("fill", l.color); });
  });
  const cross = g.append("line").attr("class", "crosshair").attr("y1", 0).attr("y2", h).attr("visibility", "hidden");
  g.append("rect").attr("width", w).attr("height", h).attr("fill", "transparent")
    .on("pointermove", (ev) => {
      const i = Math.max(0, Math.min(keys.length - 1, Math.round((d3.pointer(ev)[0] - 4) / (x.step() || 1)))), q = x(keys[i]);
      cross.attr("x1", q).attr("x2", q).attr("visibility", "visible");
      showTip(ev, `<h4>${o.head(keys[i])}</h4>` + table(lines.map((l) => (l.v[i] == null ? "" : row(l.color, l.label, o.val(l.v[i]), l.dash)))));
    })
    .on("pointerleave", () => { cross.attr("visibility", "hidden"); hideTip(); });
  setCSV(el, [o.csv[1], ...lines.map((l) => l.short)], keys.map((k, i) => [k, ...lines.map((l) => l.v[i])]), o.csv[0]);
}
function drawPrices() {
  const P = S.P, sv = services(), c = css("--as"), one = sv.length === 1;
  // several services: each one's price weighted by the MW awarded of it
  const mean = (pairs) => { const q = pairs.filter(([p, mw]) => p != null && mw > 0); return q.length ? d3.sum(q, ([p, mw]) => p * mw) / d3.sum(q, (r) => r[1]) : null; };
  const month = (k) => P.months.map((_, j) => (one ? P.price[k]?.[sv[0]]?.[S.win]?.[j] ?? null : mean(sv.map((s) => [P.price[k]?.[s]?.[S.win]?.[j], add(TECH.map((t) => heldAt(k, t, j, [s])))]))));
  const hour = (k) => hourly((i, h) => (one ? P.by_hour.price[k]?.[sv[0]]?.[i]?.[h] ?? null : mean(sv.map((s) => [P.by_hour.price[k]?.[s]?.[i]?.[h], add(Object.values(P.by_hour.held[k]?.[s] || {}).map((a) => a[i]?.[h]))]))));
  const mk = (f) => [{ label: "Day-ahead", short: "day_ahead_usd_mw_h", color: css("--ink"), v: f("da") }, { label: "Real time", short: "real_time_usd_mw_h", color: c, v: f("rt") }];
  $("price-h").textContent = `${svcName()}, ${WIN[S.win]}`;
  $("price-note").textContent = `Average clearing price, in dollars per MW held for an hour.${one ? "" : " For all services, each one's price is weighted by the MW awarded."} Real-time AS prices start with RTC+B in December 2025.`;
  $("price-hour-h").textContent = `By hour of day since RTC+B, every day`;
  swatches("price-legend", [[css("--ink"), "Day-ahead", "line"], [c, "Real time", "line"]]);
  const o = { y: "$/MW per hour", fmt: usd0, val: usd };
  lineChart($("price-month"), P.months, mk(month), { ...o, log: true, head: monthLabel, csv: [`AS prices by month ${S.hsvc} ${S.win}`, "month"] });
  lineChart($("price-hour"), HOURS, mk(hour), { ...o, x: "Hour ending (Central)", head: (h) => `HE ${h}`, csv: [`AS prices by hour ${S.hsvc}`, "hour_ending"] });
}
function drawPay() {
  const P = S.P, Y = P.pay, el = $("pay-bars"), days = Y.days, D = d3.sum(days);
  if (!D) { empty(el, "No days since RTC+B yet."); empty($("pay-month"), "No days since RTC+B yet."); return; }
  const rate = (usdSum, capMw, n) => (capMw > 0 && n ? usdSum / capMw / 1000 / (n / 30.4) : null);
  const rows = TECH.filter((t) => ["coal", "gas_steam", "combined_cycle", "combustion_turbine", "storage"].includes(t.id) && Y[t.id]).map((t) => {
    const q = Y[t.id], as = q.as_da.map((v, i) => v + q.as_rt[i]), cap = d3.sum(q.cap, (c, i) => c * days[i]) / D, en = q.energy ? d3.sum(q.energy) : null, tot = d3.sum(as);
    return { t, as: tot, cap, v: rate(tot, cap, D), share: en == null || tot + en <= 0 ? null : tot / (tot + en), months: as.map((v, i) => rate(v, q.cap[i], days[i])) };
  }).sort((a, b) => b.v - a.v);
  $("pay-h").textContent = `${CX.dayLabel(P.from)} to ${CX.dayLabel(P.through)}`;
  swatches("pay-legend", rows.map((r) => [css(r.t.color), r.t.label]));
  const W = width(el), bh = 40, m = { l: 4, r: 4, t: 4, b: 4 }, H = rows.length * bh + 8, { g, w } = frame(el, W, H, m);
  const x = d3.scaleLinear().domain([0, d3.max(rows, (r) => r.v) || 1]).range([0, w - 210]);
  rows.forEach((r, i) => {
    const y = i * bh, bw = Math.max(1, x(Math.max(0, r.v)));
    g.append("text").attr("class", "dlabel").attr("x", 0).attr("y", y + 11).text(r.t.label);
    g.append("rect").attr("x", 0).attr("y", y + 16).attr("width", bw).attr("height", 14).attr("rx", 2).attr("fill", css(r.t.color));
    g.append("text").attr("class", "dlabel").attr("x", bw + 6).attr("y", y + 27).text(`$${r.v.toFixed(2)}/kW-month${r.share == null ? "" : `, ${d3.format(r.share < 0.01 ? ".1%" : ".0%")(r.share)} of revenue`}`);
    g.append("rect").attr("x", 0).attr("y", y).attr("width", w).attr("height", bh).attr("fill", "transparent")
      .on("pointermove", (ev) => showTip(ev, `<h4>${esc(r.t.label)}</h4>` + table([row(null, "AS revenue", money(r.as)), row(null, "Fleet capacity", gw(r.cap, 1) + " GW"), row(null, "Per kW-month", "$" + r.v.toFixed(3)), row(null, "Share of AS plus energy revenue", r.share == null ? "–" : d3.format(".1%")(r.share))]))).on("pointerleave", hideTip);
  });
  setCSV(el, ["technology", "as_revenue_usd", "capacity_mw", "usd_per_kw_month", "share_of_revenue"], rows.map((r) => [r.t.id, r.as, Math.round(r.cap), r.v, r.share]), "AS pay by technology");
  lineChart($("pay-month"), Y.months, rows.map((r) => ({ label: r.t.label, short: r.t.id, color: css(r.t.color), v: r.months })), { y: "$/kW-month", fmt: (v) => "$" + v, val: (v) => "$" + v.toFixed(2), head: monthLabel, csv: ["AS pay by month", "month"], h: Math.max(220, H) });
}
function drawStay() {
  const P = S.P, val = (t, mo) => heldAt("da", t, P.months.indexOf(mo), P.services, "cheap");
  const usdCheap = d3.sum(P.units, (u) => u[6]), all = d3.sum(P.units, (u) => u[4]);
  // MW-weighted: every fossil unit's average cheap-hour award, added up
  const mw = d3.sum(P.units, (u) => u[5] || 0);
  $("stay-h").textContent = P.days ? `${CX.dayLabel(P.from)} to ${CX.dayLabel(P.through)}` : "";
  $("stay-note").textContent = `A coal, gas steam or combined-cycle unit has to be online to sell most AS, so AS pay could be a reason to stay on when energy is nearly free. The chart shows what these units held day-ahead in hours with a day-ahead system lambda of $${P.cheap} or less, all services, by month since 2019.`;
  $("stay-kpis").innerHTML = [[d3.format(",")(P.cheap_hours), "cheap hours since RTC+B"], [gw(mw) + " GW", "day-ahead AS these units held in them, on average"], [money(usdCheap), "what it paid all of them together in those hours"],
    [mw && P.cheap_hours ? usd(usdCheap / P.cheap_hours / mw) : "–", "per MW held, per cheap hour"], [all ? d3.format(".0%")(usdCheap / all) : "–", "of their day-ahead AS pay came from cheap hours"]].map(([v, k]) => `<div class="kpi"><span class="v">${v}</span><span class="k">${esc(k)}</span></div>`).join("");
  swatches("stay-legend", FOSSIL.map((t) => [css(t.color), t.label]));
  const tip = (d) => `<h4>${monthLabel(d.mo)}</h4>` + table([...FOSSIL.map((t, i) => row(css(t.color), t.label, gw(d.v[i]) + " GW")), row(null, "Cheap hours", d3.format(",")(P.hours.cheap[P.months.indexOf(d.mo)] ?? 0))]);
  stackBars($("stay-chart"), P.months, FOSSIL, val, tip, "Fossil AS in cheap hours by month");
  const top = P.units.filter((u) => u[5] > 0).sort((a, b) => b[5] - a[5]), el = $("stay-units");
  const label = Object.fromEntries(FOSSIL.map((t) => [t.id, t]));
  el.innerHTML = top.length ? `<table class="data"><thead><tr><th>Unit</th><th class="t">Technology</th><th>MW held, cheap hours</th><th>Paid in cheap hours</th><th>MW held, all hours</th><th>Paid, all hours</th></tr></thead><tbody>` +
    top.slice(0, 20).map((u) => `<tr><td><a href="${CX.unitPageURL(u[0])}">${esc(u[0])}</a></td><td class="t"><span class="sw" style="background:var(${label[u[1]].color})"></span> ${esc(label[u[1]].label)}</td><td>${u[5].toFixed(1)}</td><td>$${d3.format(",")(u[6])}</td><td>${u[3].toFixed(1)}</td><td>$${d3.format(",")(u[4])}</td></tr>`).join("") + "</tbody></table>" : `<p class="empty">None so far.</p>`;
  if (top.length) setCSV(el, ["unit", "technology", "avg_mw_cheap_hours", "usd_cheap_hours", "avg_mw_all_hours", "usd_all_hours", "hours_with_award"], top.map((u) => [u[0], u[1], u[5], u[6], u[3], u[4], u[2]]), "Fossil units AS in cheap hours");
}

// ----------------------------------------------------------------- page ---
const VIEW = { date: "day", he: "hour", mkt: "mkt", svc: "svc", xr: "xr", mode: "mode", axes: "axes", hsvc: "hsvc", win: "win" };
const saveView = () => CX.writeHash({ ...CX.readHash(), ...Object.fromEntries(Object.entries(VIEW).map(([k, sk]) => [k, S[sk]])) });
function loadView() { const v = CX.readHash(); Object.entries(VIEW).forEach(([k, sk]) => { if (v[k] != null) S[sk] = v[k]; }); }
function bindSeg(id, key, fn) {
  const bs = [...$(id).querySelectorAll("button")];
  if (!bs.some((b) => b.dataset.v === S[key])) S[key] = bs[0].dataset.v;
  const sync = () => bs.forEach((b) => b.setAttribute("aria-checked", String(b.dataset.v === S[key])));
  $(id).addEventListener("click", (ev) => { const b = ev.target.closest("button"); if (!b) return; S[key] = b.dataset.v; sync(); fn(); saveView(); });
  sync();
}
let asked = 0;
async function setDay(d) {
  const n = ++asked;
  S.day = d;
  const D = d ? await tryJSON(`data/as/${d}.json.gz`) : null;
  if (n !== asked) return;                         // a later pick already took over
  S.D = D; drawOffers(); saveView();
}
function drawAcross() { drawHeld(); drawSold(); drawPrices(); }
function drawAll() { drawOffers(); drawAcross(); drawPay(); drawStay(); }

async function boot() {
  S.P = await tryJSON("data/as.json.gz");
  if (!S.P) { $("status").textContent = "No ancillary services data yet. The next data update builds it."; return; }
  const days = CX.fromStart(S.P.day_list || []);
  loadView();
  if (!(+S.hour >= 1 && +S.hour <= 24)) S.hour = "13";
  $("status").textContent = days.length ? `Offers and awards ${CX.dayLabel(days[0])} to ${CX.dayLabel(days.at(-1))} · day-ahead by month from ${monthLabel(S.P.months[0])}` : `Day-ahead by month from ${monthLabel(S.P.months[0])}`;
  bindSeg("o-mkt", "mkt", drawOffers); bindSeg("o-svc", "svc", drawOffers); bindSeg("o-xr", "xr", drawOffers); bindSeg("o-mode", "mode", drawOffers); bindSeg("o-axes", "axes", drawOffers);
  bindSeg("h-svc", "hsvc", drawAcross); bindSeg("h-win", "win", drawAcross);
  $("ahour").value = S.hour;
  $("ahour").addEventListener("input", () => { S.hour = $("ahour").value; drawOffers(); saveView(); });
  $("offers-legend").addEventListener("click", (ev) => { const b = ev.target.closest("button"); if (!b) return; const id = b.dataset.id; if (S.hidden.has(id)) S.hidden.delete(id); else S.hidden.add(id); drawOffers(); });
  S.picker = CX.dayPicker("aday", { days, main: true, value: days.includes(S.day) ? S.day : days.at(-1), onChange: setDay });
  await setDay(S.picker.get());
  drawAcross(); drawPay(); drawStay();
  CX.init();
  CX.panelFromLink?.();
  let t, lastW = 0;
  new ResizeObserver((e) => { const w = Math.round(e[0].contentRect.width); if (w === lastW) return; lastW = w; clearTimeout(t); t = setTimeout(drawAll, 120); }).observe(document.querySelector("main"));
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", drawAll);
}
boot();
})();
