#!/usr/bin/env node
// SolTide — Solana Trading Intelligence. Zero-dependency Node 20+ server.
// Serves the cached real scanner snapshot instantly; token detail and refresh
// are server-side, cached and rate-guarded. The CoinGecko Analyst key, when
// configured, lives only in this process's environment.
import { createServer } from "node:http";
import { readFile, realpath, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { APP_NAME, InputError, RateLimited, config, fetchSnapshot,
         fetchTokenDetail, isBase58 } from "./lib/coingecko.mjs";
import { analyzeDetail, screenPool } from "./lib/analytics.mjs";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
try { process.loadEnvFile(join(ROOT, ".env")); } catch { /* no .env: keyless */ }
// Env overrides exist for tests (temp fixture) and odd hosts; defaults are the app.
const PUBLIC = resolve(process.env.SOLTIDE_PUBLIC_DIR || join(ROOT, "public"));
const DATA_FILE = resolve(process.env.SOLTIDE_DATA_FILE || join(ROOT, "data/snapshot.json"));

// A typo in a host env var must not silently disable a rate guard (NaN
// comparisons are always false) or pick a mystery port.
const intEnv = (v, fallback, min = 0, max = Infinity) => {
  const n = typeof v === "string" && v.trim() ? Number(v) : NaN;
  // Integer only: PORT=4174.5 used to pass this check and crash listen().
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
const PORT = intEnv(process.env.PORT, 4174, 0, 65535);
const REFRESH_COOLDOWN_MS = intEnv(process.env.REFRESH_COOLDOWN_SECONDS, 300, 0, 86400) * 1000;
const DETAIL_CACHE_MS = intEnv(process.env.DETAIL_CACHE_SECONDS, 300, 0, 86400) * 1000;
// Keyless detail spends 2-3 calls from a ~5/min shared pool, so uncached
// keyless details are spaced; cached tokens stay instant.
const DETAIL_SPACING_MS = intEnv(process.env.DETAIL_SPACING_SECONDS, 15, 0, 3600) * 1000;

const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css",
  ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".webp": "image/webp", ".ico": "image/x-icon" };
// Token names/symbols in the data are untrusted. Everything the page loads
// is same-origin; bar widths go through CSSOM (el.style.width), which CSP
// does not gate, so no 'unsafe-inline' is needed. This matches the meta CSP
// in index.html, plus frame-ancestors (which a meta tag cannot set).
const HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self'; " +
    "style-src 'self'; img-src 'self'; connect-src 'self'; font-src 'self'; " +
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
};

function loadSnapshot(raw) {
  if (!Array.isArray(raw?.pools) || typeof raw.fetchedAt !== "string"
      || !Number.isFinite(Date.parse(raw.fetchedAt)))
    throw new Error("snapshot is not a snapshot (pools/fetchedAt missing)");
  const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 50) : []);
  return { ...raw,
    mode: raw.mode === "analyst" ? "analyst" : "keyless",
    notes: strings(raw.notes), sources: strings(raw.sources),
    apiCalls: Array.isArray(raw.apiCalls)
      ? raw.apiCalls.filter((c) => c && typeof c === "object").slice(0, 50) : [],
    sol: raw.sol && typeof raw.sol === "object" && !Array.isArray(raw.sol) ? raw.sol : null,
    // A corrupt/tampered cache file must not serve junk pools (or an
    // address that could become an upstream path) or crash the scanner.
    pools: raw.pools.filter((p) => p && typeof p === "object" && !Array.isArray(p)
      && isBase58(p.poolAddress)).slice(0, 250) };
}

let snapshot;
// "disk-cache" = the bundled/host cache loaded at boot, "live-refresh" = a
// refresh this process performed, "none" = nothing yet. meta.mode stays the
// data mode (keyless/analyst); origin is a separate fact.
let snapshotOrigin = "disk-cache";
try {
  snapshot = loadSnapshot(JSON.parse(await readFile(DATA_FILE, "utf8")));
} catch {
  snapshotOrigin = "none";
  // No bundled snapshot yet: start honest and empty, refresh can fetch one.
  snapshot = { fetchedAt: null, mode: config().mode, pools: [], sol: null,
    sources: [], apiCalls: [],
    notes: ["no cached snapshot on this host yet; use refresh to fetch a real one"] };
}
let refreshing = false;
let lastRefreshAttemptAt = 0;
let lastDetailAttemptAt = 0;
const detailCache = new Map();   // key -> {at, body}
const detailInFlight = new Map();
let detailGeneration = 0; // bumped by refresh

function send(res, status, body, type = "application/json", extra = {}) {
  // The scanner JSON is ~700KB of evidence text; gzip cuts it to a fraction
  // on slow connections. Only when the client asked for it, never for HEAD.
  const size = typeof body === "string" || Buffer.isBuffer(body) ? body.length : 0;
  if (size > 1024 && /json|text|javascript|svg/.test(type)
      && /\bgzip\b/.test(res.req.headers["accept-encoding"] || "")) {
    body = gzipSync(body);
    extra = { ...extra, "content-encoding": "gzip", vary: "accept-encoding" };
  }
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...HEADERS, ...extra });
  res.end(res.req.method === "HEAD" ? undefined : body);
}
const json = (res, status, obj, extra) => send(res, status, JSON.stringify(obj), "application/json", extra);

let scannerCache = null; // {snapshot, origin, text} — rebuilt only on refresh
function scannerBody() {
  if (scannerCache?.snapshot === snapshot && scannerCache.origin === snapshotOrigin)
    return scannerCache.body;
  // Screen against the snapshot's own clock, so pool age and freshness in a
  // cached snapshot are never quietly re-dated to "now".
  const nowMs = Date.parse(snapshot.fetchedAt) || Date.now();
  const body = {
    meta: { mode: snapshot.mode, serverMode: config().mode,
            fetchedAt: snapshot.fetchedAt, sources: snapshot.sources,
            notes: snapshot.notes, apiCalls: snapshot.apiCalls,
            refreshCooldownSeconds: REFRESH_COOLDOWN_MS / 1000, snapshotOrigin },
    sol: snapshot.sol,
    pools: snapshot.pools.map((p) => ({ ...p, screen: screenPool(p, nowMs) })),
  };
  scannerCache = { snapshot, origin: snapshotOrigin, body };
  return body;
}

async function tokenDetail(mint, poolAddress) {
  // The scanner pool saves a call only while it is fresh. A bundled snapshot
  // can be hours old, and its price/reserve must not be re-dated as a detail
  // fetched now (accuracy audit 12 Dec): past 15 minutes the adapter fetches
  // the pool (or the token's top pools) fresh, one extra call.
  const snapshotFresh = Date.now() - (Date.parse(snapshot.fetchedAt) || 0) <= 15 * 60_000;
  const knownPool = snapshotFresh ? snapshot.pools.find((p) =>
    (poolAddress ? p.poolAddress === poolAddress
                 : p.base?.mint === mint)) || null : null;
  // Smart-money discovery shortlist: other liquid scanner tokens, best 24h
  // volume first. The adapter caps this at 3 extra top-trader calls.
  const shortlistMints = [...new Map(snapshot.pools
    .filter((p) => p.base?.mint && p.base.mint !== mint && (p.reserveUsd || 0) >= 20000)
    .sort((a, b) => (b.volumeUsd?.h24 || 0) - (a.volumeUsd?.h24 || 0))
    .map((p) => [p.base.mint, p.base.mint])).values()].slice(0, 3);
  const detail = await fetchTokenDetail({ mint, poolAddress, knownPool, shortlistMints });
  detail.analysis = analyzeDetail({
    mint, token: detail.token ?? null,
    pool: detail.pool, ohlcv: detail.ohlcv, trades: detail.trades,
    tokenInfo: detail.tokenInfo, holdersChart: detail.holdersChart,
    topHolders: detail.topHolders, liquidityEvents: detail.liquidityEvents,
    mintRpc: detail.mintRpc, smartMoney: detail.smartMoney,
    nowMs: Date.now(), fetchedAt: detail.meta.fetchedAt,
  });
  return detail;
}

const server = createServer(async (req, res) => {
  try {
    if ((req.url || "").length > 4096) return json(res, 414, { error: "URL too long" });
    let url;
    try { url = new URL(req.url, "http://localhost"); }
    catch { return json(res, 400, { error: "bad URL" }); }
    if (url.pathname === "/api/refresh") {
      if (req.method !== "POST") return json(res, 405, { error: "POST only" }, { allow: "POST" });
      // Refresh spends provider calls: no cross-origin form posts, no bodies.
      if (req.headers.origin) {
        let originHost = null;
        try { originHost = new URL(req.headers.origin).host; } catch { /* refused below */ }
        if (originHost !== req.headers.host)
          return json(res, 403, { error: "cross-origin refresh refused" });
      }
      if (Number(req.headers["content-length"] || 0) > 8192)
        return json(res, 413, { error: "refresh takes no body" });
      if (refreshing) return json(res, 409, { error: "refresh already running" });
      // Cooldown counts from the last ATTEMPT, not just the last success:
      // after a provider 429 the cached snapshot stays old, and without
      // this every click would hit the provider again immediately.
      // Clamp a future-dated cache to now, or the wait could read as years.
      const fetchedMs = Math.min(Date.parse(snapshot.fetchedAt) || 0, Date.now());
      const since = Date.now() - Math.max(fetchedMs, lastRefreshAttemptAt);
      if (snapshot.fetchedAt && since < REFRESH_COOLDOWN_MS) {
        const wait = Math.ceil((REFRESH_COOLDOWN_MS - since) / 1000);
        return json(res, 429, {
          error: `refresh allowed again in ${wait}s (rate-limit guard); cached snapshot kept` },
          { "retry-after": String(wait) });
      }
      if (!snapshot.fetchedAt && Date.now() - lastRefreshAttemptAt < REFRESH_COOLDOWN_MS && lastRefreshAttemptAt) {
        const wait = Math.ceil((REFRESH_COOLDOWN_MS - (Date.now() - lastRefreshAttemptAt)) / 1000);
        return json(res, 429, { error: `refresh allowed again in ${wait}s (rate-limit guard)` },
          { "retry-after": String(wait) });
      }
      refreshing = true;
      lastRefreshAttemptAt = Date.now();
      try {
        snapshot = loadSnapshot(await fetchSnapshot());
        snapshotOrigin = "live-refresh";
        detailCache.clear(); detailGeneration++; // stale details must not pose as current
        // Atomic replace: a crash mid-write must not corrupt the only cache.
        await mkdir(dirname(DATA_FILE), { recursive: true })
          .then(() => writeFile(DATA_FILE + ".tmp", JSON.stringify(snapshot, null, 2) + "\n"))
          .then(() => rename(DATA_FILE + ".tmp", DATA_FILE))
          .catch(() => {}); // read-only host: keep in memory
        return json(res, 200, { fetchedAt: snapshot.fetchedAt, pools: snapshot.pools.length, notes: snapshot.notes });
      } catch (e) {
        return json(res, 502, { error: `live refresh failed, keeping cached snapshot: ${e.message}` });
      } finally { refreshing = false; }
    }
    if (req.method !== "GET" && req.method !== "HEAD")
      return json(res, 405, { error: "GET only" }, { allow: "GET, HEAD" });
    if (url.pathname === "/api/health") return json(res, 200, { ok: true,
      mode: config().mode, fetchedAt: snapshot.fetchedAt, snapshotOrigin,
      pools: snapshot.pools.length });
    if (url.pathname === "/api/scanner") return json(res, 200, scannerBody());
    if (url.pathname === "/api/token") {
      const mint = url.searchParams.get("mint") || "";
      const pool = url.searchParams.get("pool") || null;
      if (!isBase58(mint)) return json(res, 400, { error: "mint must be a Solana base58 address" });
      if (pool && !isBase58(pool)) return json(res, 400, { error: "pool must be a Solana base58 address" });
      const key = `${mint}|${pool || ""}`;
      const cached = detailCache.get(key);
      if (cached && Date.now() - cached.at < DETAIL_CACHE_MS) return json(res, 200, cached.body);
      if (!detailInFlight.has(key)) {
        // Analyst mode has no keyless spacing, so cap parallel upstream work
        // (each detail is many provider calls) instead of bursting the key.
        if (detailInFlight.size >= 3)
          return json(res, 503, { error: "other token reports are still fetching; retry shortly" },
                      { "retry-after": "5" });
        if (!config().key && lastDetailAttemptAt &&
            Date.now() - lastDetailAttemptAt < DETAIL_SPACING_MS) {
          const wait = Math.ceil((DETAIL_SPACING_MS - (Date.now() - lastDetailAttemptAt)) / 1000);
          return json(res, 429, {
            error: `keyless data pool is ~5 calls/min; uncached token detail allowed again in ${wait}s (cached tokens stay instant)` },
            { "retry-after": String(wait) });
        }
        lastDetailAttemptAt = Date.now();
        const generation = detailGeneration;
        detailInFlight.set(key, tokenDetail(mint, pool)
          .then((body) => {
            // A refresh during the fetch cleared the cache: do not re-add
            // a report built on the previous snapshot's pool context.
            if (generation === detailGeneration) {
              if (detailCache.size >= 100) detailCache.delete(detailCache.keys().next().value);
              detailCache.set(key, { at: Date.now(), body });
            }
            return body; })
          .finally(() => detailInFlight.delete(key)));
      }
      try { return json(res, 200, await detailInFlight.get(key)); }
      catch (e) {
        if (e instanceof InputError) return json(res, e.status, { error: e.message });
        if (e instanceof RateLimited) return json(res, 429, { error: `${e.message}; try again later` });
        return json(res, 502, { error: `token detail failed: ${e.message}` });
      }
    }
    if (url.pathname.startsWith("/api/")) return json(res, 404, { error: "unknown API route" });
    if (url.pathname === "/favicon.ico") // no icon file; silence the 404 noise
      return send(res, 204, "", "image/x-icon", { "cache-control": "public, max-age=86400" });
    // Static: public/ plus the one shared analytics module (no secrets in it).
    // Resolve first, then check containment — never pattern-match ".." away.
    let file;
    if (url.pathname === "/") file = join(PUBLIC, "index.html");
    else if (url.pathname === "/lib/analytics.mjs") file = join(ROOT, "lib/analytics.mjs");
    else {
      let decoded;
      try { decoded = decodeURIComponent(url.pathname); } catch { return send(res, 400, "bad path", "text/plain"); }
      if (decoded.includes("\0") || decoded.split("/").some((s) => s.startsWith(".")))
        return send(res, 403, "forbidden", "text/plain");
      file = resolve(PUBLIC, "." + decoded);
      if (file !== PUBLIC && !file.startsWith(PUBLIC + sep))
        return send(res, 403, "forbidden", "text/plain");
    }
    if (url.pathname !== "/lib/analytics.mjs") {
      // resolve() does not follow symlinks: a link inside public/ pointing
      // out of it passed the check above. Containment is on the real path.
      const [real, publicReal] = await Promise.all([
        realpath(file).catch(() => null), realpath(PUBLIC).catch(() => PUBLIC)]);
      if (!real) return send(res, 404, "not found", "text/plain");
      if (real !== publicReal && !real.startsWith(publicReal + sep))
        return send(res, 403, "forbidden", "text/plain");
      file = real;
    }
    let body;
    try { body = await readFile(file); }
    catch { return send(res, 404, "not found", "text/plain"); }
    return send(res, 200, body, TYPES[extname(file)] || "application/octet-stream");
  } catch {
    // A scanner/adapter bug is a 500, not a misleading 404; no internals out.
    if (res.headersSent) return res.destroy();
    return json(res, 500, { error: "internal error" });
  }
});
server.listen(PORT, () => console.log(
  `${APP_NAME} http://localhost:${server.address().port}  mode=${config().mode}  snapshot=${snapshot.fetchedAt}  pools=${snapshot.pools.length}`));
