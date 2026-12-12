"use strict";

/* ============================================================================
   PRODUCT CONFIG — the single place to rename the product.
   The document title, header, hero, methodology and footer all read from here.
   ========================================================================== */
const PRODUCT = Object.freeze({
  name: "SolTide",
  descriptor: "Solana Trading Intelligence",
  tagline: "See the money flow before the price wave.",
});

const STORAGE = Object.freeze({
  watchlist: "trading-intelligence.watchlist.v1",
  alertSettings: "trading-intelligence.alert-settings.v1",
  alerts: "trading-intelligence.alerts.v1",
});
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const state = {
  scanner: null,
  pools: [],
  detail: null,
  detailRequest: 0,
  chartPoints: [],
  watchlist: readStorage(STORAGE.watchlist, []),
  alerts: readStorage(STORAGE.alerts, []),
  alertSettings: { alpha: 60, risk: 70, move: 20, ...readStorage(STORAGE.alertSettings, {}) },
};
// localStorage is untrusted (older versions, manual edits, corruption):
// a single null entry used to throw in init() before the scanner ever loaded.
state.watchlist = (Array.isArray(state.watchlist) ? state.watchlist : [])
  .filter((i) => i && typeof i === "object" && BASE58.test(i.mint || ""))
  .map((i) => ({ mint: i.mint,
    poolAddress: BASE58.test(i.poolAddress || "") ? i.poolAddress : "",
    symbol: typeof i.symbol === "string" ? i.symbol.slice(0, 64) : "",
    name: typeof i.name === "string" ? i.name.slice(0, 128) : "",
    addedAt: typeof i.addedAt === "string" ? i.addedAt : null }));
state.alerts = (Array.isArray(state.alerts) ? state.alerts : [])
  .filter((a) => a && typeof a === "object" && typeof a.message === "string")
  .slice(0, 30);
for (const [k, d] of [["alpha", 60], ["risk", 70], ["move", 20]]) {
  const v = Number(state.alertSettings[k]);
  state.alertSettings[k] = Number.isFinite(v) && v >= 0 ? (k === "move" ? v : Math.min(100, v)) : d;
}

/* ------------------------------ Safe primitives ------------------------------ */

function readStorage(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}
function writeStorage(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: keep in-memory state */ }
}
/** Escape every API/user string before it enters HTML, including attributes. */
function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function obj(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function arr(value) { return Array.isArray(value) ? value : []; }
function text(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}
function num(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
function firstNum(...values) {
  for (const value of values) { const parsed = num(value); if (parsed !== null) return parsed; }
  return null;
}
function firstText(...values) {
  for (const value of values) { const parsed = text(value); if (parsed) return parsed; }
  return "";
}
function clamp(value, min = 0, max = 100) {
  const parsed = num(value);
  return parsed === null ? null : Math.min(max, Math.max(min, parsed));
}
function parseTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" || /^\d+(\.\d+)?$/.test(String(value).trim())) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    const ms = n < 1e12 ? n * 1000 : n; // seconds vs milliseconds
    // Out-of-range values make Intl.DateTimeFormat throw and brick a render.
    return ms > 0 && ms < 4102444800000 ? ms : null; // before 2100
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 && parsed < 4102444800000 ? parsed : null;
}

/* ------------------------------ Formatting ------------------------------ */

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const plain = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
function fmtUsd(value) {
  const n = num(value);
  if (n === null) return "—";
  const sign = n < 0 ? "−" : "";
  if (n !== 0 && Math.abs(n) < 0.01) return `${sign}${fmtPrice(Math.abs(n))}`; // not "$0"
  return `${sign}$${compact.format(Math.abs(n))}`;
}
function fmtPrice(value) {
  const n = num(value);
  if (n === null) return "—";
  if (n === 0) return "$0";
  const abs = Math.abs(n);
  if (abs >= 1000) return `$${plain.format(n)}`;
  if (abs >= 1) return `$${n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  if (abs >= 0.0001) return `$${n.toPrecision(4)}`;
  return `$${n.toExponential(3)}`;
}
function fmtNum(value) {
  const n = num(value);
  return n === null ? "—" : compact.format(n);
}
function fmtPct(value, { signed = true } = {}) {
  const n = num(value);
  if (n === null) return "—";
  const body = Math.abs(n) >= 10000 ? compact.format(n) : n.toFixed(Math.abs(n) >= 100 ? 0 : 1);
  return `${signed && n > 0 ? "+" : ""}${body}%`;
}
function fmtRate(value) {
  const n = num(value);
  if (n === null) return "—";
  // Contract is a ratio (win rate 0-1, return-on-bought can exceed 1 or go
  // negative): 2.5 is 250%, not 2.5%.
  return `${(n * 100).toFixed(1)}%`;
}
function fmtScore(value) {
  const n = num(value);
  return n === null ? "—" : String(Math.round(n));
}
function fmtPoints(value) {
  const n = num(value);
  if (n === null) return "—";
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}
function fmtDateTime(value) {
  const ms = parseTime(value);
  if (ms === null) return "time not returned";
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short",
  }).format(ms);
}
function fmtRelative(value) {
  const ms = parseTime(value);
  if (ms === null) return "";
  const seconds = Math.round((Date.now() - ms) / 1000);
  if (seconds < -60) return "timestamp is in the future";
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min ago`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1).replace(/\.0$/, "")} h ago`;
  return `${(seconds / 86400).toFixed(1).replace(/\.0$/, "")} d ago`;
}
function fmtAge(value, reference) {
  const ms = parseTime(value);
  if (ms === null) return "—";
  // Age as of the data fetch, so an old snapshot is never re-dated to "now"
  // (the server scores the scanner against the snapshot clock too).
  const minutes = Math.max(0, ((parseTime(reference) ?? Date.now()) - ms) / 60000);
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < 1440) return `${(minutes / 60).toFixed(1).replace(/\.0$/, "")}h`;
  if (minutes < 43200) return `${(minutes / 1440).toFixed(1).replace(/\.0$/, "")}d`;
  return `${Math.round(minutes / 43200)}mo`;
}
function shortAddress(value) {
  const s = text(value);
  return s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-6)}` : s;
}
function prettyKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ").replaceAll("-", " ")
    .replace(/\busd\b/i, "USD").replace(/\bpct\b/i, "%").replace(/\brpc\b/i, "RPC")
    .replace(/^./, (c) => c.toUpperCase());
}
function directionClass(value) {
  const n = num(value);
  return n === null || n === 0 ? "" : n > 0 ? "positive" : "negative";
}

/* ------------------------------ Contract accessors ------------------------------ */

function scoreValue(score) {
  if (typeof score === "number" || typeof score === "string") return num(score);
  return num(obj(score).score);
}
function componentsOf(score) { return arr(obj(score).components).map(obj); }
function poolMint(pool) { return firstText(obj(pool).base?.mint, obj(pool).mint, obj(pool).tokenMint); }
function poolSymbol(pool) { return firstText(obj(pool).base?.symbol, obj(pool).symbol) || "Unknown token"; }
function poolName(pool) { return firstText(obj(pool).base?.name, obj(pool).tokenName, obj(pool).name); }
function poolDex(pool) { return firstText(obj(pool).dexName, obj(pool).dexId, obj(pool).dex) || "DEX not returned"; }
function screenOf(pool) { return obj(obj(pool).screen); }
function windowValue(pool, field, windowName) { return num(obj(obj(pool)[field])[windowName]); }
function buyPressure(pool) {
  const h1 = obj(obj(obj(pool).transactions).h1);
  const buys = num(h1.buys), sells = num(h1.sells);
  if (buys !== null && sells !== null && buys + sells > 0) return (buys / (buys + sells)) * 100;
  const fallback = num(screenOf(pool).buyPressureH1);
  if (fallback === null) return null;
  return Math.abs(fallback) <= 1 ? fallback * 100 : fallback;
}
function itemText(item) {
  if (typeof item === "string") return item;
  const o = obj(item);
  return firstText(o.text, o.evidence, o.explanation, o.label, o.message, o.reason, o.value, o.key);
}
function sourceNames(sources) {
  if (typeof sources === "string") return sources;
  return arr(sources).map((s) => typeof s === "string" ? s : firstText(obj(s).name, obj(s).source, obj(s).id)).filter(Boolean).join(", ");
}
function notesOf(meta) {
  const notes = obj(meta).notes;
  if (typeof notes === "string") return notes ? [notes] : [];
  return arr(notes).map(itemText).filter(Boolean);
}
function apiCallCount(meta) {
  const calls = obj(meta).apiCalls; // server sends an array of call records
  return Array.isArray(calls) ? calls.length : num(calls);
}
function panelStatus(meta, key) {
  const panel = obj(obj(obj(meta).panels)[key]);
  return { status: firstText(panel.status), reason: firstText(panel.reason, panel.message) };
}
function statusChip(status, fallback = "not reported") {
  const s = text(status).toLowerCase();
  if (!s) return `<span class="chip">${esc(fallback)}</span>`;
  const cls = s === "ok" ? "chip-ok" : s === "error" ? "chip-bad" : "chip-warn";
  return `<span class="chip ${cls}">${esc(s)}</span>`;
}
function missingItems(score) {
  const out = [];
  for (const component of componentsOf(score)) {
    const status = text(component.status).toLowerCase();
    if (status && status !== "ok") out.push(`${firstText(component.label, component.key) || "Component"} — ${status}`);
  }
  for (const item of arr(obj(score).missing)) {
    const label = itemText(item);
    if (label && !out.some((x) => x.toLowerCase().includes(label.toLowerCase()))) out.push(label);
  }
  return out;
}

/* ------------------------------ Network ------------------------------ */

async function fetchJson(url, options) {
  let response;
  try {
    response = await fetch(url, { headers: { Accept: "application/json" }, ...options });
  } catch {
    throw new Error("The local server could not be reached. Check that the app server is running, then try again.");
  }
  let body = null;
  try { body = await response.json(); } catch { /* handled below */ }
  if (!response.ok) {
    const detail = firstText(obj(body).message, obj(body).error, obj(body).reason);
    const error = new Error(detail || `The server returned HTTP ${response.status}.`);
    error.status = response.status;
    error.body = body;
    throw error;
  }
  if (!body || typeof body !== "object") throw new Error("The server returned an unreadable response.");
  return body;
}

function stateCard(kind, title, body, action = "") {
  const icon = kind === "loading" ? '<span class="spinner" aria-hidden="true"></span>'
    : `<span class="state-icon" aria-hidden="true">${kind === "error" ? "!" : "◎"}</span>`;
  return `<div class="state-card ${kind === "error" ? "state-error" : ""}" ${kind === "loading" ? 'role="status"' : ""}>
    ${icon}<div><strong>${esc(title)}</strong><p>${esc(body)}</p>${action}</div></div>`;
}
function applyBars(root = document) {
  // Widths are applied through CSSOM so the strict CSP needs no inline styles.
  $$("[data-bar-width]", root).forEach((bar) => {
    bar.style.width = `${clamp(bar.dataset.barWidth) ?? 0}%`;
  });
}
let toastTimer;
function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
}

/* ------------------------------ Scanner ------------------------------ */

async function loadScanner({ announce = false } = {}) {
  const region = $("#scanner-region");
  region.setAttribute("aria-busy", "true");
  if (!state.scanner) {
    region.innerHTML = stateCard("loading", "Loading the current scan…",
      "Reading cached pool data and scoring it locally. No placeholder tokens are shown.");
  }
  try {
    const data = await fetchJson("/api/scanner");
    acceptScanner(data);
    if (announce) toast("Scanner updated from the server cache.");
    return true;
  } catch (error) {
    region.innerHTML = stateCard("error", "The scanner is unavailable right now.",
      `${error.message} Nothing has been substituted for the missing market data.`,
      '<p><button class="button button-secondary button-small" type="button" data-action="retry-scanner">Try again</button></p>');
    renderStatusError(error);
    return false;
  } finally {
    region.setAttribute("aria-busy", "false");
  }
}

function acceptScanner(data) {
  state.scanner = obj(data);
  state.pools = arr(state.scanner.pools).map(obj);
  renderStatus();
  populateDexFilter();
  checkAlerts();
  renderScanner();
  renderWatchlist();
  renderAlerts();
}

function renderStatusError(error) {
  $("#status-bar").innerHTML = `
    <div class="status-item"><span class="status-label">Data mode</span><strong><span class="mode-badge mode-error">unavailable</span></strong></div>
    <div class="status-item"><span class="status-label">Snapshot</span><strong>No data returned</strong><small>${esc(error.message)}</small></div>
    <div class="status-item"><span class="status-label">Coverage</span><strong>—</strong></div>
    <div class="status-item"><span class="status-label">Sources</span><strong>CoinGecko · GeckoTerminal</strong></div>`;
  $("#status-notes").innerHTML = "";
}

function renderStatus() {
  const meta = obj(state.scanner?.meta);
  const mode = firstText(meta.mode, meta.serverMode) || "mode not returned";
  const serverMode = text(meta.serverMode);
  const fetchedAt = meta.fetchedAt;
  const sol = obj(state.scanner?.sol);
  const solPrice = firstNum(state.scanner?.sol, sol.priceUsd, sol.price, sol.usd, sol.currentPriceUsd);
  const solChange = firstNum(sol.change24hPct, sol.priceChange24hPct, sol.change24h, sol.h24);
  const apiCalls = apiCallCount(meta);
  const cooldown = num(meta.refreshCooldownSeconds);
  const sources = sourceNames(meta.sources);
  // /api/scanner always serves the server's cached snapshot (bundled or last
  // refresh); "keyless" alone read as live.
  const modeClass = "mode-snapshot";

  $("#status-bar").innerHTML = `
    <div class="status-item">
      <span class="status-label">Data mode</span>
      <strong><span class="mode-badge ${modeClass}">${esc(mode)} · cached snapshot</span></strong>
      ${serverMode && serverMode !== mode ? `<small>Server: ${esc(serverMode)}</small>` : ""}${text(meta.snapshotOrigin) ? `<small>Origin: ${esc(text(meta.snapshotOrigin))}</small>` : ""}
    </div>
    <div class="status-item">
      <span class="status-label">Snapshot fetched</span>
      <strong>${esc(fmtDateTime(fetchedAt))}</strong>
      <small>${esc(fmtRelative(fetchedAt) || "Freshness could not be calculated")}</small>
    </div>
    <div class="status-item">
      <span class="status-label">Coverage</span>
      <strong>${state.pools.length} Solana pools</strong>
      <small title="${esc(sources)}">${esc(sources ? (sources.length > 110 ? `${sources.slice(0, 107)}…` : sources) : "Source list not returned")}</small>
    </div>
    <div class="status-item">
      <span class="status-label">${solPrice !== null ? "SOL reference" : "API budget"}</span>
      <strong>${solPrice !== null ? esc(fmtPrice(solPrice)) : apiCalls === null ? "—" : `${apiCalls} calls`}</strong>
      <small>${solPrice !== null
        ? `${solChange === null ? "24h change not returned" : `24h ${fmtPct(solChange)}`}${apiCalls === null ? "" : ` · ${apiCalls} API calls`}`
        : cooldown === null ? "Server-side cache and cooldown" : `Refresh cooldown ${cooldown}s`}</small>
    </div>`;

  const notes = notesOf(meta);
  $("#status-notes").innerHTML = notes.length
    ? `<div class="notes"><strong>Coverage notes</strong><ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></div>` : "";
  $("#scanner-credit-time").textContent = parseTime(fetchedAt)
    ? `fetched ${fmtDateTime(fetchedAt)} · ${mode}` : "";
  $("#refresh-hint").textContent = cooldown === null
    ? "Refreshes are rate-guarded on the server."
    : `Rate-guarded on the server · ${cooldown}s cooldown. A 429 stops the provider; it is never retried automatically.`;
}

function populateDexFilter() {
  const select = $("#filter-dex");
  const selected = select.value;
  const dexes = [...new Map(state.pools.map((pool) => {
    const id = firstText(pool.dexId, pool.dexName, pool.dex);
    return [id, poolDex(pool)];
  }).filter(([id]) => id)).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  select.innerHTML = '<option value="">All DEXes</option>' +
    dexes.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join("");
  if (dexes.some(([id]) => id === selected)) select.value = selected;
}

function filteredPools() {
  const query = $("#filter-search").value.trim().toLowerCase();
  const dex = $("#filter-dex").value;
  // Typed values can bypass min/max attributes; a negative max FDV would
  // silently empty the table.
  const nonNeg = (v) => { const n = num(v); return n === null ? null : Math.max(0, n); };
  const minLiquidity = nonNeg($("#filter-liquidity").value);
  const maxFdv = nonNeg($("#filter-fdv").value);
  const minAlpha = clamp($("#filter-alpha").value);
  const pools = state.pools.filter((pool) => {
    const haystack = [poolSymbol(pool), poolName(pool), poolMint(pool), pool.poolAddress, poolDex(pool), pool.dexId]
      .map((v) => text(v).toLowerCase()).join(" ");
    if (query && !haystack.includes(query)) return false;
    if (dex && firstText(pool.dexId, pool.dexName, pool.dex) !== dex) return false;
    if (minLiquidity !== null && (num(pool.reserveUsd) === null || num(pool.reserveUsd) < minLiquidity)) return false;
    if (maxFdv !== null && (num(pool.fdvUsd) === null || num(pool.fdvUsd) > maxFdv)) return false;
    if (minAlpha !== null && (scoreValue(screenOf(pool).alpha) ?? -Infinity) < minAlpha) return false;
    return true;
  });

  const getters = {
    alpha: (p) => scoreValue(screenOf(p).alpha),
    early: (p) => scoreValue(screenOf(p).early),
    momentum: (p) => scoreValue(screenOf(p).momentum),
    confidence: (p) => scoreValue(screenOf(p).confidence),
    risk: (p) => scoreValue(screenOf(p).risk),
    liquidity: (p) => num(p.reserveUsd),
    volume1h: (p) => windowValue(p, "volumeUsd", "h1"),
    volume24h: (p) => windowValue(p, "volumeUsd", "h24"),
    newest: (p) => parseTime(p.poolCreatedAt),
    fdv: (p) => num(p.fdvUsd),
  };
  const sort = $("#filter-sort").value;
  const get = getters[sort] || getters.alpha;
  const ascending = sort === "risk" || sort === "fdv";
  return pools.sort((a, b) => {
    const av = get(a), bv = get(b);
    if (av === null && bv === null) return poolSymbol(a).localeCompare(poolSymbol(b));
    if (av === null) return 1;
    if (bv === null) return -1;
    return ascending ? av - bv : bv - av;
  });
}

function scorePill(value, kind = "alpha", score) {
  const n = num(value);
  if (n === null) return '<span class="score-pill score-low" title="Not returned">—</span>';
  // Unmeasured risk adds no points: scanner risk 0 with 6 unchecked
  // components must never render green/safe.
  const gaps = kind === "risk" && score ? missingItems(score).length : 0;
  const cls = kind === "risk"
    ? n >= 70 ? "score-risk-high" : n >= 40 || gaps ? "score-risk-mid" : "score-high"
    : n >= 60 ? "score-high" : n >= 35 ? "score-mid" : "score-low";
  return gaps
    ? `<span class="score-pill ${cls}" title="Observed risk only: ${gaps} risk check(s) not measured at this stage. A low number is not a safety finding.">${fmtScore(n)}*</span>`
    : `<span class="score-pill ${cls}">${fmtScore(n)}</span>`;
}
function isWatched(mint) { return state.watchlist.some((item) => item.mint === mint); }
function watchButton(pool, small = false) {
  const mint = poolMint(pool);
  if (!mint) return "";
  const watched = isWatched(mint);
  return `<button class="${small ? "icon-button" : "button button-ghost button-small"}" type="button"
    data-action="toggle-watch" data-mint="${esc(mint)}" data-pool="${esc(text(pool.poolAddress))}"
    data-symbol="${esc(poolSymbol(pool))}" data-name="${esc(poolName(pool))}"
    aria-pressed="${watched}" aria-label="${watched ? "Remove" : "Save"} ${esc(poolSymbol(pool))} ${watched ? "from" : "to"} watchlist"
    title="${watched ? "Saved in this browser" : "Save to watchlist"}">${small ? (watched ? "★" : "☆") : (watched ? "★ Saved" : "☆ Watchlist")}</button>`;
}
function analyseButton(pool, label = "Evidence report", cls = "button button-primary button-small") {
  const mint = poolMint(pool);
  if (!mint) return '<span class="chip chip-warn">mint missing</span>';
  return `<button class="${cls}" type="button" data-action="analyse" data-mint="${esc(mint)}"
    data-pool="${esc(text(pool.poolAddress))}">${esc(label)}</button>`;
}

function renderScanner() {
  const region = $("#scanner-region");
  if (!state.scanner) return;
  if (!state.pools.length) {
    region.innerHTML = stateCard("empty", "The scan returned no pools.",
      "The server response was valid but empty, so there is nothing honest to rank. You can still paste a mint above.");
    return;
  }
  const pools = filteredPools();
  if (!pools.length) {
    region.innerHTML = stateCard("empty", "No pools match those filters.",
      `${state.pools.length} pools are in the current scan. Lower the liquidity or Alpha floor, or clear the filters.`,
      '<p><button class="button button-secondary button-small" type="button" data-action="clear-filters">Clear filters</button></p>');
    return;
  }

  const shortlist = [...pools]
    .sort((a, b) => (scoreValue(screenOf(b).alpha) ?? -1) - (scoreValue(screenOf(a).alpha) ?? -1))
    .slice(0, 3);
  const meta = obj(state.scanner.meta);

  region.innerHTML = `
    <div class="results-meta">
      <span><strong>${pools.length}</strong> of ${state.pools.length} pools shown · shortlist = highest provisional scanner Alpha in this filtered set</span>
      <span>Missing detail evidence scores 0 · Risk is separate · Confidence is not probability</span>
    </div>
    <div class="shortlist" aria-label="Shortlist">${shortlist.map(tokenCard).join("")}</div>
    <div class="table-wrap">
      <table>
        <caption>Scanner results from CoinGecko / GeckoTerminal data${parseTime(meta.fetchedAt) ? `, fetched ${esc(fmtDateTime(meta.fetchedAt))}` : ""}. FDV is fully diluted valuation, not verified market cap. Risk marked * has unmeasured checks at scanner stage, so a low number is observed risk only, not safety. Select a report to fetch detail evidence.</caption>
        <thead><tr>
          <th scope="col">Token</th><th scope="col">Alpha</th><th scope="col">Early</th>
          <th scope="col">Momentum</th><th scope="col">Risk</th><th scope="col">Confidence</th>
          <th scope="col">Price</th><th scope="col">1h</th><th scope="col">Liquidity</th>
          <th scope="col">FDV</th><th scope="col">Vol 1h</th><th scope="col">Buy pressure 1h</th>
          <th scope="col">Pool age</th><th scope="col">DEX</th><th scope="col"><span class="visually-hidden">Actions</span></th>
        </tr></thead>
        <tbody>${pools.map(tableRow).join("")}</tbody>
      </table>
    </div>`;
}

function tokenCard(pool, index) {
  const screen = screenOf(pool);
  const evidence = [...arr(obj(screen.early).evidence), ...arr(obj(screen.momentum).evidence)]
    .map(itemText).filter(Boolean)[0];
  const missing = missingItems(screen.confidence);
  const change1h = windowValue(pool, "priceChangePct", "h1");
  return `<article class="token-card">
    <span class="card-rank">Shortlist ${String(index + 1).padStart(2, "0")} · ${esc(poolDex(pool))}</span>
    <div class="token-card-head">
      <div class="token-id">
        <div class="token-symbol">${esc(poolSymbol(pool))}</div>
        <div class="token-name" title="${esc(poolName(pool))}">${esc(poolName(pool) || shortAddress(poolMint(pool)))}</div>
        <div class="mono">${esc(shortAddress(poolMint(pool)))}</div>
      </div>
      <div class="alpha-orb" aria-label="Provisional Alpha Score ${esc(fmtScore(scoreValue(screen.alpha)))} of 100">
        <strong>${fmtScore(scoreValue(screen.alpha))}</strong><small>Alpha</small>
      </div>
    </div>
    <div class="mini-scores">
      ${[["Early", screen.early], ["Momentum", screen.momentum], ["Risk", screen.risk], ["Confidence", screen.confidence]]
        .map(([label, score]) => `<div class="mini-score"><span>${label}</span><strong>${fmtScore(scoreValue(score))}${label === "Risk" && missingItems(score).length ? "*" : ""}</strong></div>`).join("")}
    </div>
    <dl class="card-metrics">
      <div><dt>Price</dt><dd>${esc(fmtPrice(pool.priceUsd))}</dd></div>
      <div><dt>1h change</dt><dd class="${directionClass(change1h)}">${esc(fmtPct(change1h))}</dd></div>
      <div><dt>Liquidity</dt><dd>${esc(fmtUsd(pool.reserveUsd))}</dd></div>
      <div><dt>FDV</dt><dd>${esc(fmtUsd(pool.fdvUsd))}</dd></div>
      <div><dt>Volume 1h</dt><dd>${esc(fmtUsd(windowValue(pool, "volumeUsd", "h1")))}</dd></div>
      <div><dt>Pool age</dt><dd>${esc(fmtAge(pool.poolCreatedAt, obj(state.scanner?.meta).fetchedAt))}</dd></div>
    </dl>
    <p class="card-evidence">${esc(evidence || "Open the evidence report to fetch candles, trades, holders and the full score breakdown.")}</p>
    ${missing.length ? `<div class="chip-row"><span class="chip chip-warn">${missing.length} evidence gap${missing.length === 1 ? "" : "s"} at scanner stage</span></div>` : ""}
    <div class="card-actions">${analyseButton(pool)}${watchButton(pool)}</div>
  </article>`;
}

function tableRow(pool) {
  const screen = screenOf(pool);
  const change1h = windowValue(pool, "priceChangePct", "h1");
  const pressure = buyPressure(pool);
  return `<tr>
    <td><span class="table-token"><strong>${esc(poolSymbol(pool))}</strong>
      <small title="${esc(poolName(pool))}">${esc(poolName(pool) || shortAddress(poolMint(pool)))}</small></span></td>
    <td>${scorePill(scoreValue(screen.alpha))}</td>
    <td>${scorePill(scoreValue(screen.early))}</td>
    <td>${scorePill(scoreValue(screen.momentum))}</td>
    <td>${scorePill(scoreValue(screen.risk), "risk", screen.risk)}</td>
    <td>${scorePill(scoreValue(screen.confidence))}</td>
    <td>${esc(fmtPrice(pool.priceUsd))}</td>
    <td class="${directionClass(change1h)}">${esc(fmtPct(change1h))}</td>
    <td>${esc(fmtUsd(pool.reserveUsd))}</td>
    <td>${esc(fmtUsd(pool.fdvUsd))}</td>
    <td>${esc(fmtUsd(windowValue(pool, "volumeUsd", "h1")))}</td>
    <td>${pressure === null ? "—" : esc(fmtPct(pressure, { signed: false }))}</td>
    <td>${esc(fmtAge(pool.poolCreatedAt, obj(state.scanner?.meta).fetchedAt))}</td>
    <td>${esc(poolDex(pool))}</td>
    <td>${analyseButton(pool, "Report", "button button-secondary button-small")} ${watchButton(pool, true)}</td>
  </tr>`;
}

/* ------------------------------ Detail ------------------------------ */

async function loadDetail(mint, poolAddress = "") {
  const region = $("#detail-region");
  const request = ++state.detailRequest;
  region.setAttribute("aria-busy", "true");
  region.innerHTML = stateCard("loading", `Building the evidence report for ${shortAddress(mint)}…`,
    "Fetching only this token's pool, candles, trades and available holder, wallet and mint checks. Panels that cannot be verified will say so.");
  $("#detail").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  try {
    const params = new URLSearchParams({ mint });
    if (poolAddress) params.set("pool", poolAddress);
    const data = await fetchJson(`/api/token?${params}`);
    if (request !== state.detailRequest) return;
    state.detail = { ...obj(data), requestedMint: mint, requestedPool: poolAddress };
    renderDetail();
    $("#detail-heading")?.focus({ preventScroll: true });
  } catch (error) {
    if (request !== state.detailRequest) return;
    region.innerHTML = stateCard("error", "That token report could not be loaded.",
      `${error.message} The mint was ${mint}. No substitute token or fixture data has been shown.`,
      `<p><button class="button button-secondary button-small" type="button" data-action="analyse"
        data-mint="${esc(mint)}" data-pool="${esc(poolAddress)}">Try again</button></p>`);
  } finally {
    if (request === state.detailRequest) region.setAttribute("aria-busy", "false");
  }
}

function detailIdentity(detail) {
  const pool = obj(detail.pool), token = obj(detail.token), base = obj(pool.base);
  // The requested mint can be the pool QUOTE token; preferring pool.base here
  // labelled the whole report (and Copy/Watchlist) with the wrong token.
  const mint = firstText(token.mint, token.address, detail.requestedMint, base.mint);
  const inverted = Boolean(mint && text(base.mint) && text(base.mint) !== mint);
  const side = inverted ? obj(pool.quote) : base;
  return {
    pool, mint, inverted,
    symbol: firstText(token.symbol, side.symbol) || "Unknown token",
    name: firstText(token.name, side.name),
    poolAddress: firstText(pool.poolAddress, detail.requestedPool),
  };
}

function renderDetail() {
  const detail = state.detail;
  const meta = obj(detail.meta), analysis = obj(detail.analysis);
  const { pool, mint, symbol, name, poolAddress, inverted } = detailIdentity(detail);
  const watched = isWatched(mint);
  const panels = obj(meta.panels);
  const notes = notesOf(meta);
  const change1h = windowValue(pool, "priceChangePct", "h1");
  const change24h = windowValue(pool, "priceChangePct", "h24");

  $("#detail-region").innerHTML = `<div class="detail-shell">
    <section class="detail-hero" aria-labelledby="detail-heading">
      <div class="detail-title-row">
        <div>
          <p class="eyebrow">${esc(poolDex(pool))} · Solana pool</p>
          <h3 class="detail-symbol" id="detail-heading" tabindex="-1">${esc(symbol)}</h3>
          ${name ? `<div class="detail-name">${esc(name)}</div>` : ""}
          <div class="address-line">
            <span>Mint ${esc(mint || "not returned")}</span>
            ${poolAddress ? `<span>Pool ${esc(poolAddress)}</span>` : ""}
            ${text(obj(pool.quote).symbol) ? `<span>Quote ${esc(text(obj(pool.quote).symbol))}</span>` : ""}
          </div>
        </div>
        <div class="detail-actions">
          ${mint ? `<button class="button button-ghost button-small" type="button" data-action="copy" data-value="${esc(mint)}">Copy mint</button>
          <button class="button ${watched ? "button-secondary" : "button-primary"} button-small" type="button" data-action="toggle-watch"
            data-mint="${esc(mint)}" data-pool="${esc(poolAddress)}" data-symbol="${esc(symbol)}" data-name="${esc(name)}"
            aria-pressed="${watched}">${watched ? "★ Saved" : "☆ Add to watchlist"}</button>` : ""}
        </div>
      </div>
      ${inverted ? `<div class="notes"><strong>This mint is the pool's quote token.</strong>
        Price, FDV, market cap and window changes below are the pool base token's
        (${esc(text(obj(pool.base).symbol) || "base")}) fields as returned; candles were requested for the selected mint.</div>` : ""}
      <div class="metrics-strip">
        ${[
          [inverted ? "Base-token price" : "Price", fmtPrice(pool.priceUsd), change1h === null ? "" : `1h ${fmtPct(change1h)}`],
          ["Liquidity", fmtUsd(pool.reserveUsd), "pool reserve"],
          ["FDV", fmtUsd(pool.fdvUsd), "fully diluted"],
          ["Market cap", fmtUsd(pool.marketCapUsd), num(pool.marketCapUsd) === null ? "not verified" : "as returned"],
          ["Volume 24h", fmtUsd(windowValue(pool, "volumeUsd", "h24")), change24h === null ? "" : `price ${fmtPct(change24h)}`],
          ["Pool age", fmtAge(pool.poolCreatedAt, meta.fetchedAt), parseTime(pool.poolCreatedAt) ? fmtDateTime(pool.poolCreatedAt) : "creation time missing"],
        ].map(([label, value, sub]) => `<div class="metric"><span class="metric-label">${esc(label)}</span>
          <strong>${esc(value)}</strong>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`).join("")}
      </div>
      <div class="source-line">
        <span class="source-logos"><strong>Data powered by</strong>
          <a href="https://www.coingecko.com" rel="noopener"><img src="/brand/CG-Lockup.svg" alt="CoinGecko" width="84" height="19"></a>
          <strong>On-chain data provided by</strong>
          <a href="https://www.geckoterminal.com" rel="noopener"><img src="/brand/GT-Lockup-1.svg" alt="GeckoTerminal" width="88" height="16"></a></span>
        ${sourceNames(meta.sources) ? `<span>${esc(sourceNames(meta.sources))}</span>` : ""}
        <span><strong>Fetched:</strong> ${esc(fmtDateTime(meta.fetchedAt))}${fmtRelative(meta.fetchedAt) ? ` (${esc(fmtRelative(meta.fetchedAt))})` : ""}</span>
        <span><strong>Mode:</strong> ${esc(firstText(meta.mode, meta.serverMode) || "not returned")}</span>
        ${apiCallCount(meta) === null ? "" : `<span><strong>API calls:</strong> ${apiCallCount(meta)}</span>`}
      </div>
      ${Object.keys(panels).length ? `<div class="panel-statuses" aria-label="Panel data status">
        ${Object.entries(panels).map(([key, panel]) =>
          `<span class="chip" title="${esc(firstText(obj(panel).reason, obj(panel).message))}">${esc(prettyKey(key))}: ${esc(firstText(obj(panel).status) || "unknown")}</span>`).join("")}
      </div>` : ""}
      ${notes.length ? `<div class="notes"><strong>Report notes</strong><ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></div>` : ""}
    </section>

    <section class="score-triad" aria-label="Alpha, Risk and Data Confidence">
      ${scoreCard("Alpha Score", analysis.alpha, "alpha", "Strength of observed opportunity evidence. Missing components score zero.")}
      ${scoreCard("Risk Score", analysis.risk, "risk", "Higher is worse. Kept separate so momentum can never average a serious gate away.")}
      ${scoreCard("Data Confidence", analysis.confidence, "confidence", "Completeness, freshness and sample size — not a probability of profit.")}
    </section>

    ${chartPanel(detail)}
    ${priorityPanels(detail, analysis)}
    ${evidenceAndFlags(analysis)}
    ${reportPanel(analysis)}
    ${dataRoom(detail)}
  </div>`;
  applyBars($("#detail-region"));
  bindChart();
}

function ring(score, kind, label) {
  const value = clamp(scoreValue(score));
  const circumference = 2 * Math.PI * 42;
  const filled = value === null ? 0 : circumference * value / 100;
  return `<svg class="ring" viewBox="0 0 100 100" role="img" aria-label="${esc(label)} ${value === null ? "not returned" : `${Math.round(value)} of 100`}">
    <circle class="ring-track" cx="50" cy="50" r="42"></circle>
    <circle class="ring-value ring-${kind}" cx="50" cy="50" r="42"
      stroke-dasharray="${filled.toFixed(1)} ${circumference.toFixed(1)}"></circle>
    <text class="ring-number" x="50" y="52" text-anchor="middle">${value === null ? "—" : Math.round(value)}</text>
    <text class="ring-max" x="50" y="68" text-anchor="middle">/ 100</text>
  </svg>`;
}

function componentValue(component) {
  const value = component.value;
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return plain.format(value);
  if (typeof value === "string") return value;
  return Object.entries(obj(value)).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
    .slice(0, 4).map(([k, v]) => `${prettyKey(k)} ${v}`).join(" · ");
}

function componentBars(score, kind = "alpha") {
  const components = componentsOf(score);
  if (!components.length) return '<div class="empty-inline">No component breakdown was returned for this score.</div>';
  return `<div class="component-list">${components.map((component) => {
    const points = num(component.points), max = num(component.max);
    const status = text(component.status).toLowerCase();
    const missing = status && status !== "ok";
    const width = points === null || !max ? 0 : clamp(points / max * 100);
    const details = [
      componentValue(component) ? `Observed: ${componentValue(component)}` : "",
      text(component.explanation),
      text(component.source) ? `Source: ${text(component.source)}` : "",
    ].filter(Boolean);
    return `<div>
      <div class="component-head"><strong>${esc(firstText(component.label, component.key) || "Component")}</strong>
        <span class="component-points">${fmtPoints(points)} / ${fmtPoints(max)}</span></div>
      <div class="bar" role="img" aria-label="${esc(firstText(component.label, component.key))}: ${missing ? esc(status) : `${fmtPoints(points)} of ${fmtPoints(max)} points`}">
        <div class="bar-fill ${kind === "risk" ? "bar-risk" : kind === "confidence" ? "bar-confidence" : ""} ${missing ? "bar-missing" : ""}"
          data-bar-width="${missing ? 100 : width ?? 0}"></div>
      </div>
      <div class="component-detail">${missing ? `<span class="missing-text">${esc(status)} — ${kind === "risk" ? "not measured; adds no risk points, which is not evidence of safety" : "scored 0, not guessed"}.</span> ` : ""}${esc(details.join(" · "))}</div>
    </div>`;
  }).join("")}</div>`;
}

function scoreCard(title, score, kind, meaning) {
  const missing = missingItems(score);
  return `<article class="panel score-card">
    <div class="score-card-top">${ring(score, kind, title)}
      <div><p class="panel-kicker">${kind === "alpha" ? "Evidence" : kind === "risk" ? "Separate gate" : "Coverage"}</p>
      <h3>${esc(title)}</h3><p class="score-meaning">${esc(meaning)}</p></div>
    </div>
    ${componentBars(score, kind)}
    ${missing.length ? `<div class="missing-box"><strong>Missing or insufficient</strong>
      <ul>${missing.map((item) => `<li>${esc(item)}</li>`).join("")}</ul></div>`
      : '<div class="missing-box"><strong>No gaps reported</strong><br>Every returned component had usable data.</div>'}
  </article>`;
}

/* ------------------------------ Chart ------------------------------ */

function chartPanel(detail) {
  const status = panelStatus(detail.meta, "ohlcv");
  const candles = arr(detail.ohlcv).map(obj)
    .map((c) => { const pos = (v) => { const n = num(v); return n !== null && n > 0 ? n : null; };
      const v = num(c.v);
      return { t: parseTime(c.t ?? c.time ?? c.timestamp), o: pos(c.o), h: pos(c.h), l: pos(c.l), c: pos(c.c), v: v !== null && v >= 0 ? v : null }; })
    .filter((c) => c.t !== null && c.c !== null)
    .sort((a, b) => a.t - b.t);
  state.chartPoints = candles;
  const head = `<div class="panel-head chart-head"><div>
      <p class="panel-kicker">Price &amp; volume</p><h3>What the candles actually show</h3>
      <p class="panel-subtitle">Close price with traded volume below. Hover or focus the chart to inspect a candle.</p></div>
      ${statusChip(status.status || (candles.length ? "ok" : "unavailable"))}</div>`;
  if (candles.length < 2) {
    return `<section class="panel">${head}<div class="unavailable"><strong>Chart unavailable</strong>
      <p>${esc(status.reason || `Only ${candles.length} usable candle${candles.length === 1 ? "" : "s"} returned. A line needs at least two real observations, so none has been drawn.`)}</p></div></section>`;
  }

  const W = 1000, H = 430, L = 76, R = 24, T = 22, priceH = 246, volT = 302, volH = 76;
  const closes = candles.map((c) => c.c);
  let min = Math.min(...candles.flatMap((c) => [c.l ?? c.c, c.c])), max = Math.max(...candles.flatMap((c) => [c.h ?? c.c, c.c]));
  if (min === max) { min *= 0.99; max = max * 1.01 || 1; }
  const pad = (max - min) * 0.08; min -= pad; max += pad;
  const maxVol = Math.max(...candles.map((c) => c.v ?? 0), 0);
  const x = (i) => L + i / (candles.length - 1) * (W - L - R);
  const y = (v) => T + (max - v) / (max - min) * priceH;
  const points = candles.map((c, i) => [x(i), y(c.c)]);
  const line = points.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join(" ");
  const area = `${line} L${x(candles.length - 1).toFixed(1)},${T + priceH} L${L},${T + priceH} Z`;
  const barW = Math.max(1.5, Math.min(14, (W - L - R) / candles.length * 0.68));
  const ticks = [0, .25, .5, .75, 1].map((f) => max - f * (max - min));
  const timeIndexes = [...new Set([0, .25, .5, .75, 1].map((f) => Math.round(f * (candles.length - 1))))];
  const timeLabel = (ms) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(ms);
  const first = candles[0], last = candles.at(-1);
  const change = first.c ? (last.c / first.c - 1) * 100 : null;

  return `<section class="panel">${head}
    <div class="chart-head"><div class="chip-row">
      <span class="chip chip-info">${candles.length} candles</span>
      <span class="chip">${esc(fmtDateTime(first.t))} → ${esc(fmtDateTime(last.t))}</span>
      ${change === null ? "" : `<span class="chip ${change >= 0 ? "chip-ok" : "chip-bad"}">window ${esc(fmtPct(change))}</span>`}
    </div><div class="chart-readout" id="chart-readout">Latest close ${esc(fmtPrice(last.c))}<br>${esc(fmtDateTime(last.t))}</div></div>
    <div class="chart-wrap">
    <svg class="price-chart" id="price-chart" viewBox="0 0 ${W} ${H}" tabindex="0" role="img"
      aria-label="Price and volume chart, ${candles.length} candles from ${esc(fmtDateTime(first.t))} to ${esc(fmtDateTime(last.t))}. Close moved from ${esc(fmtPrice(first.c))} to ${esc(fmtPrice(last.c))}.">
      ${ticks.map((v) => `<line class="chart-grid" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/>
        <text class="chart-axis" x="${L - 9}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(fmtPrice(v))}</text>`).join("")}
      <path class="chart-area" d="${area}"></path>
      ${candles.map((c, i) => {
        const h = maxVol && c.v ? Math.max(1, c.v / maxVol * volH) : 0;
        return h ? `<rect class="${(c.o ?? c.c) <= c.c ? "chart-volume" : "chart-volume-down"}"
          x="${(x(i) - barW / 2).toFixed(1)}" y="${(volT + volH - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1"/>` : "";
      }).join("")}
      <line class="chart-grid" x1="${L}" x2="${W - R}" y1="${volT + volH}" y2="${volT + volH}"/>
      <text class="chart-axis" x="${L - 9}" y="${volT + 12}" text-anchor="end">${esc(maxVol ? fmtUsd(maxVol) : "no vol")}</text>
      <path class="chart-line" d="${line}"></path>
      ${timeIndexes.map((i) => `<text class="chart-axis" x="${x(i).toFixed(1)}" y="${H - 10}"
        text-anchor="${i === 0 ? "start" : i === candles.length - 1 ? "end" : "middle"}">${esc(timeLabel(candles[i].t))}</text>`).join("")}
      <line class="chart-cursor" id="chart-cursor" y1="${T}" y2="${volT + volH}" visibility="hidden"/>
      <circle class="chart-dot" id="chart-dot" r="5" visibility="hidden"/>
      <rect id="chart-overlay" x="${L}" y="${T}" width="${W - L - R}" height="${volT + volH - T}" fill="transparent"/>
    </svg></div>
    <div class="chart-legend"><span><span class="legend-line"></span>Close price</span>
      <span><span class="legend-bar"></span>Volume per candle</span>
      <span>Anomaly baselines exclude the current window.</span></div>
    <details class="data-details"><summary>Chart data summary</summary>
      <p>${candles.length} candles. First close ${esc(fmtPrice(first.c))}; latest ${esc(fmtPrice(last.c))};
      observed low ${esc(fmtPrice(Math.min(...closes)))} and high ${esc(fmtPrice(Math.max(...closes)))} by close;
      summed candle volume ${esc(fmtUsd(candles.reduce((sum, c) => sum + (c.v ?? 0), 0)))}.
      Source panel: ${esc(status.status || "returned with the token response")}${status.reason ? ` — ${esc(status.reason)}` : ""}.</p>
    </details>
  </section>`;
}

function bindChart() {
  const svg = $("#price-chart"), overlay = $("#chart-overlay");
  if (!svg || !overlay || state.chartPoints.length < 2) return;
  const candles = state.chartPoints;
  const show = (index) => {
    const i = Math.max(0, Math.min(candles.length - 1, index));
    const c = candles[i];
    const L = 76, R = 24, W = 1000, T = 22, priceH = 246;
    const closes = candles.map((p) => p.c);
    let min = Math.min(...candles.flatMap((p) => [p.l ?? p.c, p.c])), max = Math.max(...candles.flatMap((p) => [p.h ?? p.c, p.c]));
    if (min === max) { min *= .99; max = max * 1.01 || 1; }
    const pad = (max - min) * .08; min -= pad; max += pad;
    const px = L + i / (candles.length - 1) * (W - L - R);
    const py = T + (max - c.c) / (max - min) * priceH;
    const cursor = $("#chart-cursor"), dot = $("#chart-dot");
    cursor.setAttribute("x1", px); cursor.setAttribute("x2", px); cursor.setAttribute("visibility", "visible");
    dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.setAttribute("visibility", "visible");
    $("#chart-readout").textContent =
      `${fmtDateTime(c.t)} · O ${fmtPrice(c.o)} H ${fmtPrice(c.h)} L ${fmtPrice(c.l)} C ${fmtPrice(c.c)} · Vol ${fmtUsd(c.v)}`;
    svg.dataset.index = i;
    void closes;
  };
  overlay.addEventListener("pointermove", (event) => {
    const box = svg.getBoundingClientRect();
    const svgX = (event.clientX - box.left) / box.width * 1000;
    show(Math.round((svgX - 76) / (1000 - 76 - 24) * (candles.length - 1)));
  });
  svg.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = num(svg.dataset.index) ?? candles.length - 1;
    show(event.key === "Home" ? 0 : event.key === "End" ? candles.length - 1
      : current + (event.key === "ArrowRight" ? 1 : -1));
  });
  svg.addEventListener("focus", () => show(num(svg.dataset.index) ?? candles.length - 1));
}

/* ------------------------------ Five priorities ------------------------------ */

function priorityHead(number, title, subtitle, score, chip = "") {
  return `<div class="panel-head"><div><p class="panel-kicker">Priority ${number}</p><h3>${esc(title)}</h3>
    <p class="panel-subtitle">${esc(subtitle)}</p></div>
    <div>${score === undefined ? chip : `<div class="priority-score">${fmtScore(scoreValue(score))}<small> / 100</small></div>`}</div></div>`;
}
function evidenceList(items, empty) {
  const list = arr(items).map(itemText).filter(Boolean);
  return list.length ? `<ul class="evidence-list">${list.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`
    : `<div class="empty-inline">${esc(empty)}</div>`;
}
function scoreEvidence(score) {
  return [...arr(obj(score).evidence), ...arr(obj(score).reasons)];
}

function priorityPanels(detail, analysis) {
  const pool = obj(detail.pool);
  const early = obj(analysis.early), momentum = obj(analysis.momentum), risk = obj(analysis.risk);
  const windows = ["m5", "m15", "m30", "h1", "h6", "h24"];
  const alphaComponents = componentsOf(analysis.alpha);

  return `<section aria-label="Five priority analyses"><div class="priority-grid">
    <article class="panel priority-card">
      ${priorityHead("01", "Early Accumulation Detection",
        "Activity, buyer breadth and baseline change read as an observed sequence — never as a forecast.", early)}
      ${evidenceList(scoreEvidence(early), "No early-accumulation evidence lines were returned. The component bars below still show what could and could not be measured.")}
      ${componentBars(early)}
    </article>

    ${smartMoneyPanel(detail, analysis)}

    <article class="panel priority-card">
      ${priorityHead("03", "Volume & Momentum Analysis",
        "Current activity against prior-candle medians, with insufficient history labelled instead of exaggerated.", momentum)}
      ${evidenceList(scoreEvidence(momentum), "No momentum evidence lines were returned for this token.")}
      <div class="table-wrap"><table class="compact-table">
        <caption>Returned pool windows</caption>
        <thead><tr><th scope="col">Window</th>${windows.map((w) => `<th scope="col">${w}</th>`).join("")}</tr></thead>
        <tbody>
          <tr><td>Volume</td>${windows.map((w) => `<td>${esc(fmtUsd(windowValue(pool, "volumeUsd", w)))}</td>`).join("")}</tr>
          <tr><td>Price</td>${windows.map((w) => { const v = windowValue(pool, "priceChangePct", w);
            return `<td class="${directionClass(v)}">${esc(fmtPct(v))}</td>`; }).join("")}</tr>
          <tr><td>Buys / sells</td>${windows.map((w) => { const t = obj(obj(pool.transactions)[w]);
            return `<td>${num(t.buys) === null && num(t.sells) === null ? "—" : `${fmtNum(t.buys)} / ${fmtNum(t.sells)}`}</td>`; }).join("")}</tr>
          <tr><td>Buyers / sellers</td>${windows.map((w) => { const t = obj(obj(pool.transactions)[w]);
            return `<td>${num(t.buyers) === null && num(t.sellers) === null ? "—" : `${fmtNum(t.buyers)} / ${fmtNum(t.sellers)}`}</td>`; }).join("")}</tr>
        </tbody></table></div>
      ${componentBars(momentum)}
    </article>

    <article class="panel priority-card">
      ${priorityHead("04", "Token Risk Detection",
        "Liquidity, concentration, authorities and concentrated activity. Higher is worse; this is not a rug probability.", risk)}
      ${componentBars(risk, "risk")}
      ${missingItems(risk).length ? `<div class="missing-box"><strong>Risk checks not completed</strong>
        <ul>${missingItems(risk).map((i) => `<li>${esc(i)}</li>`).join("")}</ul></div>` : ""}
    </article>

    <article class="panel priority-card wide">
      ${priorityHead("05", "Transparent Alpha Score",
        "Early accumulation 30 · tracked wallet flow 25 · volume and momentum 25 · liquidity quality 10 · price-extension discipline 10.", analysis.alpha)}
      <div class="flow-summary">
        ${[
          ["Early", scoreValue(early)],
          ["Smart money", text(obj(analysis.smartMoney).status).toLowerCase() === "ok" ? scoreValue(analysis.smartMoney) : "unavailable"],
          ["Momentum", scoreValue(momentum)], ["Data confidence", scoreValue(analysis.confidence)],
        ].map(([label, value]) => `<div class="flow-stat"><span>${esc(label)}</span><strong>${value === "unavailable" ? "unavailable (0 pts)" : `${fmtScore(value)} / 100`}</strong></div>`).join("")}
      </div>
      ${alphaComponents.length ? `<p class="panel-subtitle">The full point-by-point Alpha breakdown is in the score card above.
        ${missingItems(analysis.alpha).length
          ? `This total already carries <strong>zero</strong> for: ${esc(missingItems(analysis.alpha).join("; "))}. It has not been renormalised.`
          : "Every Alpha component had usable returned data."}
        Risk (${fmtScore(scoreValue(risk))}/100) remains a separate gate beside it.</p>`
        : '<div class="empty-inline">No Alpha components were returned, so the total cannot be audited from this response.</div>'}
    </article>
  </div></section>`;
}

function smartMoneyPanel(detail, analysis) {
  const data = obj(detail.smartMoney);
  const status = firstText(data.status, panelStatus(detail.meta, "smartMoney").status).toLowerCase();
  const reason = firstText(data.reason, panelStatus(detail.meta, "smartMoney").reason);
  const head = priorityHead("02", "Smart Money Tracking",
    "A tracked cohort screened on realised-profit record — discovered from visible tokens, not all Solana wallets.",
    status === "ok" ? analysis.smartMoney : undefined, statusChip(status || "unavailable"));

  if (status !== "ok") {
    return `<article class="panel priority-card">${head}
      <div class="unavailable"><strong>Tracked-wallet data unavailable in this mode</strong>
      <p>${esc(reason || "Wallet profit records require data access that was not available for this report.")}</p>
      <p>Its 25 Alpha points therefore score <strong>zero</strong>. No wallets, flows or profit records have been invented to fill the panel.</p></div>
      ${componentsOf(analysis.smartMoney).length ? componentBars(analysis.smartMoney) : ""}
      <p class="deterministic-note">When available, wallets must show realised profit, enough sold tokens, a token win rate and a sane return on bought value. Airdrops, transfers, market makers and bots can still distort records, so reasons stay visible.</p>
    </article>`;
  }

  const flow = obj(data.flow), cohort = arr(data.cohort).map(obj);
  const coverage = typeof data.coverage === "string" ? data.coverage
    : Object.entries(obj(data.coverage)).filter(([, v]) => ["string", "number"].includes(typeof v))
        .map(([k, v]) => `${prettyKey(k)}: ${v}`).join(" · ");
  return `<article class="panel priority-card">${head}
    ${coverage ? `<p class="panel-subtitle">${esc(coverage)}</p>` : ""}
    <div class="flow-summary">
      ${[
        ["Net cohort flow", fmtUsd(flow.netUsd)], ["Bought", fmtUsd(flow.buyUsd)],
        ["Sold", fmtUsd(flow.sellUsd)],
        ["Active wallets", num(flow.activeWallets) === null ? "—" : `${flow.activeWallets} (${flow.buyingWallets ?? "—"} buying · ${flow.sellingWallets ?? "—"} selling)`],
      ].map(([label, value]) => `<div class="flow-stat"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join("")}
    </div>
    ${text(flow.window) ? `<p class="microcopy">Observed window: ${esc(text(flow.window))}. Flow covers only trades actually fetched.</p>` : ""}
    ${cohort.length ? `<div class="table-wrap"><table class="compact-table">
      <caption>Tracked profitable-wallet cohort (${cohort.length} wallets returned)</caption>
      <thead><tr><th scope="col">Wallet</th><th scope="col">Realised PnL</th><th scope="col">Token win rate</th>
      <th scope="col">Tokens sold</th><th scope="col">Return on bought</th><th scope="col">This token</th><th scope="col">Screen</th></tr></thead>
      <tbody>${cohort.slice(0, 15).map((w) => `<tr>
        <td class="wallet" title="${esc(text(w.wallet))}">${esc(shortAddress(w.wallet))}</td>
        <td class="${directionClass(w.realizedPnlUsd)}">${esc(fmtUsd(w.realizedPnlUsd))}</td>
        <td>${esc(fmtRate(w.tokenWinRate))}</td><td>${esc(fmtNum(w.soldTokens))}</td>
        <td>${esc(fmtRate(w.returnOnBought))}</td>
        <td class="${directionClass(w.currentFlowUsd)}">${esc(fmtUsd(w.currentFlowUsd))}<br><small>${fmtNum(w.currentBuys)} buys · ${fmtNum(w.currentSells)} sells</small></td>
        <td>${w.qualified === true ? '<span class="chip chip-ok">qualified</span>' : w.qualified === false ? '<span class="chip chip-warn">screened out</span>' : '<span class="chip">not stated</span>'}
          ${arr(w.reasons).length ? `<br><small>${esc(arr(w.reasons).map(itemText).filter(Boolean).join("; "))}</small>` : ""}</td>
      </tr>`).join("")}</tbody></table></div>
      ${cohort.length > 15 ? `<p class="microcopy">Showing 15 of ${cohort.length} returned wallets.</p>` : ""}`
      : '<div class="empty-inline">The endpoint responded, but no cohort wallets were returned for this token.</div>'}
    ${componentBars(analysis.smartMoney)}
  </article>`;
}

function evidenceAndFlags(analysis) {
  const flags = arr(obj(analysis.risk).flags).map(obj);
  return `<div class="two-col">
    <section class="panel"><div class="panel-head"><div><p class="panel-kicker">Audit trail</p>
      <h3>Evidence</h3><p class="panel-subtitle">The observations the deterministic report is allowed to use.</p></div></div>
      ${evidenceList(analysis.evidence, "No consolidated evidence lines were returned. Panel components above remain the audit trail.")}
    </section>
    <section class="panel"><div class="panel-head"><div><p class="panel-kicker">Separate gates</p>
      <h3>Risk flags</h3><p class="panel-subtitle">Evidence, threshold and source for every warning.</p></div>
      <span class="chip ${flags.length ? "chip-warn" : "chip-ok"}">${flags.length} flag${flags.length === 1 ? "" : "s"}</span></div>
      ${flags.length ? `<div class="flag-list">${flags.map((flag) => {
        const severity = text(flag.severity).toLowerCase() || "info";
        return `<div class="flag flag-${esc(severity.replace(/[^a-z-]/g, ""))}"><span class="flag-marker" aria-hidden="true"></span>
          <div><strong>${esc(firstText(flag.label, flag.key) || "Risk observation")} <span class="chip">${esc(severity)}</span></strong>
          ${itemText({ evidence: flag.evidence }) ? `<p>${esc(itemText({ evidence: flag.evidence }))}</p>` : ""}
          <p class="flag-meta">${esc([
            flag.threshold !== undefined && flag.threshold !== null ? `threshold ${typeof flag.threshold === "object" ? componentValue({ value: flag.threshold }) : flag.threshold}` : "",
            text(flag.source) ? `source ${text(flag.source)}` : "",
          ].filter(Boolean).join(" · "))}</p></div></div>`;
      }).join("")}</div>`
      : '<div class="empty-inline">No risk flags were returned. That means no tested threshold fired in the available data — it is not a safety guarantee, especially where checks above are missing.</div>'}
    </section>
  </div>`;
}

function reportPanel(analysis) {
  const report = obj(analysis.report);
  if (!Object.keys(report).length) {
    return `<section class="panel report"><p class="panel-kicker">Deterministic research report</p>
      <h3>Report not returned</h3><p class="panel-subtitle">The score components and evidence above are still available; no narrative has been improvised in the browser.</p></section>`;
  }
  const column = (title, items, cls, empty) => `<div class="report-column ${cls}"><h4>${esc(title)}</h4>
    ${evidenceList(items, empty)}</div>`;
  return `<section class="panel report">
    <p class="panel-kicker">Deterministic research report</p>
    <h3 class="report-headline">${esc(firstText(report.headline) || "Evidence summary")}</h3>
    <div class="report-grid">
      ${column("Supporting evidence", report.positive, "report-positive", "No supporting evidence lines were returned.")}
      ${column("Against / risky", report.negative, "report-negative", "No negative evidence lines were returned.")}
      ${column("Unknown", report.unknown, "report-unknown", "No unknowns were listed.")}
    </div>
    ${firstText(report.conclusion) ? `<div class="report-conclusion"><strong>Bottom line</strong>
      <p>${esc(firstText(report.conclusion))}</p></div>` : ""}
    <p class="deterministic-note">Generated by a deterministic evidence engine from the same numbers shown above — no language model invents figures, and no outcome is promised.</p>
  </section>`;
}

/* ------------------------------ Returned data room ------------------------------ */

function genericValue(key, value) {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") {
    if (/usd|price|value|liquidity|reserve|fdv|marketcap/i.test(key)) return fmtUsd(value);
    if (/pct|percent|percentage/i.test(key)) return fmtPct(value, { signed: false });
    if (/at$|time|date|timestamp/i.test(key) && parseTime(value)) return fmtDateTime(value);
    return plain.format(value);
  }
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}T/.test(s) && parseTime(s)) return fmtDateTime(s);
  return s;
}
function flattenRecord(value, prefix = "", out = []) {
  for (const [key, item] of Object.entries(obj(value))) {
    if (out.length >= 48) break; // 20 truncated token-info authorities
    const label = prefix ? `${prefix} · ${prettyKey(key)}` : prettyKey(key);
    if (item && typeof item === "object" && !Array.isArray(item)) flattenRecord(item, label, out);
    else if (!Array.isArray(item)) out.push([label, genericValue(key, item)]);
    else if (item.length && item.every((x) => ["string", "number", "boolean"].includes(typeof x)))
      out.push([label, item.slice(0, 6).join(", ")]);
  }
  return out;
}
function recordPanel(title, kicker, value, status, emptyText) {
  const rows = flattenRecord(value);
  return `<article class="panel"><div class="panel-head"><div><p class="panel-kicker">${esc(kicker)}</p><h3>${esc(title)}</h3></div>
    ${statusChip(status.status || (rows.length ? "ok" : "unavailable"))}</div>
    ${rows.length ? `<dl class="kv-grid">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`
      : `<div class="unavailable"><strong>Unavailable</strong><p>${esc(status.reason || emptyText)}</p></div>`}
    ${rows.length && status.reason ? `<p class="microcopy">${esc(status.reason)}</p>` : ""}</article>`;
}
function recordsTable(records, preferred, caption) {
  const rows = arr(records).map(obj).filter((r) => Object.keys(r).length);
  if (!rows.length) return "";
  let keys = preferred.filter((key) => rows.some((r) => r[key] !== undefined));
  if (!keys.length) keys = [...new Set(rows.flatMap((r) => Object.keys(r)))]
    .filter((key) => rows.some((r) => !r[key] || typeof r[key] !== "object")).slice(0, 6);
  return `<div class="table-wrap"><table class="compact-table"><caption>${esc(caption)}</caption>
    <thead><tr>${keys.map((k) => `<th scope="col">${esc(prettyKey(k))}</th>`).join("")}</tr></thead>
    <tbody>${rows.slice(0, 15).map((row) => `<tr>${keys.map((k) => {
      const value = genericValue(k, row[k]);
      const addressLike = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
      return `<td class="${addressLike ? "wallet" : ""}" ${addressLike ? `title="${esc(value)}"` : ""}>${esc(addressLike ? shortAddress(value) : value)}</td>`;
    }).join("")}</tr>`).join("")}</tbody></table></div>
    ${rows.length > 15 ? `<p class="microcopy">Showing 15 of ${rows.length} returned rows.</p>` : ""}`;
}
function listPanel(title, kicker, records, preferred, status, emptyText) {
  const table = recordsTable(records, preferred, title);
  return `<article class="panel"><div class="panel-head"><div><p class="panel-kicker">${esc(kicker)}</p><h3>${esc(title)}</h3></div>
    ${statusChip(status.status || (table ? "ok" : "unavailable"))}</div>
    ${table || `<div class="unavailable"><strong>Unavailable</strong><p>${esc(status.reason || emptyText)}</p></div>`}</article>`;
}
function holdersPanel(detail) {
  const status = panelStatus(detail.meta, "holdersChart");
  const raw = detail.holdersChart;
  const points = arr(raw).map(obj).map((p) => ({
    t: parseTime(p.t ?? p.time ?? p.timestamp ?? p.date ?? p.at),
    v: firstNum(p.holders, p.holderCount, p.count, p.value, p.total),
  })).filter((p) => p.t !== null && p.v !== null && p.v >= 0).sort((a, b) => a.t - b.t);
  if (points.length < 2) {
    return recordPanel("Holder history", "Breadth over time", Array.isArray(raw) ? {} : raw, status,
      "No usable holder time series was returned, so holder growth has not been assumed.");
  }
  const W = 640, H = 180, P = 18;
  let min = Math.min(...points.map((p) => p.v)), max = Math.max(...points.map((p) => p.v));
  if (min === max) { min -= 1; max += 1; }
  const line = points.map((p, i) =>
    `${i ? "L" : "M"}${(P + i / (points.length - 1) * (W - P * 2)).toFixed(1)},${(P + (max - p.v) / (max - min) * (H - P * 2)).toFixed(1)}`).join(" ");
  const first = points[0], last = points.at(-1);
  const change = first.v ? (last.v / first.v - 1) * 100 : null;
  return `<article class="panel"><div class="panel-head"><div><p class="panel-kicker">Breadth over time</p><h3>Holder history</h3>
    <p class="panel-subtitle">${esc(fmtNum(first.v))} → ${esc(fmtNum(last.v))} holders${change === null ? "" : ` (${esc(fmtPct(change))})`} across ${points.length} observations.</p></div>
    ${statusChip(status.status || "ok")}</div>
    <svg class="price-chart" viewBox="0 0 ${W} ${H}" role="img"
      aria-label="Holder history from ${esc(fmtNum(first.v))} to ${esc(fmtNum(last.v))} between ${esc(fmtDateTime(first.t))} and ${esc(fmtDateTime(last.t))}">
      <line class="chart-grid" x1="${P}" x2="${W - P}" y1="${H / 2}" y2="${H / 2}"/>
      <path class="chart-line" d="${line}"></path>
    </svg>
    <p class="microcopy">${esc(fmtDateTime(first.t))} → ${esc(fmtDateTime(last.t))}</p></article>`;
}

function dataRoom(detail) {
  const meta = detail.meta;
  // A null authority is renounced on Solana, not "—"/unknown; keep the
  // provider's verbatim status when there is one.
  const ti = { ...obj(detail.tokenInfo) };
  if (Object.keys(ti).length) for (const k of ["mintAuthority", "freezeAuthority"])
    if (ti[k] === null) ti[k] = text(ti[`${k}Status`]) ? `none (${text(ti[`${k}Status`])})` : "none";
  const rpc = { ...obj(detail.mintRpc) };
  if (rpc.exists === true) for (const k of ["mintAuthority", "freezeAuthority"])
    if (rpc[k] === null) rpc[k] = "renounced (null on chain)";
  const trades = arr(detail.trades).map(obj);
  const tradeStatus = panelStatus(meta, "trades");
  return `<section aria-label="Returned source data">
    <div class="section-head compact"><div><p class="eyebrow">Source data</p>
      <h3>What was actually returned</h3>
      <p class="panel-subtitle">Beta, DEX-limited and key-gated panels keep their real status. Empty means empty.</p></div></div>
    <div class="priority-grid">
      ${recordPanel("Token information", "CoinGecko token info", Object.keys(ti).length ? ti : detail.tokenInfo, panelStatus(meta, "tokenInfo"),
        "Token information was not returned for this mint.")}
      ${holdersPanel(detail)}
      ${listPanel("Top holders", "Concentration", detail.topHolders,
        ["rank", "wallet", "label", "percentage", "amount", "valueUsd", "realizedPnlUsd"],
        panelStatus(meta, "topHolders"), "Top-holder data was not returned, so concentration may be incomplete.")}
      ${listPanel("Liquidity events", "DEX-limited", detail.liquidityEvents,
        ["at", "time", "timestamp", "kind", "type", "event", "amountUsd", "volumeUsd", "wallet", "txHash"],
        panelStatus(meta, "liquidityEvents"), "Liquidity events are only supported for some DEXes and none were returned here.")}
      ${recordPanel("Solana mint check", "Public RPC verification", Object.keys(rpc).length ? rpc : detail.mintRpc, panelStatus(meta, "mintRpc"),
        "The optional Solana RPC mint check was not returned.")}
      <article class="panel"><div class="panel-head"><div><p class="panel-kicker">Fetched sample</p><h3>Recent trades</h3>
        <p class="panel-subtitle">Only the sample fetched for this report — not the token's full history.</p></div>
        ${statusChip(tradeStatus.status || (trades.length ? "ok" : "unavailable"))}</div>
        ${trades.length ? `<div class="table-wrap"><table class="compact-table">
          <caption>${trades.length} trades returned</caption>
          <thead><tr><th scope="col">Time</th><th scope="col">Kind</th><th scope="col">Value</th><th scope="col">Price</th><th scope="col">Wallet</th></tr></thead>
          <tbody>${trades.slice(0, 15).map((t) => `<tr>
            <td>${esc(parseTime(t.at) ? fmtDateTime(t.at) : "—")}</td>
            <td>${esc(firstText(t.kind, t.type) || "—")}</td>
            <td>${esc(fmtUsd(t.volumeUsd))}</td><td>${esc(fmtPrice(t.priceUsd))}</td>
            <td class="wallet" title="${esc(text(t.wallet))}">${esc(shortAddress(t.wallet) || "—")}</td>
          </tr>`).join("")}</tbody></table></div>`
          : `<div class="unavailable"><strong>Unavailable</strong><p>${esc(tradeStatus.reason || "No trades were returned for this report.")}</p></div>`}
      </article>
    </div>
  </section>`;
}

/* ------------------------------ Watchlist & alerts ------------------------------ */

function toggleWatch({ mint, pool = "", symbol = "", name = "" }) {
  if (!mint) return;
  if (isWatched(mint)) {
    state.watchlist = state.watchlist.filter((item) => item.mint !== mint);
    toast(`${symbol || shortAddress(mint)} removed from this browser's watchlist.`);
  } else {
    state.watchlist.unshift({ mint, poolAddress: pool, symbol, name, addedAt: new Date().toISOString() });
    toast(`${symbol || shortAddress(mint)} saved. Alerts are checked while the app is open.`);
  }
  writeStorage(STORAGE.watchlist, state.watchlist);
  if (state.scanner) { checkAlerts(); renderAlerts(); }
  renderWatchlist();
  if (state.scanner) renderScanner();
  if (state.detail && detailIdentity(state.detail).mint === mint) renderDetail();
}

function renderWatchlist() {
  $("#watchlist-count").textContent = `${state.watchlist.length} saved`;
  const region = $("#watchlist-region");
  if (!state.watchlist.length) {
    region.innerHTML = '<div class="empty-inline">Nothing saved yet. Use a star in the scanner or save a token from its evidence report.</div>';
    return;
  }
  region.innerHTML = state.watchlist.map((item) => {
    const pool = state.pools.find((p) => poolMint(p) === item.mint);
    const screen = pool ? screenOf(pool) : {};
    return `<div class="watch-item">
      <div><strong>${esc(item.symbol || (pool ? poolSymbol(pool) : "Saved token"))}${item.name ? ` · ${esc(item.name)}` : ""}</strong>
        <small>${esc(item.mint)}</small>
        <div class="watch-stats">${pool
          ? `Current scan — Alpha ${fmtScore(scoreValue(screen.alpha))} · Early ${fmtScore(scoreValue(screen.early))} · Risk ${fmtScore(scoreValue(screen.risk))} · Confidence ${fmtScore(scoreValue(screen.confidence))} · 1h ${esc(fmtPct(windowValue(pool, "priceChangePct", "h1")))}`
          : "Not in the current scan, so no current scanner score is claimed."}</div>
      </div>
      <div class="watch-actions">
        <button class="button button-secondary button-small" type="button" data-action="analyse"
          data-mint="${esc(item.mint)}" data-pool="${esc(item.poolAddress || "")}">Report</button>
        <button class="button button-ghost button-small" type="button" data-action="toggle-watch"
          data-mint="${esc(item.mint)}" data-symbol="${esc(item.symbol || "")}" aria-pressed="true">Remove</button>
      </div>
    </div>`;
  }).join("");
}

function checkAlerts() {
  const meta = obj(state.scanner?.meta);
  const stamp = text(meta.fetchedAt) || "undated-scan";
  const { alpha, risk, move } = state.alertSettings;
  let changed = false;
  for (const item of state.watchlist) {
    const pool = state.pools.find((p) => poolMint(p) === item.mint);
    if (!pool) continue;
    const screen = screenOf(pool);
    const checks = [
      ["alpha", scoreValue(screen.alpha), num(alpha), (v) => v >= num(alpha),
        (v) => `scanner Alpha is ${fmtScore(v)}, at or above your ${alpha} rule`],
      ["risk", scoreValue(screen.risk), num(risk), (v) => v >= num(risk),
        (v) => `Risk is ${fmtScore(v)}, at or above your ${risk} rule`],
      ["move", windowValue(pool, "priceChangePct", "h1"), num(move), (v) => Math.abs(v) >= num(move),
        (v) => `1h price move is ${fmtPct(v)}, beyond your ±${move}% rule`],
    ];
    for (const [type, value, threshold, test, describe] of checks) {
      if (value === null || threshold === null || !test(value)) continue;
      const id = `${stamp}|${item.mint}|${type}|${threshold}`;
      if (state.alerts.some((alert) => alert.id === id)) continue;
      state.alerts.unshift({
        id, mint: item.mint, symbol: item.symbol || poolSymbol(pool),
        message: describe(value), fetchedAt: meta.fetchedAt || null,
        checkedAt: new Date().toISOString(),
      });
      changed = true;
    }
  }
  state.alerts = state.alerts.slice(0, 30);
  if (changed) writeStorage(STORAGE.alerts, state.alerts);
}

function renderAlerts() {
  const region = $("#alerts-region");
  region.innerHTML = state.alerts.length
    ? state.alerts.slice(0, 8).map((alert) => `<div class="alert-item">
        <strong>${esc(alert.symbol || shortAddress(alert.mint))} — ${esc(alert.message)}</strong>
        <small>Scan ${esc(fmtDateTime(alert.fetchedAt))} · checked in-app ${esc(fmtDateTime(alert.checkedAt))}</small>
      </div>`).join("") +
      '<button class="button button-ghost button-small" type="button" data-action="clear-alerts">Clear alert history</button>'
    : '<div class="empty-inline">No alert rule has fired yet. Rules are checked on load and refresh, only for saved tokens present in that scan.</div>';
}

/* ------------------------------ Wiring ------------------------------ */

function clearFilters() {
  $("#filters").reset();
  renderScanner();
}

async function refreshScanner() {
  const button = $("#refresh-button");
  button.disabled = true;
  button.textContent = "Refreshing…";
  try {
    const data = await fetchJson("/api/refresh", { method: "POST" });
    let shown = true;
    if (Array.isArray(data.pools)) acceptScanner(data);
    else shown = await loadScanner(); // refresh returns a count, not pools
    toast(shown ? "Scan refreshed within the server rate guard."
      : "The server refreshed its cache, but reloading it here failed.");
  } catch (error) {
    // A cooldown or 429 is a stop signal: report it, never auto-retry.
    toast(error.status === 429
      ? `Refresh paused by the rate guard. ${error.message}`
      : `Refresh failed. ${error.message}`);
    $("#refresh-hint").textContent = error.message;
  } finally {
    button.disabled = false;
    button.innerHTML = '<span aria-hidden="true">↻</span> Refresh scan';
  }
}

function init() {
  document.title = `${PRODUCT.name} — ${PRODUCT.descriptor}`;
  $$("[data-product-name]").forEach((el) => { el.textContent = PRODUCT.name; });
  $$("[data-product-descriptor]").forEach((el) => { el.textContent = PRODUCT.descriptor; });
  $$("[data-product-tagline]").forEach((el) => { el.textContent = PRODUCT.tagline; });

  $("#alert-alpha").value = state.alertSettings.alpha;
  $("#alert-risk").value = state.alertSettings.risk;
  $("#alert-move").value = state.alertSettings.move;
  renderWatchlist();
  renderAlerts();

  $("#filters").addEventListener("input", renderScanner);
  $("#filters").addEventListener("submit", (event) => event.preventDefault());
  $("#filters-clear").addEventListener("click", clearFilters);
  $("#refresh-button").addEventListener("click", refreshScanner);

  $("#mint-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("#mint-input"), mint = input.value.trim();
    if (!BASE58.test(mint)) {
      $("#mint-error").textContent = "That does not look like a Solana mint: expected 32–44 base58 characters, with no spaces.";
      input.setAttribute("aria-invalid", "true");
      input.focus();
      return;
    }
    $("#mint-error").textContent = "";
    input.removeAttribute("aria-invalid");
    loadDetail(mint);
  });

  $("#alert-settings").addEventListener("submit", (event) => {
    event.preventDefault();
    state.alertSettings = {
      alpha: clamp($("#alert-alpha").value) ?? 60,
      risk: clamp($("#alert-risk").value) ?? 70,
      move: Math.max(0, num($("#alert-move").value) ?? 20),
    };
    writeStorage(STORAGE.alertSettings, state.alertSettings);
    $("#alert-alpha").value = state.alertSettings.alpha;
    $("#alert-risk").value = state.alertSettings.risk;
    $("#alert-move").value = state.alertSettings.move;
    if (state.scanner) checkAlerts();
    renderAlerts();
    $("#alert-settings-status").textContent = "Saved in this browser and checked against the current scan.";
  });

  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const { action, mint, pool, symbol, name, value } = button.dataset;
    if (action === "analyse") loadDetail(mint, pool || "");
    else if (action === "toggle-watch") toggleWatch({ mint, pool, symbol, name });
    else if (action === "retry-scanner") loadScanner();
    else if (action === "clear-filters") clearFilters();
    else if (action === "clear-alerts") {
      state.alerts = []; writeStorage(STORAGE.alerts, state.alerts); renderAlerts();
    } else if (action === "copy") {
      try { await navigator.clipboard.writeText(value); toast("Mint address copied."); }
      catch { toast(`Copy was blocked by the browser. Mint: ${value}`); }
    }
  });

  loadScanner();
}

init();
