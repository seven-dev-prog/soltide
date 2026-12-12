// SolTide data adapter — CoinGecko / GeckoTerminal + one thrifty Solana RPC
// mint check. Server-side only; the API key never reaches the browser or a log.
//
// Modes, chosen by environment:
//   Analyst (COINGECKO_API_KEY set): https://pro-api.coingecko.com/api/v3
//     header `x-cg-pro-api-key`, onchain under /onchain/...
//   Keyless (no key): official public API — api.coingecko.com/api/v3 and
//     api.geckoterminal.com/api/v2, ~5 calls/min each, dynamic shared pool.
//
// Endpoint shapes below were verified against the official CoinGecko docs on
// 12 Dec 2026 (wallet PnL, wallet/token/pool trades, top traders/holders,
// holders chart, token info, pool liquidity events, pool OHLCV, pool
// megafilter). Analyst-only shapes are still Beta/unproven against a live
// hackathon key, so every parser is defensive: missing or malformed fields
// become null / an honest "unavailable" panel, never invented numbers.
//
// Call budget:
//   scanner  keyless 3 calls (2 trending pages + 1 batched markets),
//            Analyst 4 (2 megafilter trending + 1 newest + markets)
//   detail   keyless 2-3 CoinGecko/GeckoTerminal calls + 1 RPC check,
//            Analyst ~7 panel calls + <=4 top-trader discovery calls +
//            <=12 wallet-PnL calls (PnL cached 6h, detail cached by server)
// HTTP 429 stops that provider host for the rest of the operation: no retries.

import { qualifyWallet, walletStats } from "./analytics.mjs";

export const APP_NAME = "SolTide";
export const APP_DESCRIPTION =
  "Solana Trading Intelligence — see the money flow before the price wave.";

export class RateLimited extends Error {}
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export class InputError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** CoinGecko numerics arrive as strings, numbers, null or "" — anything
 *  non-finite becomes null (never 0, never invented). */
export function num(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  // Strict decimal only: Number() alone would read "0x10" as 16 and a blind
  // comma-strip would read "1,2,3" as 123 — invented numbers, not data.
  const t = v.trim().replace(/^\$/, "");
  if (!/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?(?:[eE][+-]?\d+)?$/.test(t)
      && !/^[+-]?\.\d+(?:[eE][+-]?\d+)?$/.test(t)) return null;
  const n = Number(t.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}
const positive = (v) => { const n = num(v); return n !== null && n > 0 ? n : null; };
const nonNeg = (v) => { const n = num(v); return n !== null && n >= 0 ? n : null; };
const pct = (v) => { const n = num(v); return n !== null && n >= 0 && n <= 100 ? n : null; };
const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
// Missing boolean is unknown (null), never false/"No".
const boolOrNull = (v) => (typeof v === "boolean" ? v : null);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const arr = (v, cap) => (Array.isArray(v) ? v.slice(0, cap) : []);
// Provider timestamps are ISO; "150" or "not-a-date" must become null, never
// a quietly re-dated point. Date.parse still rejects impossible dates.
const iso = (v) => { const t = str(v);
  return t && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(t) && Number.isFinite(Date.parse(t)) ? t : null; };

// Solana addresses: base58, 32-44 chars. This rejects path tricks and EVM
// addresses before they can reach an upstream URL.
export const isBase58 = (v) =>
  typeof v === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);
// Every address that can reach an upstream URL or the UI goes through this:
// a provider pool "address" of "../../x" must not become a path.
const addr = (v) => { const t = str(v); return isBase58(t) ? t : null; };
const cgId = (v) => { const t = str(v);
  return t && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(t) ? t : null; };

export function config(env = process.env) {
  const key = typeof env?.COINGECKO_API_KEY === "string" ? env.COINGECKO_API_KEY.trim() : "";
  return key
    ? { mode: "analyst", key,
        marketsBase: "https://pro-api.coingecko.com/api/v3",
        onchainBase: "https://pro-api.coingecko.com/api/v3/onchain" }
    : { mode: "keyless", key: null,
        marketsBase: "https://api.coingecko.com/api/v3",
        onchainBase: "https://api.geckoterminal.com/api/v2" };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One sequential, paced client per operation. Tracks calls (URLs only —
 *  the key travels in a header, never in a URL), and remembers which hosts
 *  answered 429 so nothing in this operation touches them again. */
export function createClient(cfg, { fetchImpl = fetch, delayMs } = {}) {
  const calls = [];
  const stopped = new Set();
  const lastCallAt = new Map();
  const pace = delayMs ?? (cfg.key ? 120 : 1400); // keyless pool is ~5/min
  // Starts are serialized through one gate, so a few calls may be in flight
  // at once (wallet PnL) without ever starting closer than the pace, and a
  // 429 recorded by any of them stops every later start for that host.
  let gate = Promise.resolve();
  async function getJson(url) {
    const host = new URL(url).host;
    let release;
    const prev = gate;
    gate = new Promise((r) => { release = r; });
    await prev;
    try {
      if (stopped.has(host)) throw new RateLimited(`provider ${host} stopped after 429`);
      const since = Date.now() - (lastCallAt.get(host) || 0);
      if (lastCallAt.has(host) && since < pace) await sleep(pace - since);
      if (stopped.has(host)) throw new RateLimited(`provider ${host} stopped after 429`);
      lastCallAt.set(host, Date.now());
    } finally { release(); }
    const headers = { accept: "application/json" };
    if (cfg.key) headers["x-cg-pro-api-key"] = cfg.key;
    let res;
    try {
      res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      calls.push({ url, status: 0, at: new Date().toISOString() });
      // Never echo the raw fetch message: it is provider/transport text and
      // must not be able to carry a header or credential into a client reply.
      const code = e?.cause?.code || e?.code;
      throw new Error(`network error from ${host}: ${e?.name === "TimeoutError" ? "timeout"
        : /^[A-Z][A-Z0-9_]*$/.test(code || "") ? code : "fetch failed"}`);
    }
    calls.push({ url, status: res.status, at: new Date().toISOString() });
    if (res.status === 429) {
      stopped.add(host);
      throw new RateLimited(`429 from ${host}; provider stopped, no retry`);
    }
    if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status} from ${host}${new URL(url).pathname}`);
    try { return await res.json(); }
    catch (e) { throw new Error(e?.name === "TimeoutError"
      ? `timeout reading body from ${host}`
      : `invalid JSON from ${host}${new URL(url).pathname}`); }
  }
  return { cfg, calls, stopped, getJson };
}

// ---------------------------------------------------------------- pools
const WINDOWS = ["m5", "m15", "m30", "h1", "h6", "h24"];

function tokenFromIncluded(included, rel) {
  const id = str(rel?.data?.id);
  const raw = id ? included.get(id)?.attributes : null;
  const a = isObj(raw) ? raw : {};
  return {
    // Relationship ids look like "solana_<address>"; prefer the attribute.
    mint: addr(a.address) || (id ? addr(id.replace(/^solana_/, "")) : null),
    symbol: str(a.symbol), name: str(a.name),
    coingeckoId: cgId(a.coingecko_coin_id),
  };
}

function normalizePool(item, included, source) {
  const a = isObj(item?.attributes) ? item.attributes : {};
  const rel = isObj(item?.relationships) ? item.relationships : {};
  const dexId = str(rel.dex?.data?.id);
  const windows = (obj, pick) =>
    Object.fromEntries(WINDOWS.map((w) => [w, pick(obj?.[w])]));
  // top_pools responses include no token/dex rows: the pool name
  // ("KMNO / USDC") still carries both symbols, and known DEX ids have
  // display names. Labels only; mints always come from relationships.
  const nameParts = (str(a.name) || "").split(" / ").map((x) => x.trim());
  const DEX_NAMES = { orca: "Orca", raydium: "Raydium", "raydium-clmm": "Raydium (CLMM)",
    pumpswap: "PumpSwap", "pump-fun": "Pump.fun", meteora: "Meteora",
    "meteora-damm-v2": "Meteora DAMM V2", jupiter: "Jupiter" };
  const base = tokenFromIncluded(included, rel.base_token);
  const quoteRaw = tokenFromIncluded(included, rel.quote_token);
  if (!base.symbol && nameParts.length === 2) base.symbol = nameParts[0].slice(0, 64) || null;
  return {
    poolAddress: addr(a.address) || addr(str(item?.id)?.replace(/^solana_/, "")),
    name: str(a.name),
    dexId,
    dexName: str(dexId ? included.get(dexId)?.attributes?.name : null) || DEX_NAMES[dexId] || dexId,
    base,
    quote: { mint: quoteRaw.mint, name: quoteRaw.name,
             symbol: quoteRaw.symbol || (nameParts.length === 2 ? nameParts[1].slice(0, 64) || null : null) },
    priceUsd: positive(a.base_token_price_usd),
    fdvUsd: positive(a.fdv_usd),
    // Unverified market cap comes back null or "0.0"; positive() keeps it null.
    marketCapUsd: positive(a.market_cap_usd),
    marketCapSource: positive(a.market_cap_usd) ? "GeckoTerminal" : null,
    reserveUsd: positive(a.reserve_in_usd),
    poolCreatedAt: iso(a.pool_created_at),
    volumeUsd: windows(a.volume_usd, nonNeg),
    priceChangePct: windows(a.price_change_percentage, num),
    transactions: windows(a.transactions, (t) => ({
      buys: nonNeg(t?.buys), sells: nonNeg(t?.sells),
      buyers: nonNeg(t?.buyers), sellers: nonNeg(t?.sellers),
    })),
    source,
  };
}

/** Normalize a pool list, a single-pool response, or pools inside `included`. */
export function normalizePools(payload, source) {
  const includedList = arr(payload?.included, 1000).filter((i) => isObj(i) && str(i.id));
  const included = new Map(includedList.map((i) => [i.id, i]));
  const data = Array.isArray(payload?.data) ? arr(payload.data, 250)
    : payload?.data?.type === "pool" ? [payload.data]
    : includedList.filter((i) => i.type === "pool").slice(0, 250);
  return data.map((p) => normalizePool(p, included, source)).filter((p) => p.poolAddress);
}

export function mergePools(lists) {
  const byAddress = new Map();
  for (const list of arr(lists, 20)) for (const p of arr(list, 250)) {
    if (!isObj(p) || !isBase58(p.poolAddress)) continue;
    const seen = byAddress.get(p.poolAddress);
    if (seen) seen.sourceLists = [...new Set([...(seen.sourceLists || [seen.source]), p.source])];
    else byAddress.set(p.poolAddress, { ...p, sourceLists: [p.source] });
  }
  return [...byAddress.values()];
}

// ---------------------------------------------------------------- scanner
export async function fetchSnapshot(env = process.env, opts = {}) {
  const cfg = config(env);
  const client = createClient(cfg, opts);
  const notes = [];
  const include = "include=base_token,quote_token,dex";
  const jobs = cfg.key
    ? [
        // Analyst+ pool megafilter, 20/page. no_honeypot is NOT supported
        // for Solana, so it is deliberately not requested.
        [`${cfg.onchainBase}/pools/megafilter?networks=solana&${include}&sort=h1_trending&reserve_in_usd_min=5000&page=1`, "megafilter h1_trending p1"],
        [`${cfg.onchainBase}/pools/megafilter?networks=solana&${include}&sort=h1_trending&reserve_in_usd_min=5000&page=2`, "megafilter h1_trending p2"],
        [`${cfg.onchainBase}/pools/megafilter?networks=solana&${include}&sort=pool_created_at_desc&reserve_in_usd_min=5000&page=1`, "megafilter newest p1"],
      ]
    : [
        [`${cfg.onchainBase}/networks/solana/trending_pools?${include}&page=1`, "trending_pools p1"],
        [`${cfg.onchainBase}/networks/solana/trending_pools?${include}&page=2`, "trending_pools p2"],
      ];
  const lists = [];
  for (const [url, label] of jobs) {
    try { lists.push(normalizePools(await client.getJson(url), label)); }
    catch (e) {
      notes.push(`${label} stopped: ${e.message}`);
      if (e instanceof RateLimited) break; // 429: provider is done for this run
    }
  }
  const pools = mergePools(lists);
  if (!pools.length) throw new Error(`No pools returned. ${notes.join("; ")}`);

  // One batched CoinGecko /coins/markets call: SOL context + every pool base
  // token GeckoTerminal maps to a CoinGecko coin id.
  const ids = [...new Set(["solana", ...pools.map((p) => p.base?.coingeckoId).filter(Boolean)])]
    .slice(0, 250); // one page of 250; never an unbounded provider-driven URL
  let markets = [];
  if (client.stopped.size && cfg.key)
    notes.push("CoinGecko markets skipped after 429 (same provider host)");
  else try {
    const url = `${cfg.marketsBase}/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids.join(","))}&per_page=250&page=1`;
    markets = await client.getJson(url);
    if (!Array.isArray(markets)) { notes.push("coins/markets returned a non-array; ignored"); markets = []; }
  } catch (e) { notes.push(`CoinGecko markets stopped: ${e.message}`); }
  // Map, not an object: byId["constructor"]/__proto__ would be truthy
  // prototype junk posing as a CoinGecko market row.
  const byId = new Map(arr(markets, 250).filter((m) => isObj(m) && cgId(m.id))
    .map((m) => [m.id, m]));
  for (const p of pools) {
    const m = p.base?.coingeckoId ? byId.get(p.base.coingeckoId) : null;
    p.coingecko = m ? {
      id: m.id, marketCapUsd: positive(m.market_cap),
      fdvUsd: positive(m.fully_diluted_valuation), rank: positive(m.market_cap_rank),
      totalVolumeUsd: nonNeg(m.total_volume), priceUsd: positive(m.current_price),
      priceChange24hPct: num(m.price_change_percentage_24h),
      lastUpdated: iso(m.last_updated),
    } : null;
    if (!p.marketCapUsd && p.coingecko?.marketCapUsd) {
      p.marketCapUsd = p.coingecko.marketCapUsd;
      p.marketCapSource = "CoinGecko";
    }
  }
  const sol = byId.get("solana") || null;
  return {
    kind: "real-cached-snapshot",
    fetchedAt: new Date().toISOString(),
    mode: cfg.mode,
    network: "solana",
    sources: cfg.key
      ? ["CoinGecko Analyst onchain: GET /onchain/pools/megafilter?networks=solana (h1_trending p1-2, newest p1, reserve >= $5,000)",
         "CoinGecko: GET /coins/markets?vs_currency=usd&ids=solana,<mapped base tokens>"]
      : ["GeckoTerminal onchain: GET /networks/solana/trending_pools?include=base_token,quote_token,dex (pages 1-2)",
         "CoinGecko: GET /coins/markets?vs_currency=usd&ids=solana,<mapped base tokens>"],
    apiCalls: client.calls,
    notes,
    sol: sol ? { priceUsd: positive(sol.current_price), marketCapUsd: positive(sol.market_cap),
                 totalVolumeUsd: nonNeg(sol.total_volume),
                 priceChange24hPct: num(sol.price_change_percentage_24h),
                 lastUpdated: iso(sol.last_updated) } : null,
    pools,
  };
}

// ---------------------------------------------------------------- panels
export function normalizeOhlcv(payload) {
  return arr(payload?.data?.attributes?.ohlcv_list, 500)
    .filter((c) => Array.isArray(c) && c.length >= 6 && positive(c[0]) !== null)
    .map((c) => ({ t: num(c[0]), o: positive(c[1]), h: positive(c[2]),
                   l: positive(c[3]), c: positive(c[4]), v: nonNeg(c[5]) }))
    .sort((a, b) => a.t - b.t);
}

/** Trades, re-oriented to the SELECTED mint. The provider `kind` is pool-base
 *  oriented (docs examples show a token-trades row selling the queried token
 *  labelled "buy"), so direction is derived from from/to token addresses
 *  whenever the mint is one of them; the provider kind is kept for audit. */
export function normalizeTrades(payload, mint) {
  const seenRows = new Set();
  return arr(payload?.data, 1000).map((item) => {
    const a = isObj(item?.attributes) ? item.attributes : {};
    const from = addr(a.from_token_address), to = addr(a.to_token_address);
    // A row whose known addresses do not involve the mint (or are mint->mint)
    // is not this token's flow; only address-less rows may use provider kind.
    if ((from || to) && from !== mint && to !== mint) return null;
    if (from === mint && to === mint) return null;
    const kind = to === mint ? "buy" : from === mint ? "sell"
      : (a.kind === "buy" || a.kind === "sell" ? a.kind : null);
    return {
      at: iso(a.block_timestamp), kind, providerKind: str(a.kind),
      volumeUsd: nonNeg(a.volume_in_usd), wallet: addr(a.tx_from_address),
      txHash: str(a.tx_hash),
      priceUsd: positive(to === mint ? a.price_to_in_usd
        : from === mint ? a.price_from_in_usd
        : kind === "buy" ? a.price_to_in_usd : a.price_from_in_usd),
      poolAddress: addr(a.pool_address), dexId: str(a.pool_dex),
      isAnomalous: boolOrNull(a.is_anomalous),
    };
  }).filter((t) => t?.at && t.kind)
  // An exact repeated page row is one trade. Analytics dedupes its own flow,
  // but the cohort flow below sums these rows directly, so the duplicate
  // must die here or cohort dollars double-count (accuracy audit 12 Dec).
  .filter((t) => {
    if (!t.txHash) return true;
    const id = JSON.stringify(t);
    if (seenRows.has(id)) return false;
    seenRows.add(id);
    return true;
  });
}

const authorityValue = (v) => typeof v !== "string" || !v.trim() ? undefined // unknown, not revoked
  : ["no", "none", "revoked", "renounced"].includes(v.trim().toLowerCase()) ? null
  : v.trim().toLowerCase() === "yes" ? true
  : addr(v) ?? undefined; // any other string is unknown, not "active"

export function normalizeTokenInfo(payload) {
  const a = payload?.data?.attributes;
  if (!isObj(a)) return null;
  const holders = isObj(a.holders) ? a.holders : {};
  const d = isObj(holders.distribution_percentage) ? holders.distribution_percentage : {};
  const holderCount = nonNeg(holders.count);
  const top10Pct = pct(d.top_10);
  return {
    mint: addr(a.address), name: str(a.name), symbol: str(a.symbol),
    decimals: nonNeg(a.decimals), coingeckoId: cgId(a.coingecko_coin_id),
    gtScore: pct(a.gt_score),
    gtScoreDetails: isObj(a.gt_score_details)
      ? Object.fromEntries(Object.entries(a.gt_score_details).slice(0, 20)
          .map(([k, v]) => [k, pct(v)])) : null,
    gtVerified: boolOrNull(a.gt_verified),
    holderCount, top10Pct,
    holders: {
      count: holderCount,
      distributionPct: { top10: top10Pct, r11_20: pct(d["11_20"]),
        r21_40: pct(d["21_40"]), rest: pct(d.rest) },
      lastUpdated: iso(holders.last_updated),
    },
    // Docs example: "no" = no authority. Present-and-null means revoked in
    // analytics; the verbatim status is kept alongside for the UI.
    mintAuthority: authorityValue(a.mint_authority),
    freezeAuthority: authorityValue(a.freeze_authority),
    mintAuthorityStatus: str(a.mint_authority),
    freezeAuthorityStatus: str(a.freeze_authority),
    // Not supported for Solana: expect "unknown"; other types are not data.
    isHoneypot: typeof a.is_honeypot === "boolean" ? a.is_honeypot : str(a.is_honeypot),
    developerAddress: addr(a.developer_address),
    developerHoldingPct: pct(a.developer_holding_percentage),
    developerPct: pct(a.developer_holding_percentage),
    // Token metadata is untrusted: only http(s) may become a UI link.
    websites: arr(a.websites, 10).filter((w) => typeof w === "string" && /^https?:\/\//i.test(w.trim())),
    twitterHandle: str(a.twitter_handle), telegramHandle: str(a.telegram_handle),
    twitter: str(a.twitter_handle), telegram: str(a.telegram_handle),
    description: str(a.description),
    categories: arr(a.categories, 20).filter((c) => typeof c === "string"),
    launchpad: isObj(a.launchpad_details) ? {
      graduationPct: pct(a.launchpad_details.graduation_percentage),
      completed: boolOrNull(a.launchpad_details.completed),
      completedAt: iso(a.launchpad_details.completed_at),
    } : null,
    beta: "holders data is Beta per CoinGecko docs",
  };
}

export function normalizeHoldersChart(payload) {
  return arr(payload?.data?.attributes?.token_holders_list, 366)
    .filter((p) => Array.isArray(p) && iso(p[0]) && nonNeg(p[1]) !== null)
    .map((p) => ({ at: iso(p[0]), t: Math.floor(Date.parse(p[0]) / 1000),
                   count: nonNeg(p[1]), holders: nonNeg(p[1]) }))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

export function normalizeTopHolders(payload) {
  return arr(payload?.data?.attributes?.holders, 100).filter(isObj).map((h) => ({
    rank: positive(h.rank), address: addr(h.address), wallet: addr(h.address),
    label: str(h.label), amount: nonNeg(h.amount),
    percentage: pct(h.percentage), pct: pct(h.percentage),
    valueUsd: nonNeg(h.value), realizedPnlUsd: num(h.realized_pnl_usd),
    unrealizedPnlUsd: num(h.unrealized_pnl_usd),
  })).filter((h) => h.address);
}

export function normalizeLiquidityEvents(payload) {
  return arr(payload?.data, 500).map((item) => {
    const a = isObj(item?.attributes) ? item.attributes : {};
    return { at: iso(a.block_timestamp), kind: str(a.kind),
             volumeUsd: nonNeg(a.volume_in_usd), wallet: addr(a.tx_from_address),
             txHash: str(a.tx_hash), baseTokenAmount: nonNeg(a.base_token_amount),
             quoteTokenAmount: nonNeg(a.quote_token_amount) };
  }).filter((e) => e.at && (e.kind === "add" || e.kind === "remove"));
}

// ------------------------------------------------------------- smart money
// Track record + cohort gate live in analytics.mjs (walletStats /
// qualifyWallet) so the methodology has exactly one source of truth.

// Wallet PnL is slow-moving and the most expensive panel: cache 6h per wallet.
const pnlCache = new Map();
const PNL_TTL_MS = 6 * 3600_000;

async function fetchSmartMoney(client, { mint, trades, shortlistMints = [], notes }) {
  const cfg = client.cfg;
  // Discovery: top traders of the selected token + up to 3 other shortlist
  // tokens. This is a tracked cohort found from scanned tokens — biased by
  // construction, never "all Solana smart money" — and coverage says so.
  const discovery = [mint, ...shortlistMints.filter((m) => m !== mint && isBase58(m)).slice(0, 3)];
  const candidates = new Map();
  let discoveryOk = 0;
  for (const [i, m] of discovery.entries()) {
    try {
      const payload = await client.getJson(
        `${cfg.onchainBase}/networks/solana/tokens/${m}/top_traders?traders=${i === 0 ? 20 : 10}`);
      discoveryOk++;
      for (const t of arr(payload?.data?.attributes?.traders, 50).filter(isObj)) {
        if (!isBase58(t.address)) continue;
        const c = candidates.get(t.address) ||
          { wallet: t.address, seenIn: 0, tokenPnlUsd: 0, maxTokenTrades: null, fromSelected: false };
        c.seenIn++; c.tokenPnlUsd += num(t.realized_pnl_usd) || 0;
        if (i === 0) c.fromSelected = true;
        // Per-token trade count from discovery itself, when the provider
        // sends it: the cheapest bot signal we have before spending a PnL call.
        const buys = num(t.total_buy_count), sells = num(t.total_sell_count);
        if (buys !== null && sells !== null && buys >= 0 && sells >= 0)
          c.maxTokenTrades = Math.max(c.maxTokenTrades ?? 0, buys + sells);
        candidates.set(t.address, c);
      }
    } catch (e) {
      notes.push(`top_traders discovery ${i + 1}/${discovery.length} stopped: ${e.message}`);
      if (e instanceof RateLimited) break;
    }
  }
  if (!candidates.size)
    return { status: "unavailable", cohort: [], flow: null,
             reason: discoveryOk ? "top traders returned no wallets for these tokens (Beta endpoint)"
                                 : "top traders endpoint unavailable or rate-limited" };
  // Live Analyst test (12 Dec 2026): ranking by seenIn then PnL selected
  // only MEV/market-maker wallets — they appear in every token's top
  // traders, with millions of recorded trades, and all 12 failed the
  // bot-shaped activity gate. Spend the capped PnL calls first on
  // candidates whose discovery trade count could plausibly pass that gate
  // (<=200 trades on a token, then <=1000), unknown counts next, clearly
  // bot-shaped last. The qualification gate itself is unchanged.
  const bucket = (c) => c.maxTokenTrades === null ? 2
    : c.maxTokenTrades <= 200 ? 0 : c.maxTokenTrades <= 1000 ? 1 : 3;
  // Real-mint backtest 12 Dec: shortlist meme wallets (huge token PnL)
  // crowded the selected token's own top traders out of the 12 PnL calls,
  // so cohort flow was zero on liquid tokens. Within a bot bucket the
  // selected token's traders come first; the shortlist fills the rest.
  const ranked = [...candidates.values()]
    .sort((a, b) => bucket(a) - bucket(b) || (b.fromSelected - a.fromSelected) ||
      b.tokenPnlUsd - a.tokenPnlUsd || b.seenIn - a.seenIn).slice(0, 12);
  // Up to 12 PnL calls were most of a cold detail's latency (11.8s live).
  // Four workers overlap the network waits; the client gate still spaces
  // every start by the pace and a 429 stops all later starts.
  const summaries = new Array(ranked.length).fill(null);
  let next = 0, pnlStopped = false;
  await Promise.all(Array.from({ length: Math.min(4, ranked.length) }, async () => {
    while (!pnlStopped && next < ranked.length) {
      const i = next++, c = ranked[i];
      const cached = pnlCache.get(c.wallet);
      if (cached && Date.now() - cached.at < PNL_TTL_MS) { summaries[i] = cached.summary; continue; }
      try {
        const payload = await client.getJson(
          `${cfg.marketsBase}/onchain/wallets/${c.wallet}/pnl?networks=solana&per_page=300`);
        const attrs = payload?.data?.attributes;
        summaries[i] = Array.isArray(attrs?.token_stats) ? walletStats(attrs) : null;
        if (summaries[i]) {
          if (pnlCache.size >= 500) pnlCache.delete(pnlCache.keys().next().value);
          pnlCache.set(c.wallet, { at: Date.now(), summary: summaries[i] });
        }
      } catch (e) {
        notes.push(`wallet PnL stopped for one candidate: ${e.message}`);
        if (e instanceof RateLimited) pnlStopped = true;
      }
    }
  }));
  const cohort = [];
  for (const [i, c] of ranked.entries()) {
    const summary = summaries[i];
    if (!summary) continue;
    const { qualified, reasons, checks } = qualifyWallet(summary);
    const mine = trades.filter((t) => t.wallet === c.wallet);
    const buy = mine.filter((t) => t.kind === "buy").reduce((s, t) => s + (t.volumeUsd || 0), 0);
    const sell = mine.filter((t) => t.kind === "sell").reduce((s, t) => s + (t.volumeUsd || 0), 0);
    cohort.push({
      wallet: c.wallet, realizedPnlUsd: summary.realizedPnlUsd,
      tokenWinRate: summary.tokenWinRate, tokenWinRatePct: summary.tokenWinRatePct,
      soldTokens: summary.soldTokens, boughtUsd: summary.boughtUsd,
      returnOnBought: summary.returnOnBought,
      noBuyProfitShare: summary.noBuyProfitShare,
      profitConcentration: summary.profitConcentration,
      totalTrades: summary.tradeCount, checks, seenInTokens: c.seenIn,
      discoveryMaxTokenTrades: c.maxTokenTrades,
      qualified, reasons,
      currentFlowUsd: mine.length ? buy - sell : 0,
      currentBuys: mine.filter((t) => t.kind === "buy").length,
      currentSells: mine.filter((t) => t.kind === "sell").length,
    });
  }
  if (!cohort.length)
    return { status: "unavailable", cohort: [], flow: null,
             reason: "wallet PnL returned no usable track records" };
  const qualifiedWallets = new Set(cohort.filter((c) => c.qualified).map((c) => c.wallet));
  const cohortTrades = trades.filter((t) => qualifiedWallets.has(t.wallet));
  const buyUsd = cohortTrades.filter((t) => t.kind === "buy").reduce((s, t) => s + (t.volumeUsd || 0), 0);
  const sellUsd = cohortTrades.filter((t) => t.kind === "sell").reduce((s, t) => s + (t.volumeUsd || 0), 0);
  const times = trades.map((t) => t.at).filter(Boolean).sort();
  return {
    status: "ok",
    coverage: `Tracked profitable-wallet cohort discovered from top traders of ` +
      `${discoveryOk} token(s) (selected + scanner shortlist); ${cohort.length} wallets ` +
      `checked against all-time Solana wallet PnL, ${qualifiedWallets.size} qualified. ` +
      `Biased toward wallets that won on scanned tokens; not all Solana smart money. ` +
      `Flow covers only the fetched trade sample.`,
    cohort,
    flow: {
      netUsd: buyUsd - sellUsd, buyUsd, sellUsd,
      activeWallets: new Set(cohortTrades.map((t) => t.wallet)).size,
      buyingWallets: new Set(cohortTrades.filter((t) => t.kind === "buy").map((t) => t.wallet)).size,
      sellingWallets: new Set(cohortTrades.filter((t) => t.kind === "sell").map((t) => t.wallet)).size,
      window: times.length
        ? `${trades.length} most recent fetched trades, ${times[0]} to ${times[times.length - 1]}`
        : "no trades fetched",
    },
  };
}

// ---------------------------------------------------------------- RPC mint
async function fetchMintRpc(mint, env, fetchImpl) {
  if ((env.SOLANA_RPC || "").toLowerCase() === "off") return null;
  const url = env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST", headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo",
        params: [mint, { encoding: "jsonParsed", commitment: "confirmed" }] }),
    });
  } catch (e) { // honest timeout, and no raw transport text to the client
    throw new Error(e?.name === "TimeoutError" ? "Solana RPC timeout (5s)"
                                                 : "Solana RPC network error");
  }
  if (!res.ok) throw new HttpError(res.status, `Solana RPC HTTP ${res.status}`);
  let body;
  try { body = await res.json(); } catch { throw new Error("Solana RPC invalid JSON"); }
  // An RPC error body (HTTP 200) is a failure, not "mint does not exist".
  if (!isObj(body) || body.error || !isObj(body.result) || !("value" in body.result))
    throw new Error("Solana RPC error response");
  const value = body.result.value;
  // Authority keys are OMITTED unless a parsed mint account proves them:
  // analytics reads present-and-null as "revoked", so an absent account, an
  // unparsed (base64) account or a token account must never carry them.
  if (!isObj(value)) return { exists: false, program: null, programId: null,
                              decimals: null, supply: null };
  const parsed = isObj(value.data?.parsed) ? value.data.parsed : {};
  const info = isObj(parsed.info) ? parsed.info : {};
  const out = {
    exists: true,
    program: str(value.data?.program), programId: addr(value.owner),
    type: str(parsed.type),
    decimals: parsed.type === "mint" ? nonNeg(info.decimals) : null,
    supply: parsed.type === "mint" ? str(info.supply) : null,
    isInitialized: parsed.type === "mint" ? boolOrNull(info.isInitialized) : null,
    source: "Solana RPC getAccountInfo (jsonParsed)",
  };
  if (parsed.type === "mint")
    for (const k of ["mintAuthority", "freezeAuthority"])
      if (info[k] === null) out[k] = null;          // explicitly renounced
      else if (addr(info[k])) out[k] = addr(info[k]);
      // missing / wrong type: key stays absent = unknown
  return out;
}

// ---------------------------------------------------------------- detail
const panel = (status, reason = null) => ({ status, reason });
const ANALYST_ONLY = "requires a server-side CoinGecko Analyst key (COINGECKO_API_KEY); not available keyless";

export async function fetchTokenDetail({ mint, poolAddress = null, knownPool = null,
                                         shortlistMints = [] } = {},
                                       env = process.env, opts = {}) {
  if (!isBase58(mint)) throw new InputError("mint must be a Solana base58 address");
  if (poolAddress && !isBase58(poolAddress)) throw new InputError("pool must be a Solana base58 address");
  const cfg = config(env);
  const client = createClient(cfg, opts);
  const fetchImpl = opts.fetchImpl || fetch;
  const notes = [], sources = [];
  const panels = {};

  // --- resolve pool (0 calls when the scanner already knows it)
  let pool = knownPool && isBase58(knownPool.poolAddress)
    && (!poolAddress || knownPool.poolAddress === poolAddress)
    && (knownPool.base?.mint === mint || knownPool.quote?.mint === mint) ? knownPool : null;
  let token = null;
  if (!pool && poolAddress) {
    const payload = await client.getJson(
      `${cfg.onchainBase}/networks/solana/pools/${poolAddress}?include=base_token,quote_token,dex`);
    sources.push("GET /networks/solana/pools/{pool}?include=base_token,quote_token,dex");
    pool = normalizePools(payload, "pool by address")[0] || null;
    if (!pool || pool.poolAddress !== poolAddress)
      throw new InputError("pool not found on GeckoTerminal", 404);
    if (pool.base?.mint !== mint && pool.quote?.mint !== mint)
      throw new InputError("that pool does not contain the requested mint");
  }
  if (!pool) {
    let payload;
    try {
      payload = await client.getJson(`${cfg.onchainBase}/networks/solana/tokens/${mint}?include=top_pools`);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404)
        throw new InputError("mint not found on GeckoTerminal (no tracked Solana pool)", 404);
      throw e;
    }
    sources.push("GET /networks/solana/tokens/{mint}?include=top_pools");
    const a = isObj(payload?.data?.attributes) ? payload.data.attributes : {};
    token = { mint, symbol: str(a.symbol), name: str(a.name),
              coingeckoId: cgId(a.coingecko_coin_id), decimals: nonNeg(a.decimals),
              priceUsd: positive(a.price_usd), fdvUsd: positive(a.fdv_usd),
              marketCapUsd: positive(a.market_cap_usd),
              totalReserveUsd: positive(a.total_reserve_in_usd),
              volume24hUsd: nonNeg(a.volume_usd?.h24),
              lastTradeAt: iso(a.last_trade_timestamp) };
    const pools = normalizePools(payload, "token top_pools");
    for (const p of pools) // included pools may lack token metadata
      for (const side of ["base", "quote"])
        if (p[side]?.mint === mint) { p[side].symbol ??= token.symbol; p[side].name ??= token.name; }
    // Only pools that actually contain the mint: an unrelated top_pools row
    // must 404, never pose as this token's pool (base side preferred).
    const mine = pools.filter((p) => p.base?.mint === mint || p.quote?.mint === mint)
      .sort((x, y) => (y.reserveUsd || 0) - (x.reserveUsd || 0));
    pool = mine.find((p) => p.base?.mint === mint) || mine[0] || null;
    if (!pool) throw new InputError("mint has no tracked Solana pool on GeckoTerminal", 404);
  }
  token ??= pool.base?.mint === mint
    ? { mint, symbol: pool.base.symbol, name: pool.base.name, coingeckoId: pool.base.coingeckoId }
    : { mint, symbol: pool.quote?.symbol, name: pool.quote?.name, coingeckoId: null };
  const inverted = pool.base?.mint !== mint;
  if (inverted) notes.push("selected mint is the pool quote token; OHLCV requested for the mint, pool price fields remain base-token fields");

  async function attempt(name, fn, { unsupportedOn400 = false } = {}) {
    try { const v = await fn(); panels[name] = panel("ok"); return v; }
    catch (e) {
      if (unsupportedOn400 && e instanceof HttpError && e.status === 400) {
        panels[name] = panel("unsupported",
          "liquidity events exist only for PumpSwap and Meteora DAMM v2 pools (CoinGecko docs); this DEX returns 400");
      } else if (e instanceof RateLimited) panels[name] = panel("unavailable", e.message);
      else panels[name] = panel("error", e.message);
      return null;
    }
  }

  // --- core panels, both modes
  const ohlcv = await attempt("ohlcv", async () => {
    sources.push("GET /networks/solana/pools/{pool}/ohlcv/minute?aggregate=15&limit=96&currency=usd");
    return normalizeOhlcv(await client.getJson(
      `${cfg.onchainBase}/networks/solana/pools/${pool.poolAddress}/ohlcv/minute?aggregate=15&limit=96&currency=usd${inverted ? `&token=${mint}` : ""}`));
  }) || [];
  if (panels.ohlcv.status === "ok" && !ohlcv.length)
    panels.ohlcv = panel("unavailable", "pool returned no OHLCV candles");

  const trades = await attempt("trades", async () => {
    if (cfg.key) { // Analyst: trades across ALL pools of the token
      sources.push("GET /onchain/networks/solana/tokens/{mint}/trades?trading_period=1d&per_page=300 (Analyst, all pools)");
      return normalizeTrades(await client.getJson(
        `${cfg.onchainBase}/networks/solana/tokens/${mint}/trades?trading_period=1d&per_page=300`), mint);
    }
    sources.push("GET /networks/solana/pools/{pool}/trades (keyless: last trades of this pool only)");
    return normalizeTrades(await client.getJson(
      `${cfg.onchainBase}/networks/solana/pools/${pool.poolAddress}/trades`), mint);
  }) || [];
  if (panels.trades.status === "ok" && !trades.length)
    panels.trades = panel("unavailable", "no trades returned for the fetched window");

  // --- Analyst panels (honest locked state keyless; zero calls spent)
  // liquidityEvents stays null when not fetched/unsupported: analytics reads
  // [] as an OBSERVED "no events", so [] here scored unsupported DEXes as a
  // clean, measured 0 (accuracy audit 12 Dec 2026).
  let tokenInfo = null, holdersChart = [], topHolders = [], liquidityEvents = null, smartMoney;
  if (!cfg.key) {
    for (const n of ["tokenInfo", "holdersChart", "topHolders", "liquidityEvents", "smartMoney"])
      panels[n] = panel("unavailable", ANALYST_ONLY);
    smartMoney = { status: "unavailable", reason: ANALYST_ONLY, cohort: [], flow: null };
  } else {
    tokenInfo = await attempt("tokenInfo", async () => {
      sources.push("GET /onchain/networks/solana/tokens/{mint}/info");
      return normalizeTokenInfo(await client.getJson(
        `${cfg.onchainBase}/networks/solana/tokens/${mint}/info`));
    });
    if (panels.tokenInfo.status === "ok" && !tokenInfo)
      panels.tokenInfo = panel("unavailable", "token info returned no attributes");
    holdersChart = await attempt("holdersChart", async () => {
      sources.push("GET /onchain/networks/solana/tokens/{mint}/holders_chart?days=30 (Beta)");
      return normalizeHoldersChart(await client.getJson(
        `${cfg.onchainBase}/networks/solana/tokens/${mint}/holders_chart?days=30`));
    }) || [];
    topHolders = await attempt("topHolders", async () => {
      sources.push("GET /onchain/networks/solana/tokens/{mint}/top_holders?holders=40 (Beta, Solana max 40)");
      return normalizeTopHolders(await client.getJson(
        `${cfg.onchainBase}/networks/solana/tokens/${mint}/top_holders?holders=40`));
    }) || [];
    liquidityEvents = await attempt("liquidityEvents", async () => {
      sources.push("GET /onchain/networks/solana/pools/{pool}/liquidity_events?per_page=50 (Analyst; PumpSwap/Meteora DAMM v2 only)");
      return normalizeLiquidityEvents(await client.getJson(
        `${cfg.onchainBase}/networks/solana/pools/${pool.poolAddress}/liquidity_events?per_page=50`));
    }, { unsupportedOn400: true });
    // A successful call with zero rows (brand-new token, live 12 Dec) is
    // not an "ok" panel; the analysis already treats it as missing.
    if (panels.holdersChart.status === "ok" && !holdersChart.length)
      panels.holdersChart = panel("unavailable", "holders chart returned no points yet");
    if (panels.topHolders.status === "ok" && !topHolders.length)
      panels.topHolders = panel("unavailable", "top holders returned no rows yet");
    try {
      smartMoney = await fetchSmartMoney(client, { mint, trades, shortlistMints, notes });
    } catch { // a cohort bug/fault must not fail the whole detail
      smartMoney = { status: "unavailable", cohort: [], flow: null,
                     reason: "wallet cohort could not be built from the provider response" };
    }
    sources.push("GET /onchain/networks/solana/tokens/{mint}/top_traders + GET /onchain/wallets/{wallet}/pnl?networks=solana (Analyst, Beta top traders)");
    panels.smartMoney = smartMoney.status === "ok" ? panel("ok")
      : panel("unavailable", smartMoney.reason);
  }

  // --- Solana RPC mint check (separate provider; a CoinGecko 429 does not
  //     block it, and its own failure never fails the detail)
  let mintRpc = null;
  if ((env.SOLANA_RPC || "").toLowerCase() === "off")
    panels.mintRpc = panel("unavailable", "Solana RPC check disabled by SOLANA_RPC=off");
  else {
    mintRpc = await attempt("mintRpc", async () => {
      sources.push("Solana RPC getAccountInfo (public mainnet, jsonParsed)");
      return fetchMintRpc(mint, env, fetchImpl);
    });
    if (panels.mintRpc.status === "ok" && mintRpc?.exists === false)
      panels.mintRpc = panel("unavailable", "mint account not found on Solana mainnet RPC");
  }

  return {
    meta: { mode: cfg.mode, fetchedAt: new Date().toISOString(),
            sources, notes, apiCalls: client.calls, panels },
    pool, token, ohlcv, trades, tokenInfo, holdersChart, topHolders,
    liquidityEvents, mintRpc, smartMoney,
  };
}
