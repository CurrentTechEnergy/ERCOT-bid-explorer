/* Shared helpers for every page: data loading, tooltips that pin on click, chart and table
   downloads (PNG, CSV), links that reopen the current view and the nav row's find-a-unit box. Exposed as window.CX. */
(() => {
"use strict";
const $ = (id) => document.getElementById(id);
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// ------------------------------------------------------------ analytics ---
// GoatCounter page counts: no cookies, no personal data. Set to "" to turn off.
const GOATCOUNTER_CODE = "ercotbids";
if (GOATCOUNTER_CODE) {
  const s = document.createElement("script");
  s.async = true;
  s.src = "https://gc.zgo.at/count.js";
  s.dataset.goatcounter = `https://${GOATCOUNTER_CODE}.goatcounter.com/count`;
  document.head.appendChild(s);
}

// ------------------------------------------------------------------ data ---
// The day pickers start at the first day of real-time co-optimization (RTC+B, Dec 5, 2025). The data
// keep the days before it (the forecast models train on them); only the lists the pickers read are
// cut: the days lists of the index files below, and the pickers that build from other files call
// fromStart.
const SITE_START = "2025-12-05";
const fromStart = (days) => days.filter((d) => !(typeof d === "string" && /^\d{4}-\d\d-\d\d$/.test(d)) || d >= SITE_START);
const DAY_INDEXES = ["data/index.json", "data/storage/index.json.gz"];
function trimDays(url, obj) {
  if (!obj || !DAY_INDEXES.includes(url.split("?")[0])) return obj;
  if (Array.isArray(obj.days)) obj.days = fromStart(obj.days);
  else if (obj.days && typeof obj.days === "object") for (const k of Object.keys(obj.days)) obj.days[k] = fromStart(obj.days[k]);
  return obj;
}
const cache = new Map();
function getJSON(url) {
  if (cache.has(url)) return cache.get(url);
  const p = (async () => {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf[0] === 0x1f && buf[1] === 0x8b) {
      const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
      return trimDays(url, JSON.parse(await new Response(stream).text()));
    }
    return trimDays(url, JSON.parse(new TextDecoder().decode(buf)));
  })();
  cache.set(url, p);
  p.catch(() => cache.delete(url));
  return p;
}
const tryJSON = (url) => getJSON(url).catch(() => null);

// ---------------------------------------------------- price corrections ---
// ERCOT corrects a price by publishing a correction report (NP4-197-M real time, NP4-196-M day
// ahead), not by reposting the prices; the pipeline patches the stored prices and logs each
// corrected day in data/price_corrections.json.gz (pipeline/price_corrections.py).
// -> { rt, da } for a day whose prices were changed, each null or { posted, maxHub }; null otherwise
async function priceCorrection(date) {
  const log = await tryJSON("data/price_corrections.json.gz");
  const e = log && log.days && log.days[date];
  if (!e) return null;
  const one = (x) => {
    if (!x || !(x.hub_cells || x.node_cells)) return null;
    const posted = (x.docs || []).map((id) => (log.docs[id] || {}).posted).filter(Boolean).sort().pop();
    return { posted: posted ? posted.slice(0, 10) : null, maxHub: x.max_hub_change || 0 };
  };
  const out = { rt: one(e.rt), da: one(e.da) };
  return out.rt || out.da ? out : null;
}
// the days whose real-time ("rt") or day-ahead ("da") prices were corrected, oldest first
async function correctedDays(market) {
  const log = await tryJSON("data/price_corrections.json.gz");
  return Object.entries((log && log.days) || {})
    .filter(([, e]) => e[market] && (e[market].hub_cells || e[market].node_cells)).map(([d]) => d).sort();
}
// one sentence for a corrected day's real-time prices; `lambda` when the chart shows system lambda
function correctionNote(c, lambda) {
  if (!c || !c.rt) return "";
  const when = c.rt.posted ? ` posted ${dayLabel(c.rt.posted)}` : "";
  return lambda
    ? `ERCOT corrected this day's real-time hub, load zone and node prices after the fact (correction${when}); the site shows the corrected prices. System lambda is not part of ERCOT's corrections and is shown as first published.`
    : `These prices include ERCOT's price correction${when}` +
      (c.rt.maxHub ? `, which moved hub and load zone prices by up to $${c.rt.maxHub.toFixed(2)}/MWh in a 15-minute interval.` : ".");
}

// -------------------------------------------------------------- tooltip ---
function showTip(ev, html) {
  const t = $("tip");
  t.innerHTML = html; t.hidden = false;
  place(t, ev.clientX, ev.clientY);
}
function place(t, cx, cy) {
  const r = t.getBoundingClientRect();
  let left = cx + 14, top = cy + 14;
  if (left + r.width > window.innerWidth - 8) left = cx - r.width - 14;
  if (top + r.height > window.innerHeight - 8) top = cy - r.height - 14;
  t.style.left = Math.max(8, left) + "px"; t.style.top = Math.max(8, top) + "px";
}
function hideTip() { $("tip").hidden = true; }

// ---- pinning: a click on a chart freezes its readout and crosshair where you clicked.
// Clicking elsewhere on the chart moves the pin; the same spot or Esc clears it.
// Charts whose click already does something (picking an hour or a day) opt out with data-nopin.
const pins = new Map();   // svg -> { tip, marks, x, y }
function unpin(svg) {
  const p = pins.get(svg);
  if (!p) return;
  p.tip.remove(); p.marks.forEach((m) => m.remove());
  pins.delete(svg);
}
function clearPins() { [...pins.keys()].forEach(unpin); }
function pinAt(svg, ev) {
  const live = $("tip");
  if (live.hidden) return;
  const marks = [...svg.querySelectorAll(".crosshair")].filter((l) => l.style.display !== "none" && !l.classList.contains("pin-mark"))
    .map((l) => { const c = l.cloneNode(); c.classList.add("pin-mark"); c.style.display = ""; l.parentNode.appendChild(c); return c; });
  const tip = live.cloneNode(true);
  tip.removeAttribute("id"); tip.classList.add("tip-pinned"); tip.hidden = false;
  tip.insertAdjacentHTML("beforeend", `<p class="tip-pin-note">Pinned · click the same spot or press Esc to clear</p>`);
  document.body.appendChild(tip);
  // pinned readouts scroll with the page
  const r = live.getBoundingClientRect();
  tip.style.left = r.left + window.scrollX + "px"; tip.style.top = r.top + window.scrollY + "px";
  pins.set(svg, { tip, marks, x: ev.clientX, y: ev.clientY });
  hideTip();
}
function initPins() {
  document.addEventListener("click", (ev) => {
    const svg = ev.target.closest(".chart svg");
    if (!svg || svg.hasAttribute("data-nopin") || ev.target.closest("[data-nopin]")) return;
    const p = pins.get(svg);
    if (p && Math.hypot(ev.clientX - p.x, ev.clientY - p.y) < 8) { unpin(svg); return; }
    unpin(svg);
    // taps don't produce hover events, so replay one at the click point to fill the readout
    ev.target.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: ev.clientX, clientY: ev.clientY, pointerType: ev.pointerType || "mouse" }));
    pinAt(svg, ev);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") clearPins(); });
  // a chart that is redrawn takes its pin with it
  new MutationObserver(() => { for (const svg of pins.keys()) if (!svg.isConnected) unpin(svg); })
    .observe(document.querySelector("main"), { childList: true, subtree: true });
}

// ---------------------------------------------------------------- icons ---
// small line icons for the per-panel buttons (the button's title carries the words)
const ICON = {
  download: `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v8M4.8 7.3 8 10.5l3.2-3.2M2.5 12.5h11"/></svg>`,
  link: `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.6 9.4a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-1 1"/><path d="M9.4 6.6a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l1-1"/></svg>`,
  check: `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg>`,
};

// the icon buttons sit in a corner strip at the panel's top right, outside the heading row
function panelActions(panel) {
  let a = panel.querySelector(":scope > .panel-actions");
  if (!a) { a = Object.assign(document.createElement("div"), { className: "panel-actions" }); panel.prepend(a); }
  return a;
}

// ------------------------------------------------------------ downloads ---
// Each chart or table can register the data it shows: CX.setCSV(el, header, rows, name). The element
// is marked data-csv so its panel's Download menu finds it; a table with nothing registered is
// downloaded from its cells.
const csvData = new WeakMap();
function setCSV(el, header, rows, name) { if (!el) return; csvData.set(el, { header, rows, name }); el.setAttribute("data-csv", ""); }
const STYLE_PROPS = ["fill", "fill-opacity", "stroke", "stroke-width", "stroke-dasharray", "stroke-opacity", "opacity",
  "font-family", "font-size", "font-weight", "font-variant-numeric", "display", "visibility"];
function inlined(svg) {
  const clone = svg.cloneNode(true);
  const src = [svg, ...svg.querySelectorAll("*")], dst = [clone, ...clone.querySelectorAll("*")];
  src.forEach((s, i) => {
    const cs = getComputedStyle(s);
    dst[i].setAttribute("style", STYLE_PROPS.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(";"));
  });
  clone.querySelectorAll(".pin-mark").forEach((n) => n.remove());
  return clone;
}
// a panel's heading as shown, without the "?" help links (with = keep the date/hour note)
function headingText(panel, withNote = true) {
  const h = panel.querySelector("h2");
  if (!h) return "";
  const c = h.cloneNode(true);
  c.querySelectorAll(".help-q" + (withNote ? "" : ", .h-note")).forEach((n) => n.remove());
  return c.textContent.trim().replace(/\s+/g, " ");
}
// a panel's name: its heading without the date/hour note
function panelName(panel) { return headingText(panel, false) || "chart"; }
function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60); }

const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
// what a panel's image draws, in page order: its visible charts and visible tables
function panelParts(panel) {
  return [...panel.querySelectorAll(".chart svg, table")].filter((el) => {
    if (el.closest(".panel-actions, .legend, .tip")) return false;
    if (el.tagName === "svg" || el.tagName === "SVG") { if (el.parentElement.closest("svg") || el.closest("table")) return false; }
    else if (el.parentElement.closest("table")) return false;
    return el.closest("section.panel") === panel && shown(el);
  });
}
const TABLE_ROWS = 15, PANEL_ROWS = 30, MAX_W = 1800; // rows drawn per table and per panel image; the CSV has them all
// a cell's text as laid out: lines inside a cell (a label over a detail line) joined with " · ";
// buttons, help links and hidden bits left out
function cellText(c) {
  const walk = (n) => {
    if (n.nodeType === 3) return n.textContent;
    if (n.nodeType !== 1 || n.matches("button, .help-q, .sr-only, svg")) return "";
    if (n.tagName === "BR") return "\n";
    const d = n.isConnected ? getComputedStyle(n).display : "inline";
    if (d === "none") return "";
    const t = [...n.childNodes].map(walk).join("");
    return d === "inline" || d === "inline-block" || d === "inline-flex" || d === "table-cell" ? t : `\n${t}\n`;
  };
  return walk(c).split(/\n+/).map((l) => l.replace(/[▾▴]/g, "").replace(/\s+/g, " ").trim()).filter(Boolean).join(" · ");
}
function tableRows(t) {
  const all = [...t.rows];
  const head = all.filter((r) => r.parentElement.tagName === "THEAD" || (!r.closest("tbody") && [...r.cells].every((c) => c.tagName === "TH")));
  const body = all.filter((r) => !head.includes(r) && r.parentElement.tagName !== "TFOOT" && shown(r));
  return { head: head.at(-1) || null, body };
}

// One SVG for a panel: title, description, legend, every chart and table in it (tables cut to their
// first TABLE_ROWS rows), and a source line with the view.
function panelSVG(panel) {
  const NS = "http://www.w3.org/2000/svg";
  const font = "IBM Plex Sans, Helvetica, Arial, sans-serif";
  const ink = css("--ink"), muted = css("--muted"), line = css("--line") || muted;
  const ctx = document.createElement("canvas").getContext("2d");
  const measure = (s, size, weight = 400) => { ctx.font = `${weight} ${size}px ${font}`; return ctx.measureText(s).width; };
  const fit = (s, w, size, weight) => { if (measure(s, size, weight) <= w) return s; while (s.length > 1 && measure(s + "…", size, weight) > w) s = s.slice(0, -1); return s + "…"; };
  const wrap = (s, w, size, weight) => {
    const lines = []; let cur = "";
    s.split(" ").forEach((word) => { const next = cur ? `${cur} ${word}` : word; if (cur && measure(next, size, weight) > w) { lines.push(cur); cur = word; } else cur = next; });
    if (cur) lines.push(cur);
    return lines;
  };

  // lay out each part first: charts keep their size (widened to any label running past the edge);
  // tables get column widths from their text
  let budget = PANEL_ROWS;
  const parts = panelParts(panel).map((el) => {
    if (el.tagName !== "TABLE") {
      const [, , w0, h] = el.getAttribute("viewBox").split(" ").map(Number);
      let w = w0;
      try { const b = el.getBBox(); w = Math.min(w0 + 320, Math.max(w0, Math.ceil(b.x + b.width) + 6)); } catch (e) { /* not rendered */ }
      return { kind: "svg", el, w, w0, h };
    }
    const { head, body } = tableRows(el);
    if ((!body.length && !head) || budget <= 0) return null;
    const rows = body.slice(0, Math.max(0, Math.min(TABLE_ROWS, budget))); budget -= rows.length;
    // a table that shows only part of its data counts the rows it registered for the CSV
    const reg = el.closest("[data-csv]"), regRows = reg && csvData.get(reg)?.rows?.length;
    const total = regRows && regRows > body.length && reg.querySelectorAll("table").length === 1 ? regRows : body.length;
    const ncol = Math.max(head ? head.cells.length : 0, ...rows.map((r) => r.cells.length));
    if (!ncol) return null;
    const grid = (r) => { const c = [...r.cells].map(cellText); while (c.length < ncol) c.unshift(""); return c; };
    const hd = head ? grid(head) : null, bd = rows.map(grid);
    const ref = rows[0] ? [...rows[0].cells] : [];
    const align = d3.range(ncol).map((j) => { const c = ref[j - (ncol - ref.length)]; const a = c ? getComputedStyle(c).textAlign : "left"; return a === "right" || a === "end" ? "end" : a === "center" ? "middle" : "start"; });
    let cw = d3.range(ncol).map((j) => Math.min(280, Math.max(36, d3.max(bd, (r) => measure(r[j], 12)) || 0, hd ? Math.min(150, measure(hd[j], 11, 600)) : 0)) + 16);
    // columns past the widest image are left to the CSV
    let keep = 0, run = 32;
    while (keep < ncol && run + cw[keep] <= MAX_W) run += cw[keep++];
    keep = Math.max(1, keep);
    const cut = ncol - keep;
    cw = cw.slice(0, keep);
    return { kind: "table", el, hd: hd && hd.slice(0, keep), bd: bd.map((r) => r.slice(0, keep)), align: align.slice(0, keep), cw, w: d3.sum(cw) + 32, total, cut, shownRows: rows.length };
  }).filter(Boolean).filter((p) => p.kind === "svg" || p.shownRows || p.hd);
  const W = Math.min(MAX_W, Math.max(600, ...parts.map((p) => p.w)));

  const out = document.createElementNS(NS, "svg");
  let y = 28;
  const text = (x, yy, s, size, color, weight = 400, anchor = "start") => {
    const t = document.createElementNS(NS, "text");
    t.setAttribute("x", x); t.setAttribute("y", yy); t.textContent = s;
    t.setAttribute("style", `font-family:${font};font-size:${size}px;fill:${color};font-weight:${weight};text-anchor:${anchor}`);
    out.appendChild(t); return t;
  };
  const rule = (x1, x2, yy, color, width = 1) => {
    const l = document.createElementNS(NS, "line");
    l.setAttribute("x1", x1); l.setAttribute("x2", x2); l.setAttribute("y1", yy); l.setAttribute("y2", yy);
    l.setAttribute("style", `stroke:${color};stroke-width:${width}`); out.appendChild(l);
  };
  wrap(headingText(panel) || "chart", W - 32, 16, 600).forEach((l, i) => { if (i) y += 20; text(16, y, l, 16, ink, 600); });
  // the panel's description under the title, wrapped to the image width
  const note = (panel.querySelector(".panel-head .note")?.textContent || "").trim().replace(/\s+/g, " ");
  if (note) { y += 6; wrap(note, W - 32, 12).forEach((l) => { y += 16; text(16, y, l, 12, muted); }); }
  y += 10;
  // legend: swatches and labels of the visible series; a line swatch is drawn as a line
  const items = [...panel.querySelectorAll(".legend > *")].filter((b) => b.getAttribute("aria-pressed") !== "false" && shown(b))
    .map((b) => ({ sw: b.querySelector(".sw, svg") || null, el: b, label: b.textContent.trim() })).filter((i) => i.label);
  if (items.length) {
    let x = 16; y += 16;
    items.forEach((it) => {
      const wEst = 22 + measure(it.label, 12);
      if (x + wEst > W - 16) { x = 16; y += 18; }
      const s = it.sw ? getComputedStyle(it.sw) : getComputedStyle(it.el);
      if (it.sw && it.sw.tagName.toLowerCase() === "svg") {
        const c = inlined(it.sw); c.setAttribute("x", x); c.setAttribute("y", y - 10); c.setAttribute("width", 12); c.setAttribute("height", 12); out.appendChild(c);
      } else if (it.sw && parseFloat(s.height) < 2 && parseFloat(s.borderTopWidth) > 0) {
        const l = document.createElementNS(NS, "line");
        l.setAttribute("x1", x); l.setAttribute("x2", x + 14); l.setAttribute("y1", y - 4); l.setAttribute("y2", y - 4);
        l.setAttribute("style", `stroke:${s.borderTopColor};stroke-width:${s.borderTopWidth};${s.borderTopStyle === "dashed" ? "stroke-dasharray:4 2" : s.borderTopStyle === "dotted" ? "stroke-dasharray:1 2" : ""}`);
        out.appendChild(l);
      } else if (it.sw) {
        const bw = parseFloat(s.borderTopWidth) || 0, round = s.borderRadius.includes("50%") || parseFloat(s.borderRadius) >= 5;
        const r = document.createElementNS(NS, "rect");
        const w = Math.min(12, parseFloat(s.width) || 10), h = Math.min(12, parseFloat(s.height) || 10);
        r.setAttribute("x", x + (12 - w) / 2); r.setAttribute("y", y - 4 - h / 2); r.setAttribute("width", w); r.setAttribute("height", h); r.setAttribute("rx", round ? w / 2 : 2);
        const bg = s.backgroundColor;
        r.setAttribute("style", `fill:${bg && bg !== "rgba(0, 0, 0, 0)" ? bg : "none"};${bw ? `stroke:${s.borderTopColor};stroke-width:${bw}` : ""}`);
        out.appendChild(r);
      }
      text(x + 17, y, it.label, 12, muted);
      x += wEst + 14;
    });
  }
  y += 10;
  parts.forEach((p) => {
    if (p.kind === "svg") {
      const c = inlined(p.el);
      c.setAttribute("viewBox", `0 0 ${p.w} ${p.h}`); c.setAttribute("overflow", "visible");
      c.setAttribute("x", 0); c.setAttribute("y", y); c.setAttribute("width", p.w); c.setAttribute("height", p.h);
      out.appendChild(c); y += p.h + 8;
      return;
    }
    // a table: header in bold over a rule, then its first rows, then how many there are in all
    y += 8;
    const xs = [16]; p.cw.forEach((w) => xs.push(xs.at(-1) + w));
    const cellX = (j) => (p.align[j] === "end" ? xs[j + 1] - 8 : p.align[j] === "middle" ? (xs[j] + xs[j + 1]) / 2 : xs[j] + 8);
    if (p.hd) {
      const lines = p.hd.map((h, j) => wrap(h, p.cw[j] - 12, 11, 600).slice(0, 3));
      const n = d3.max(lines, (l) => l.length) || 1;
      lines.forEach((ls, j) => ls.forEach((l, k) => text(cellX(j), y + 12 + (n - ls.length + k) * 14, fit(l, p.cw[j] - 12, 11, 600), 11, muted, 600, p.align[j])));
      y += n * 14 + 6; rule(16, xs.at(-1), y, ink);
    }
    p.bd.forEach((r) => {
      y += 20;
      r.forEach((v, j) => text(cellX(j), y - 6, fit(v, p.cw[j] - 12, 12), 12, ink, 400, p.align[j]));
      rule(16, xs.at(-1), y, line, 0.6);
    });
    const more = [p.total > p.shownRows ? `First ${p.shownRows} of ${p.total.toLocaleString("en-US")} rows` : "", p.cut ? `${p.cut} more column${p.cut > 1 ? "s" : ""}` : ""].filter(Boolean);
    if (more.length) { y += 16; text(16, y, `${more.join(" · ")} · full data in the CSV download`, 11, muted); }
    y += 10;
  });
  y += 12;
  text(16, y, `${document.title} · Source: ERCOT`, 11, muted);
  // the link reopens this view; long ones wrap at the image width
  let url = location.href;
  if (panel.id && document.body.hasAttribute("data-panel-links")) { const q = new URLSearchParams(location.hash.slice(1)); q.set("p", panel.id); url = `${location.origin}${location.pathname}${location.search}#${q}`; }
  ctx.font = `400 11px ${font}`;
  let rest = url;
  while (rest) { let n = rest.length; while (n > 20 && ctx.measureText(rest.slice(0, n)).width > W - 32) n--; y += 15; text(16, y, rest.slice(0, n), 11, muted); rest = rest.slice(n); }
  y += 12;
  out.setAttribute("xmlns", NS);
  out.setAttribute("viewBox", `0 0 ${W} ${y}`); out.setAttribute("width", W); out.setAttribute("height", y);
  const bg = document.createElementNS(NS, "rect");
  bg.setAttribute("width", "100%"); bg.setAttribute("height", "100%"); bg.setAttribute("style", `fill:${css("--surface")}`);
  out.insertBefore(bg, out.firstChild);
  return { svg: out, W, H: y, name: slug(panelName(panel)) };
}
function save(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
// the data date for file names: the view's day, else the last date in the panel's heading, else the
// newest day in the data, else today
let dataDay = null;
function stamp(panel) {
  const h = readHash();
  const heading = panel ? headingText(panel).match(/\d{4}-\d{2}-\d{2}/g) : null;
  return h.date || h.day || (heading && heading.at(-1)) || dataDay || new Date().toISOString().slice(0, 10);
}
function downloadPNG(panel) {
  const p = panelSVG(panel);
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(p.svg)], { type: "image/svg+xml" }));
  const img = new Image();
  img.onload = () => {
    const k = 2, c = document.createElement("canvas");
    c.width = p.W * k; c.height = p.H * k;
    const ctx = c.getContext("2d"); ctx.scale(k, k); ctx.drawImage(img, 0, 0);
    URL.revokeObjectURL(url);
    c.toBlob((b) => save(b, `${p.name}-${stamp(panel)}.png`), "image/png");
  };
  img.src = url;
}
// the data behind a panel: what its charts and tables registered, and the cells of any shown table
// that registered nothing
function csvParts(panel) {
  const reg = [...panel.querySelectorAll("[data-csv]")].filter((el) => el.closest("section.panel") === panel && csvData.get(el)?.header?.length);
  const parts = reg.map((el) => csvData.get(el));
  // tables with the same columns (a list split by week) become one
  panelParts(panel).filter((t) => t.tagName === "TABLE" && !reg.some((el) => el.contains(t) || el === t)).forEach((t) => {
    const { head, body } = tableRows(t);
    if (!body.length) return;
    const header = head ? [...head.cells].map(cellText) : [], rows = body.map((r) => [...r.cells].map(cellText));
    const same = parts.find((p) => p.scraped && p.header.join("|") === header.join("|"));
    if (same) same.rows.push(...rows); else parts.push({ header, rows, name: "", scraped: true });
  });
  return parts;
}
function downloadCSV(panel) {
  const parts = csvParts(panel);
  if (!parts.length) return;
  const cell = (v) => (v == null ? "" : typeof v === "number" ? String(Math.round(v * 1e4) / 1e4) : /[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : v);
  const text = parts.map((p, i) => (parts.length > 1 ? `# ${p.name || `Table ${i + 1}`}\n` : "") + [p.header, ...p.rows].filter((r) => r.length).map((r) => r.map(cell).join(",")).join("\n")).join("\n\n");
  save(new Blob([text + "\n"], { type: "text/csv" }), `${slug(panelName(panel))}-${stamp(panel)}.csv`);
}
// a Download menu at the top right of every panel that holds a chart, a table or registered data:
// Image (PNG) of what the panel shows, and Data (CSV). Options with nothing to give are hidden when
// the menu opens (a "no data" chart has no image). Panels filled in later get theirs as they fill.
function addDownloads() {
  document.querySelectorAll("section.panel").forEach((panel) => {
    if (panel.querySelector(".dl") || !panel.querySelector(".chart, table, [data-csv]")) return;
    const box = document.createElement("details");
    box.className = "dl";
    box.innerHTML = `<summary class="icon-btn" aria-label="Download" title="Download">${ICON.download}</summary><div class="dl-menu">` +
      `<button type="button" data-f="png">Image (PNG)</button><button type="button" data-f="csv">Data (CSV)</button><span class="dl-none" hidden>Nothing to download for this view</span></div>`;
    panelActions(panel).appendChild(box);
    const refresh = () => {
      const png = panelParts(panel).length > 0, csv = csvParts(panel).length > 0;
      box.querySelector('[data-f="png"]').hidden = !png;
      box.querySelector('[data-f="csv"]').hidden = !csv;
      box.querySelector(".dl-none").hidden = png || csv;
    };
    box.querySelector("summary").addEventListener("click", refresh);
    box.addEventListener("toggle", () => { if (box.open) refresh(); });
    box.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-f]");
      if (!b) return;
      box.open = false;
      ({ png: downloadPNG, csv: downloadCSV })[b.dataset.f](panel);
    });
  });
}
let downloadsWatched = false;
function watchDownloads() {
  if (downloadsWatched) return;
  downloadsWatched = true;
  addDownloads();
  latest60().then((d) => { dataDay = d; }).catch(() => {});
  let queued = false;
  new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; addDownloads(); }); } })
    .observe(document.body, { childList: true, subtree: true });
  document.addEventListener("click", (e) => document.querySelectorAll("details.dl[open]").forEach((d) => { if (!d.contains(e.target)) d.open = false; }));
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watchDownloads); else setTimeout(watchDownloads);

// ------------------------------------------------------------- links ---
// The address bar carries the view (#date=…&hour=…); it is rewritten in place, so the
// back button isn't filled with every click.
function readHash() { return Object.fromEntries(new URLSearchParams(location.hash.slice(1))); }
function writeHash(obj) {
  const q = new URLSearchParams(Object.entries(obj).filter(([, v]) => v != null && v !== "")).toString();
  // path and query kept explicitly: on the Unit page a <base> element points relative URLs elsewhere
  if (q !== location.hash.slice(1)) history.replaceState(null, "", location.pathname + location.search + "#" + q);
}
function initCopyLink() {
  const b = $("copy-link");
  if (!b) return;
  b.innerHTML = ICON.link; b.classList.add("icon-btn"); b.setAttribute("aria-label", b.title || "Copy link");
  b.onclick = () => copyText(b, location.href);
}

// ---------------------------------------------------------------- axes ---
// Tick labels carry only as many decimals as the tick spacing needs, so every axis reads the
// same way: $5, $10 (or $2.50, $3.00 when steps are under $1); 0.5, 1.0; 20%, 40%.
// kind: "num", "$", "%" or "$k" (money in one unit per axis: $500k, $1,000k or $0.5M, $1.0M).
function tickFormat(ticks, kind = "num") {
  const t = [...ticks].filter(Number.isFinite).sort((a, b) => a - b);
  let step = Infinity;
  for (let i = 1; i < t.length; i++) if (t[i] > t[i - 1]) step = Math.min(step, t[i] - t[i - 1]);
  if (!Number.isFinite(step)) step = Math.abs(t[0]) || 1;
  if (kind === "%") return d3.format(`.${d3.precisionFixed(step * 100)}%`);
  if (kind === "$k") {
    const top = d3.max(t, Math.abs) || 0;
    const [u, sfx] = top >= 1e9 ? [1e9, "B"] : top >= 1e6 ? [1e6, "M"] : top >= 1e3 ? [1e3, "k"] : [1, ""];
    const f = d3.format(`,.${d3.precisionFixed(step / u)}f`);
    return (v) => (v < 0 ? "\u2212" : "") + "$" + f(Math.abs(v) / u) + (v ? sfx : "");
  }
  const p = d3.precisionFixed(step);
  return d3.format(kind === "$" ? `$,.${p ? Math.max(2, p) : 0}f` : `,.${p}f`);
}
// the kind of a value formatter, read from how it prints 1 ("$1.00" -> "$", "100%" -> "%")
function fmtKind(f) { const s = f ? String(f(1)) : ""; return s.includes("%") ? "%" : s.includes("$") ? "$" : "num"; }
// fixes an axis's tick values (its own, or scale.ticks(n)) and labels them with tickFormat;
// abs labels mirrored axes (values below zero drawn downward) by size
function axisFmt(axis, n, kind = "num", abs = false) {
  const v = axis.tickValues() || axis.scale().ticks(n);
  const f = tickFormat(v, kind);
  return axis.tickValues(v).tickFormat(abs ? (x) => f(Math.abs(x)) : f);
}

// pages with <body data-panel-links> get a Copy link button on each panel instead of one in the
// header: the link carries the view plus the panel (p=<panel id>), and panelFromLink() scrolls there
// the button shows a check for a moment once the link is on the clipboard
async function copyText(b, text) {
  const was = b.innerHTML, title = b.title;
  try { await navigator.clipboard.writeText(text); b.innerHTML = ICON.check; b.title = "Link copied"; b.classList.add("copied"); }
  catch (e) { prompt("Copy this link", text); }
  setTimeout(() => { b.innerHTML = was; b.title = title; b.classList.remove("copied"); }, 1600);
}
function addPanelLinks() {
  if (!document.body.hasAttribute("data-panel-links")) return;
  document.querySelectorAll("section.panel[id]").forEach((panel) => {
    if (panel.querySelector(".panel-link")) return;
    const b = Object.assign(document.createElement("button"), { type: "button", className: "copy-link panel-link icon-btn", innerHTML: ICON.link,
      title: "Copy a link that opens this chart with the same day, hour and settings" });
    b.setAttribute("aria-label", "Copy link to this chart");
    panelActions(panel).appendChild(b);
    b.onclick = () => {
      const q = new URLSearchParams(location.hash.slice(1));
      q.set("p", panel.id);
      copyText(b, `${location.origin}${location.pathname}${location.search}#${q}`);
    };
  });
}
// the panel a copied link points at (read once, before the page rewrites the address bar)
const linkedPanel = new URLSearchParams(location.hash.slice(1)).get("p");
function panelFromLink() {
  const el = linkedPanel && document.getElementById(linkedPanel);
  if (el && !el.hidden) el.scrollIntoView({ block: "start" });
  return !!(el && !el.hidden);
}

// ---------------------------------------------------------- find a unit ---
// A search box in every page's nav row that opens a unit's page, by resource name, settlement
// point, combined-cycle configuration, CDR plant name, another name it goes by, county, QSE (code or name),
// decision maker, owner, public buyer, or a company from unit_companies.csv (EIA-860 operator and plant
// name, web-search owner and developer). A hit found by anything but its name says what matched. The unit list
// (data/unit_index.json.gz, pipeline/unit_index.py) loads on first focus. The Unit page has its
// own picker and directory, so it gets no box here.
const TECH_SHORT = { nuclear: "Nuclear", coal: "Coal", combined_cycle: "Combined cycle", gas_steam: "Gas steam", combustion_turbine: "Combustion turbine and recip", wind: "Wind", solar: "Solar", storage: "Battery storage ESR" };
const unitURL = (name) => `unit.html?unit=${encodeURIComponent(name)}`;
// a unit in the unit index has its own page at unit/NAME (pipeline/share_pages.py, unit_pages.py): link
// there, the address search engines know it by; any other name opens through the query
const unitPageURL = (name) => /^[A-Za-z0-9_]+$/.test(name) ? `unit/${name}` : unitURL(name);
// rows of the unit index as objects, each with the lowercase text a search matches against
async function unitIndex() {
  const ui = await tryJSON("data/unit_index.json.gz");
  if (!ui) return null;
  const c = ui.columns;
  unitIndex.cdr = ui.cdr || "";
  unitIndex.commitWindow = ui.commit_window || null;
  return ui.rows.map((r) => {
    const u = Object.fromEntries(c.map((k, i) => [k, r[i]]));
    u.buyers = u.buyers || []; u.companies = u.companies || [];
    u.text = [u.unit, u.old_name, u.sp, ...(u.configs || []), u.plant, ...(u.aliases || []), u.county, u.qse, u.qse_name, u.dme, u.owner,
      ...u.buyers, ...u.companies.map((c) => c[0]), TECH_SHORT[u.tech]].filter(Boolean).join(" ").toLowerCase();
    return u;
  });
}
const COMPANY_ROLE = { operator: "Operator (EIA)", owner: "Owner (web search, unverified)", developer: "Developer (web search, unverified)", "plant name": "Plant (EIA)" };
// what a hit matched on, as "Label: value", when the query is not in the name, CDR plant name or other names
// the result row already shows; the field matching the most query words wins, in this order on a tie
function matchedOn(u, q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = [u.unit, u.plant, ...(u.aliases || [])].filter(Boolean).join(" ").toLowerCase();
  if (!words.length || words.every((w) => shown.includes(w))) return "";
  const fields = [["Buyer", u.buyers], ["QSE", [u.qse_name || u.qse, u.qse_name && u.qse]], ["Decides offers", [u.dme]], ["Owner (ERCOT)", [u.owner]],
    ...u.companies.map((c) => [COMPANY_ROLE[c[1]] || c[1], [c[0]]]), ["Configuration", u.configs || []], ["Name before Dec 5, 2025", [u.old_name]], ["Settlement point", [u.sp]], ["County", [u.county]]];
  let best = null, n = 0;
  for (const [label, vals] of fields) for (const v of vals) {
    if (!v) continue;
    const k = words.filter((w) => !shown.includes(w) && v.toLowerCase().includes(w)).length;
    if (k > n) { best = `${label}: ${label === "QSE" && u.qse_name ? u.qse_name : v}`; n = k; }
  }
  return best || "";
}
// every word of the query must appear; names that start with the query come first
function findUnits(units, q, n = 8) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits = units.filter((u) => words.every((w) => u.text.includes(w)));
  const lq = q.trim().toLowerCase(), rank = (u) => (u.unit.toLowerCase() === lq ? 0 : u.unit.toLowerCase().startsWith(lq) ? 1 : 2);
  return hits.sort((a, b) => rank(a) - rank(b) || a.unit.localeCompare(b.unit)).slice(0, n);
}
// the unit finder: the search box in the nav on every page, and the Unit page's own "Find another unit" box
// (#unit-find-here, which takes the nav box's place there); both list the top matches of findUnits as links
function initUnitFind() {
  const here = $("unit-find-here");
  if (here) { wireUnitFind(here); return; }
  const row = document.querySelector(".nav-row");
  if (!row) return;
  const box = document.createElement("div");
  box.className = "unit-find";
  box.innerHTML = `<input type="search" id="unit-find" placeholder="Unit, QSE, company, buyer" aria-label="Find a unit by name, plant, county, settlement point, QSE, decision maker, owner, operator, developer or buyer" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="false" aria-controls="unit-find-list" aria-autocomplete="list">` +
    `<ul class="unit-find-list" id="unit-find-list" role="listbox" hidden></ul>`;
  row.appendChild(box);
  wireUnitFind(box);
}
function wireUnitFind(box) {
  const input = box.querySelector("input"), list = box.querySelector("ul");
  let units = null, hits = [], at = -1;
  const close = () => { list.hidden = true; input.setAttribute("aria-expanded", "false"); at = -1; };
  const mark = () => list.querySelectorAll("li").forEach((li, i) => li.setAttribute("aria-selected", String(i === at)));
  const show = () => {
    if (!units) { list.innerHTML = `<li class="unit-find-none">Loading units…</li>`; list.hidden = !input.value.trim(); return; }
    hits = findUnits(units, input.value);
    at = hits.length ? 0 : -1;
    let why;
    list.innerHTML = hits.length ? hits.map((u, i) => `<li role="option" id="unit-find-${i}"><a href="${unitPageURL(u.unit)}"><span class="unit-find-name">${esc(u.unit)}${u.plant || u.aliases?.length ? `<small>${esc([u.plant, ...(u.aliases || [])].filter(Boolean).join(" · "))}</small>` : ""}` +
      `${(why = matchedOn(u, input.value)) ? `<small class="unit-find-why">${esc(why)}</small>` : ""}</span>` +
      `<span class="unit-find-meta">${TECH_SHORT[u.tech] || esc(u.tech)}${u.mw ? ` · ${u.mw} MW` : ""}</span></a></li>`).join("")
      : `<li class="unit-find-none">No unit matches. <a href="unit.html">Browse all units</a></li>`;
    list.hidden = !input.value.trim();
    input.setAttribute("aria-expanded", String(!list.hidden));
    mark();
  };
  input.addEventListener("focus", async () => { if (!units) { units = (await unitIndex()) || []; if (document.activeElement === input) show(); } });
  input.addEventListener("input", show);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!hits.length) return;
      e.preventDefault();
      at = (at + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length; mark();
      input.setAttribute("aria-activedescendant", `unit-find-${at}`);
    } else if (e.key === "Enter") {
      if (at >= 0 && hits[at]) { e.preventDefault(); location.href = unitPageURL(hits[at].unit); }
    } else if (e.key === "Escape") { close(); }
  });
  document.addEventListener("click", (e) => { if (!box.contains(e.target)) close(); });
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initUnitFind); else initUnitFind();

// ------------------------------------------------------------ day picker ---
// One day picker for every page:  ‹ [dropdown] ›.  ‹ is the previous day with data and › the next,
// greyed out at the ends; the left and right arrow keys do the same (anywhere on the page for a
// page's main picker, otherwise while the picker has focus).  Days read "Thu Sep 3, 2026", newest
// first, none before SITE_START unless a picker asks for all.  Pages open on the latest day with
// 60-day data (latest60) unless the address bar names a day.  A day that failed a data check
// (data/validation.json, pipeline/validate.py) gets a mark in the list and a warning under it.
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MO = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function dayLabel(d) {
  const t = new Date(d + "T12:00:00Z");
  return isNaN(t) ? String(d) : `${WD[t.getUTCDay()]} ${MO[t.getUTCMonth()]} ${t.getUTCDate()}, ${t.getUTCFullYear()}`;
}
// the latest day with 60-day data: the day every picker opens on
async function latest60() { const ix = await tryJSON("data/index.json"); return ix?.days?.["60d"]?.at(-1) || null; }
// `want` if the list has it, else the latest listed day on or before it, else the newest day
function pickDay(days, want) {
  if (!days.length) return null;
  if (want && days.includes(want)) return want;
  if (want) { for (let i = days.length - 1; i >= 0; i--) if (days[i] <= want) return days[i]; return days[0]; }
  return days.at(-1);
}
const FLAG_TEXT = [
  [/^base_point_thermal/, "ERCOT's 60-day report and its generation summary disagree on thermal output for this day. Fuel totals, nuclear especially, may read low."],
  [/^curve_wind/, "ERCOT's 60-day and 2-day reports disagree on wind offers for this day by more than the usual margin."],
];
let flagsP = null;
function dayFlags() {
  return flagsP || (flagsP = tryJSON("data/validation.json").then((v) => {
    const flagged = {};
    Object.entries((v && v.days) || {}).forEach(([d, r]) => {
      if (r.level !== "error") return;
      const msgs = (r.checks || []).filter((c) => c[1] === "error").map(([check, , detail]) =>
        (FLAG_TEXT.find(([re]) => re.test(check)) || [, `This day failed a data check: ${detail}`])[1]);
      flagged[d] = [...new Set(msgs)];
    });
    return flagged;
  }));
}
const mainPickers = [];
function stepButton(dir) {
  const b = Object.assign(document.createElement("button"), { type: "button", className: "step", innerHTML: dir < 0 ? "&#8249;" : "&#8250;" });
  b.setAttribute("aria-label", dir < 0 ? "Previous day" : "Next day");
  return b;
}
// sel: the <select> (or its id).  opts: days (ascending ISO dates), value, onChange(day),
// note(day) → text after the date, all (keep days before SITE_START), main (arrow keys page-wide).
// Returns { get, set(day) (no onChange), setDays(days, value), step(dir) }.
function dayPicker(sel, opts = {}) {
  sel = typeof sel === "string" ? $(sel) : sel;
  let wrap = sel.closest(".date-step");
  if (!wrap) { wrap = document.createElement("div"); wrap.className = "date-step"; sel.before(wrap); wrap.appendChild(sel); }
  let [prev, next] = [wrap.querySelector(".step"), [...wrap.querySelectorAll(".step")][1]];
  if (!prev) { prev = stepButton(-1); wrap.prepend(prev); }
  if (!next) { next = stepButton(1); wrap.appendChild(next); }
  prev.removeAttribute("id"); next.removeAttribute("id");
  sel.classList.add("day-pick");
  const flagNote = document.createElement("p");
  flagNote.className = "day-flag"; flagNote.setAttribute("role", "status"); flagNote.hidden = true;
  wrap.after(flagNote);
  let days = [], value = null, flagged = {};
  const sync = () => {
    sel.value = value || "";
    const i = days.indexOf(value);
    prev.disabled = i <= 0; next.disabled = i < 0 || i >= days.length - 1;
    prev.title = prev.disabled ? "No earlier day with data" : `Previous day (${dayLabel(days[i - 1])}) · ← key`;
    next.title = next.disabled ? "No later day with data yet" : `Next day (${dayLabel(days[i + 1])}) · → key`;
    const m = flagged[value];
    flagNote.hidden = !m;
    if (m) flagNote.innerHTML = `<strong>Data check failed.</strong> ${m.map(esc).join(" ")} Treat this day's numbers with care.`;
  };
  const fill = () => {
    sel.innerHTML = days.slice().reverse().map((d) => {
      const extra = opts.note ? opts.note(d) : "";
      return `<option value="${d}">${esc(dayLabel(d))}${extra ? ` · ${esc(extra)}` : ""}${flagged[d] ? " · ⚠ data check failed" : ""}</option>`;
    }).join("");
  };
  const api = {
    get: () => value,
    set(d) { value = pickDay(days, d); sync(); return value; },
    setDays(list, d) { days = opts.all ? list.slice() : fromStart(list); fill(); return api.set(d === undefined ? value : d); },
    step(dir) {
      const i = days.indexOf(value) + dir;
      if (i < 0 || i >= days.length) return;
      value = days[i]; sync();
      if (opts.onChange) opts.onChange(value);
    },
  };
  sel.addEventListener("change", () => { value = sel.value; sync(); if (opts.onChange) opts.onChange(value); });
  prev.addEventListener("click", () => api.step(-1));
  next.addEventListener("click", () => api.step(1));
  // the dropdown itself: left/right step a day (some browsers would otherwise move the selection
  // the other way, the list being newest first)
  sel.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault(); e.stopPropagation();
    api.step(e.key === "ArrowLeft" ? -1 : 1);
  });
  if (opts.main) mainPickers.push(api);
  dayFlags().then((f) => { flagged = f || {}; if (Object.keys(flagged).length) { fill(); sync(); } });
  api.setDays(opts.days || [], opts.value);
  return api;
}
// page-wide arrow keys for the page's main picker, except while typing, on a slider, in another
// dropdown, or with a modifier held (browser back/forward, word jumps)
document.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || mainPickers.length !== 1) return;
  const t = e.target;
  if (t && t.closest && t.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='slider'], [role='radiogroup'], [role='listbox'], [role='combobox']")) return;
  e.preventDefault();
  mainPickers[0].step(e.key === "ArrowLeft" ? -1 : 1);
});

function init() { initPins(); watchDownloads(); addPanelLinks(); initCopyLink(); }

// a chart's one-line caption, with the method kept behind "How it's built" (a details element after it)
function setNote(el, caption, how) {
  if (!el) return;
  el.textContent = caption || "";
  let d = el.nextElementSibling;
  if (!(d && d.matches("details.how"))) {
    if (!how) return;
    d = document.createElement("details");
    d.className = "how";
    d.innerHTML = '<summary>How it\'s built</summary><p class="note"></p>';
    el.after(d);
  }
  d.hidden = !how;
  if (!how) return;
  // a blank line in the text starts a new paragraph
  const paras = how.split(/\n\s*\n/);
  d.querySelectorAll("p.note").forEach((p, i) => { if (i) p.remove(); });
  const first = d.querySelector("p.note");
  first.textContent = paras[0];
  paras.slice(1).forEach((t) => { const p = document.createElement("p"); p.className = "note"; p.textContent = t; d.append(p); });
}

// ---- wind and solar curtailment by hour, one day ---------------------------------------
// Shared by Renewables ("Curtailment by hour, one day") and Real-time offers. `c` is
// curve_trends' "curt" key; its hourly rows already pick the 60-day disclosure where the day has
// it and the 2-day estimate otherwise. opts.hour marks the selected hour (the other hours are
// lighter) and opts.onPick(hour) makes a click pick the hour.
const CURT_TECHS = [
  { id: "wind", label: "Wind", color: "--c3" },
  { id: "solar", label: "Solar", color: "--c4" },
];
function drawCurtailDay(el, legendEl, noteEl, c, day, opts = {}) {
  const fmtMW = d3.format(",.0f"), fmtPct = d3.format(".0%");
  const fmtPrice = (v) => (v == null || isNaN(v) ? "–" : d3.format("$,.2f")(v));
  const heLabel = (h) => `HE ${String(h + 1).padStart(2, "0")}`;
  const sel = opts.hour == null ? null : opts.hour;
  if (legendEl) legendEl.innerHTML = CURT_TECHS.map((s) => `<span><span class="sw" style="background:var(${s.color})"></span>${s.label}</span>`).join("");
  const empty = (msg) => { el.innerHTML = `<p class="empty">${msg}</p>`; if (noteEl) noteEl.textContent = ""; };
  if (!c) return empty("No curtailment data yet. It is built by the data update workflow.");
  const ci = Object.fromEntries(c.hours.columns.map((k, i) => [k, i]));
  const rows = c.hours.rows.filter((r) => r[ci.date] === day);
  const byH = new Map(rows.map((r) => [r[ci.hour], r]));
  const by = CURT_TECHS.map((t) => d3.range(24).map((h) => { const r = byH.get(h); return r && r[ci[t.id]] != null ? { c: r[ci[t.id]], a: r[ci[t.id + "_avail"]] } : null; }));
  const src = rows.length ? rows[0][ci.src] : null;
  const srcName = { "60d": "60-day disclosure", "2d": "2-day reports, estimated" };
  if (!rows.length) return empty("No curtailment data for this day yet. The 2-day generation summary fills in recent days once the data update has fetched it.");
  if (noteEl) noteEl.textContent = `${day}${sel == null ? "" : ` · HE ${sel + 1}`} · ${srcName[src] || src}`;
  const hp = d3.range(24).map((h) => { const r = byH.get(h); return r ? r[ci.lambda] : null; });
  const w = Math.max(280, el.clientWidth || 600);
  const m = { t: 14, r: 16, b: 26, l: 64 }, H = 200;
  const x = d3.scaleBand().domain(d3.range(1, 25)).range([m.l, w - m.r]).paddingInner(0.15);
  const xc = d3.scaleLinear().domain([1, 24]).range([x(1) + x.bandwidth() / 2, x(24) + x.bandwidth() / 2]);
  const tot = d3.range(24).map((h) => d3.sum(by, (r) => (r[h] ? r[h].c : 0)));
  const y = d3.scaleLinear().domain([0, Math.max(100, d3.max(tot))]).nice().range([H - m.b, m.t]);
  const svg = d3.create("svg").attr("viewBox", `0 0 ${w} ${H}`);
  svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4).tickSize(-(w - m.l - m.r)).tickFormat(""));
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`).call(d3.axisBottom(x).tickValues([1, 4, 8, 12, 16, 20, 24]).tickFormat((d) => "HE" + d).tickSizeOuter(0));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(axisFmt(d3.axisLeft(y), 4).tickSizeOuter(0));
  svg.append("text").attr("class", "axis-title").attr("x", m.l).attr("y", 10).text("Curtailed MW, hourly average");
  d3.range(24).forEach((h) => {
    let acc = 0;
    CURT_TECHS.forEach((t, j) => {
      const r = by[j][h];
      if (!r || !r.c) return;
      svg.append("rect").attr("x", x(h + 1)).attr("width", x.bandwidth()).attr("y", y(acc + r.c)).attr("height", Math.max(0, y(acc) - y(acc + r.c) - 1))
        .attr("fill", css(t.color)).attr("opacity", sel == null || h === sel ? 1 : 0.5);   // the selected hour stands out
      acc += r.c;
    });
  });
  const cell = (j, h) => { const r = by[j][h]; return r ? `${fmtMW(r.c)} MW <span class="muted">of ${fmtMW(r.a)} (${r.a > 0 ? fmtPct(r.c / r.a) : "–"})</span>` : "–"; };
  const tip = (h) => `<h4>${heLabel(h)}</h4>System lambda: ${fmtPrice(hp[h])}<table>` +
    CURT_TECHS.map((t, j) => `<tr><td><span class="sw" style="background:var(${t.color})"></span></td><td>${t.label}</td><td class="n">${cell(j, h)}</td></tr>`).join("") + "</table>" +
    (src === "2d" ? `<p class="tip-body">Estimated from the 2-day reports until this day's 60-day disclosure is out.</p>` : "");
  const hourAt = (ev) => Math.max(0, Math.min(23, Math.round(xc.invert(d3.pointer(ev)[0])) - 1));
  const cross = svg.append("line").attr("class", "crosshair").attr("y1", m.t).attr("y2", H - m.b).style("display", "none");
  const hit = svg.append("rect").attr("x", m.l).attr("y", m.t).attr("width", w - m.l - m.r).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("pointermove", (ev) => { const i = hourAt(ev); cross.style("display", null).attr("x1", xc(i + 1)).attr("x2", xc(i + 1)); showTip(ev, tip(i)); })
    .on("pointerleave", () => { cross.style("display", "none"); hideTip(); });
  if (opts.onPick) {
    svg.attr("data-nopin", "");   // a click here picks the hour
    hit.style("cursor", "pointer").on("click", (ev) => opts.onPick(hourAt(ev)));
  }
  el.replaceChildren(svg.node());
  const cols = ["hour_ending", "System lambda mean"];
  CURT_TECHS.forEach((t) => cols.push(`${t.label} curtailed MW (${src})`, `${t.label} available MW (${src})`));
  setCSV(el, cols, d3.range(24).map((h) => [h + 1, hp[h], ...CURT_TECHS.flatMap((t, j) => { const r = by[j][h]; return [r ? r.c : null, r ? r.a : null]; })]),
    `Wind and solar curtailment ${day}`);
}

// on/off dots, the same on every chart: filled when the unit was online, hollow when offline
function onOffDot(sel, on, r = 3.5) {
  return sel.attr("r", r).attr("fill", css(on ? "--ink" : "--surface")).attr("stroke", css("--ink")).attr("stroke-width", 1.5);
}
const onOffLegend = (on = "Online", off = "Offline") => `<span><span class="sw sw-on"></span>${on}</span><span><span class="sw sw-off"></span>${off}</span>`;
// hours ERCOT had a unit committed by RUC (data/unit_hours_60d.json.gz "ruc", pipeline/intraday.py):
// Map date -> [hour ending, ...], the named configurations merged.  Purple (--c7) everywhere: red
// is kept for surprises.  RUC days are left out of the decision charts' "called right" counts.
function rucDays(uh, names) {
  const out = new Map();
  for (const n of names) for (const [d, hs] of uh?.ruc?.[n] || []) out.set(d, [...new Set([...(out.get(d) || []), ...hs])].sort((a, b) => a - b));
  return out;
}
const rucRing = (sel, r) => sel.attr("r", r).attr("fill", "none").attr("stroke", css("--c7")).attr("stroke-width", 2).attr("pointer-events", "none");
const rucLegend = (label = "ERCOT committed it (RUC)") => `<span><span class="sw sw-ruc"></span>${label}</span>`;
const rucNote = (n, what = "days") => (n ? ` ${n} ${what} ERCOT committed it by RUC (purple ring) are left out of these counts: RUC is ERCOT's call, not the operator's.` : "");
// "Peaker" is how a unit runs, whatever its technology: the groups file's flag (pipeline/groups.py
// is_peaker, groups_60d units[9]), shown as a tag beside the unit's group
const peakerNote = (G) => { const p = G?.peaker || { share: 0.3, run_h: 16 };
  return `Runs like a peaker: online under ${Math.round(p.share * 100)}% of available hours, at most ${+p.run_h} hours a day when on`; };
const isPeaker = (G, name) => !!G?.units?.[name]?.[9];
const peakerTag = (G, name) => (isPeaker(G, name) ? ` <span class="tag" title="${peakerNote(G)}">Peaker</span>` : "");
// units inside a private use network (data/pun.json.gz, pipeline/pun.py): {resource: substation}, loaded
// once; a PUN unit's HSL and output are what its site exports after its own load
let punPromise = null;
const punUnits = () => (punPromise = punPromise || tryJSON("data/pun.json.gz").then((p) => (p && p.resources) || {}));
const PUN_NOTE = "Inside a private use network (PUN): an industrial or private site whose own load is served behind ERCOT's meter, so its HSL, offers and output are what the site exports after that load (ERCOT PUN Capacity Report)";
const punTag = (P, name) => (P && P[name] ? ` <span class="tag" title="${PUN_NOTE}">PUN</span>` : "");
// Numbers that are compared share one unit and one number of decimals (site writing standard):
// fmtPair([35.2, 21, 53.4], "$/MWh") -> ["$35/MWh", "$21/MWh", "$53/MWh"]; fmtPair([0.377, 0.12], "%") -> ["38%", "12%"].
// unit: "$/MWh" | "$/MMBtu" | "$/MW" | "$" | "%" (values are fractions) | any other suffix ("GW", "MW", "GWh", "TWh", "h").
// Decimals: opts.dp, else 0 when the largest magnitude is 10 or more, otherwise 1. Negatives get a true minus sign.
function fmtPair(vals, unit, opts = {}) {
  const pct = unit === "%", xs = vals.map((v) => (v == null || isNaN(v) ? null : pct ? v * 100 : +v));
  const big = d3.max(xs, (v) => (v == null ? null : Math.abs(v))) || 0;
  const dp = opts.dp ?? (big >= 10 ? 0 : 1), num = d3.format(`,.${dp}f`);
  return xs.map((v) => {
    if (v == null) return "–";
    const n = num(Math.abs(v)), sign = v < 0 && +n.replace(/,/g, "") !== 0 ? "−" : "";
    if (unit.startsWith("$")) return `${sign}$${n}${unit.slice(1)}`;
    if (pct) return `${sign}${n}%`;
    return `${sign}${n}${unit ? ` ${unit}` : ""}`;
  });
}
// The hourly unit file (data/60d-units/<date>) has one row per combined-cycle configuration, each
// with its output and limits averaged over the SCED runs that configuration was in.  In an hour a
// train changes configuration it has several rows, and adding them counts the train more than once
// (two or three sets of limits, each configuration's output as if it ran the whole hour).  This
// returns the file with those hours' rows rewritten so that adding a train's rows is right: each
// configuration's output and base point weighted by its share of the hour's runs, and the limits,
// online share and ramping share carried once, on the configuration that ran most of the hour.
function trainHours(f) {
  if (!f || !f.rows || f._trainHours) return f;
  const ci = Object.fromEntries(f.columns.map((c, i) => [c, i + 2]));
  const by = new Map();
  f.rows.forEach((r, i) => {
    const m = /^(.*_CC\d+)_/.exec(f.units[r[0]][0]);
    if (!m) return;
    const k = m[1] + "|" + r[1];
    (by.get(k) || by.set(k, []).get(k)).push(i);
  });
  const rows = f.rows.slice();
  by.forEach((ix) => {
    if (ix.length < 2) return;
    const sh = ix.map((i) => f.rows[i][ci.online_share] || 0), tot = d3.sum(sh), norm = Math.max(1, tot);
    let top = 0;
    ix.forEach((i, j) => { if (sh[j] > sh[top] || (sh[j] === sh[top] && (f.rows[i][ci.output] || 0) > (f.rows[ix[top]][ci.output] || 0))) top = j; });
    const ramp = d3.sum(ix, (i) => f.rows[i][ci.ramp_share] || 0);
    ix.forEach((i, j) => {
      const r = f.rows[i].slice(), w = sh[j] / norm;
      ["output", "base_point"].forEach((c) => { if (r[ci[c]] != null) r[ci[c]] = r[ci[c]] * w; });
      if (j === top) { r[ci.online_share] = Math.min(1, tot); r[ci.ramp_share] = Math.min(1, ramp); }
      else { r[ci.online_share] = 0; r[ci.ramp_share] = 0; r[ci.hsl] = null; r[ci.lsl] = null; }
      rows[i] = r;
    });
  });
  return { ...f, rows, _trainHours: true };
}

// The site's outage rule (pipeline/groups.py rewrite_outages, outage_ruled): on one unit's hourly
// states ("m"/"a" running, "0" offline, "o" outage, "-" no data, as an array), a single offline
// hour inside a combined-cycle train is a configuration change, and any non-running spell that is
// mostly outage, or has fewer than OUT_MIN_H OFF hours around an outage, is an outage throughout
// (for coal any outage hour does it). Returns a new array; the OFF hours it turned into outage are
// what a unit reported around an outage, so a return from them is not a decision.
const OUT_MIN_H = 2, OUT_ANY = new Set(["coal"]);
function ruleOutages(src, tech) {
  const st = Array.from(src), N = st.length, run = (c) => c === "m" || c === "a";
  if (tech === "combined_cycle") for (let k = 1; k < N - 1; k++) if (st[k] === "0" && run(st[k - 1]) && run(st[k + 1])) st[k] = "m";
  for (let k = 0; k < N;) {
    if (run(st[k])) { k++; continue; }
    let j = k, off = 0, out = 0;
    while (j < N && !run(st[j])) { if (st[j] === "0") off++; else if (st[j] === "o") out++; j++; }
    if (out && (off < OUT_MIN_H || out > off || OUT_ANY.has(tech))) for (let i = k; i < j; i++) if (st[i] === "0") st[i] = "o";
    k = j;
  }
  return st;
}

// Starts on outage-ruled hourly states (pipeline/wear.py, the same rule): each non-running spell
// that follows a running hour and ends in one is a start by choice when it holds at least OUT_MIN_H
// OFF hours and no more missing hours than OFF hours, else a return from an outage when it holds an
// outage hour (anything else, a blip or a gap in the data, is not counted). -> [{k, kind: "choice" |
// "outage", off: hours offline before it}] with k the index of the first running hour.
function hourlyStarts(st) {
  const out = [], N = st.length, run = (c) => c === "m" || c === "a";
  for (let k = 1; k < N;) {
    if (run(st[k]) || !run(st[k - 1])) { k++; continue; }
    let j = k, off = 0, o = 0, gap = 0;
    while (j < N && !run(st[j])) { if (st[j] === "0") off++; else if (st[j] === "o") o++; else gap++; j++; }
    if (j < N) {
      if (off >= OUT_MIN_H && gap <= off) out.push({ k: j, kind: "choice", off: j - k });
      else if (o) out.push({ k: j, kind: "outage", off: j - k });
    }
    k = j;
  }
  return out;
}

// One day's start-up cost for a unit in data/econ/<tech> (pipeline/econ.py): its starts split by how
// long it was offline (starts_inter after more than 8 hours, starts_cold after more than 24, the rest
// hot), each class at the unit's own day-ahead start offer for it when `own` and it filed one, else
// the generic cost p.start (hot), p.start_inter, p.start_cold. -> {cost, n, estimated: a generic
// cost was used for at least one start}
function startCost(u, i, p, own) {
  const n = (u.starts && u.starts[i]) || 0;
  if (!n) return { cost: 0, n: 0, estimated: false };
  const ni = (u.starts_inter && u.starts_inter[i]) || 0, nc = (u.starts_cold && u.starts_cold[i]) || 0, nh = Math.max(0, n - ni - nc);
  let cost = 0, estimated = false;
  for (const [k, gen, cnt] of [["start_hot", p.start, nh], ["start_inter", p.start_inter ?? p.start, ni], ["start_cold", p.start_cold ?? p.start, nc]]) {
    if (!cnt) continue;
    const o = own && u[k] ? u[k][i] : null;
    if (o == null) estimated = true;
    cost += cnt * (o != null ? o : gen);
  }
  return { cost, n, estimated };
}

window.CX = { ruleOutages, hourlyStarts, startCost, OUT_MIN_H, trainHours, fmtPair, dayPicker, dayLabel, latest60, pickDay, isPeaker, peakerTag, peakerNote, punUnits, punTag, PUN_NOTE, onOffDot, onOffLegend, rucDays, rucRing, rucLegend, rucNote, fromStart, SITE_START, setNote, getJSON, tryJSON, priceCorrection, correctedDays, correctionNote, showTip, hideTip, clearPins, setCSV, readHash, writeHash, init, panelFromLink, css, esc, tickFormat, fmtKind, axisFmt, unitIndex, unitPageURL, findUnits, matchedOn, drawCurtailDay };
})();
