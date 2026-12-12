// analytics.mjs — pure, dependency-free, browser-safe analytics.
//
// Methodology, in one paragraph: every score is a visible sum of components.
// A component whose data is missing or whose sample is too small scores 0 and
// says so (status "missing" / "insufficient"); scores are NEVER renormalized
// over the data that happens to be present. Alpha (0-100) = early accumulation
// 30 + tracked profitable-wallet cohort 25 + volume/momentum 25 + liquidity
// quality 10 + price-extension discipline 10. Risk (0-100, higher = worse) and
// Data Confidence (completeness / freshness / sample size) are separate numbers;
// confidence is not a probability of anything happening. Hard risk gates are
// reported next to the risk score and are never averaged away. Nothing here
// predicts price, recommends an action, or claims wash trading / insider
// activity: suspicious patterns are labelled indicators, accumulation is an
// observed sequence only.
//
// Assumed input shapes (see BUILD-CONTRACT.md; defensive aliases in brackets):
//   pool        normalized pool object (volumeUsd/priceChangePct/transactions
//               keyed m5|m15|m30|h1|h6|h24, reserveUsd, poolCreatedAt, ...)
//   ohlcv       [{t,o,h,l,c,v}]            [tuples, timestamp/open/.../volume]
//   trades      [{at,kind,volumeUsd,wallet,txHash,priceUsd}]  [type/side, ...]
//   tokenInfo   {holderCount, top10Pct, developerPct, mintAuthority,
//               freezeAuthority, websites/socials, ...}
//               [raw CoinGecko attributes: holders.count,
//                holders.distribution_percentage.top_10, mint_authority, ...]
//               Percentages are 0-100 unless the field name says share/ratio.
//               An authority field present-and-null means revoked; an absent
//               field means unknown. A non-empty address string means active.
//   holdersChart [{t,holders}]             [tuples, {points|data|chart:[...]}]
//   topHolders  [{address|wallet,pct|percentage,...}]  [{holders|data:[...]}]
//   liquidityEvents [{kind|type,amountUsd|volumeUsd,at}] [{events:[...]},
//               or {status:"unsupported"|"unavailable"}]
//   mintRpc     {mintAuthority,freezeAuthority,supply,decimals,program}
//   smartMoney  contract shape: {status,reason?,coverage?,cohort:[...],flow}
//   wallet PnL  {realizedPnlUsd?, token_stats|tokenStats|tokens:[{...}]}
//               [raw CoinGecko {data:{attributes:{...}}} or a bare array]
// Any panel may instead be null/undefined or {status:"unavailable"|"error"|
// "unsupported", reason}; that is treated as missing data, never invented.

export const ALPHA_WEIGHTS = Object.freeze({
  earlyAccumulation: 30,
  smartMoney: 25,
  volumeMomentum: 25,
  liquidityQuality: 10,
  priceExtensionDiscipline: 10,
});

export const THRESHOLDS = Object.freeze({
  minBaselineCandles: 6, // prior candles required before an anomaly ratio
  minTransactionsH1: 10, // buys+sells before buy pressure is scored
  minTradesFlow: 5, // trades before net flow is scored
  minTradesSuspicious: 10, // trades before suspicious indicators are judged
  thinReserveUsd: 10_000, // hard gate below this reserve
  concentrationGateTop10Pct: 80,
  developerGatePct: 30,
  liquidityRemovalGateShareOfReserve: 0.25,
  wallet: Object.freeze({
    minSoldTokens: 5,
    // Live test 12 Dec 2026: "> $0" qualified wallets with $12 all-time
    // realised PnL. A track record worth tracking needs material profit.
    minRealizedPnlUsd: 1_000,
    minTokenWinRate: 0.3,
    maxNoBuyProfitShare: 0.5,
    maxNoBuySoldShare: 0.5,
    maxProfitConcentration: 0.9,
    maxTradeCount: 10_000,
    maxTradesPerToken: 200,
  }),
});

const SRC_POOL = "CoinGecko pool (scanner windows)";
const SRC_OHLCV = "CoinGecko pool OHLCV";
const SRC_TRADES = "CoinGecko pool trades (fetched window)";
const SRC_HOLDERS = "CoinGecko holders chart";
const SRC_TOKEN = "CoinGecko token info";
const SRC_TOP = "CoinGecko top holders";
const SRC_EVENTS = "CoinGecko liquidity events";
const SRC_RPC = "Solana RPC mint account";
const SRC_COHORT = "CoinGecko wallet PnL cohort + pool trades";
const SRC_DERIVED = "Derived here from the components above";

// ---------------------------------------------------------------- primitives

/** Strict number: finite numbers and clean numeric strings only. */
export function num(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const s = v.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null; // bool, array, object, bigint, null, undefined, ...
}

/** Median of the valid numbers in xs; null when there are none. */
export function median(xs) {
  if (!Array.isArray(xs)) return null;
  const a = xs.map(num).filter((x) => x !== null).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : a[m - 1] / 2 + a[m] / 2; // no overflow at 1e308
}

const clamp = (x, lo = 0, hi = 1) => (Number.isNaN(x) ? lo : Math.min(hi, Math.max(lo, x)));
// Rounding must never manufacture Infinity (1e308 * 100) or keep a NaN alive.
const roundTo = (x, f) => (x === null || x === undefined || !Number.isFinite(x) ? null
  : Math.abs(x) >= 1e12 ? x : Math.round(x * f) / f);
const r2 = (x) => roundTo(x, 100);
// Ratios that are compared with a gate keep 6 places: rounding 0.904 to 0.90
// or 79.996% to 80% before the comparison would move the gate itself.
const r6 = (x) => roundTo(x, 1e6);
// Impossible magnitudes are invalid data, not huge evidence. $1e15 is far
// above any pool that exists; bounding USD/counts also keeps sums finite.
const usd = (v) => { const n = num(v); return n !== null && n >= 0 && n <= 1e15 ? n : null; };
const signedUsd = (v) => { const n = num(v); return n !== null && Math.abs(n) <= 1e15 ? n : null; };
const countNum = (v) => { const n = num(v); return n !== null && n >= 0 && n <= 1e12 ? Math.floor(n) : null; };
/** A supply percentage: negative is unknown, above 100 is capped, not trusted. */
const sharePct = (n) => (n === null || n === undefined || n < 0 ? null : Math.min(100, n));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);

/** First present key, distinguishing present-and-null from absent. */
function pick(o, keys) {
  for (const k of keys) if (has(o, k)) return { found: true, key: k, value: o[k] };
  return { found: false, key: null, value: undefined };
}
const pickWith = (fn) => (o, keys) => {
  for (const k of keys) if (has(o, k) && fn(o[k]) !== null) return fn(o[k]);
  return null;
};
const pickNum = pickWith(num);
const pickUsd = pickWith(usd);
const pickSignedUsd = pickWith(signedUsd);
const pickCount = pickWith(countNum);

/**
 * Timed series hygiene: untimed rows cannot be placed next to timed ones, so
 * they are dropped when any row has a time; exact duplicates collapse; a
 * timestamp reported with conflicting values is dropped rather than letting
 * input order pick a winner. An entirely untimed series keeps its order.
 */
function tidySeries(rows) {
  if (!rows.some((r) => r.t !== null)) return rows;
  const byTime = new Map();
  for (const r of rows) {
    if (r.t === null) continue;
    const seen = byTime.get(r.t);
    if (seen === undefined) byTime.set(r.t, r);
    else if (seen !== null && JSON.stringify(seen) !== JSON.stringify(r)) byTime.set(r.t, null);
  }
  return [...byTime.values()].filter(Boolean).sort((a, b) => a.t - b.t);
}

/** Unwrap {data:{attributes}} / {attributes} envelopes; null for dead panels. */
function panel(v) {
  if (v === null || v === undefined) return null;
  if (isObj(v) && ["unavailable", "unsupported", "error"].includes(v.status)) return null;
  if (isObj(v) && isObj(v.data) && isObj(v.data.attributes)) return v.data.attributes;
  if (isObj(v) && isObj(v.attributes)) return v.attributes;
  return v;
}

/** ms epoch from ms / seconds / numeric string / ISO string; null otherwise. */
function parseTime(v) {
  const n = num(v);
  if (n !== null) {
    if (n <= 0) return null;
    return n < 1e11 ? n * 1000 : n; // seconds vs milliseconds
  }
  if (typeof v === "string" && v.trim()) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

const fmtUsd = (v) =>
  v === null ? "unknown" : `${v < 0 ? "-" : ""}$${Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: Math.abs(v) < 100 ? 2 : 0 })}`;
const fmtPct = (v, d = 1) => (v === null ? "unknown" : `${v.toFixed(d)}%`);
const fmtX = (v) => (v === null ? "unknown" : `${v.toFixed(2)}x`);

function comp(key, label, max, points, value, status, explanation, source) {
  return {
    key, label,
    points: status === "ok" ? r2(clamp(points ?? 0, 0, max)) : 0,
    max, value: value === undefined ? null : value, status, explanation, source,
  };
}
const missingComp = (key, label, max, explanation, source, status = "missing") =>
  comp(key, label, max, 0, null, status, explanation, source);
const sumPoints = (cs) => r2(clamp(cs.reduce((s, c) => s + c.points, 0), 0, 100));
const flag = (key, severity, label, evidence, threshold, source) =>
  ({ key, severity, label, evidence, threshold, source });

/** 0 at/below `lo`, 1 at/above `hi`, linear between. */
const ramp = (x, lo, hi) => clamp((x - lo) / (hi - lo));
/** Log ramp for dollar magnitudes. */
const logRamp = (x, lo, hi) =>
  x === null || x <= 0 ? 0 : clamp((Math.log10(x) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)));

// ------------------------------------------------------------ pool accessors

// Volume windows are non-negative USD; a price cannot fall more than 100%.
const win = (pool, group, w) => {
  const v = pool?.[group]?.[w];
  if (group === "volumeUsd") return usd(v);
  const n = num(v);
  return n !== null && n >= -100 ? n : null;
};
const reserveOf = (pool) => usd(pool?.reserveUsd);
const txWin = (pool, w) => (isObj(pool?.transactions?.[w]) ? pool.transactions[w] : null);

function poolAgeHours(pool, nowMs) {
  const t = parseTime(pool?.poolCreatedAt);
  if (t === null || num(nowMs) === null) return null;
  if (t - nowMs > 5 * 60_000) return null; // created in the future: bad clock/data
  return Math.max(0, (nowMs - t) / 3_600_000);
}

const priceWindows = (pool) =>
  ["h1", "h6", "h24"].map((w) => win(pool, "priceChangePct", w)).filter((x) => x !== null);
/** Largest observed run-up across h1/h6/h24 (null if none reported). */
function extensionPctOf(pool) {
  const xs = priceWindows(pool);
  return xs.length ? Math.max(...xs) : null;
}
/** Deepest observed fall across the same windows. */
function worstPctOf(pool) {
  const xs = priceWindows(pool);
  return xs.length ? Math.min(...xs) : null;
}

/**
 * Price-extension discipline, 0-1. Full marks while the largest h1/h6/h24
 * run-up is between -30% and +25%; decays to 0 at +200% (already extended)
 * and at -80% (collapsing, not early).
 */
function extensionFraction(ext, worst = ext) {
  if (ext === null) return null;
  // Both ends count: a +20% h24 must not mask a -90% last hour, and a calm
  // last hour must not mask a +400% day.
  const up = ext > 25 ? clamp(1 - (ext - 25) / 175) : 1;
  const down = worst !== null && worst < -30 ? clamp(1 - (-30 - worst) / 50) : 1;
  return Math.min(up, down);
}

/**
 * Scanner-only volume acceleration proxy: last hour vs the average hour of
 * the preceding window, with the last hour EXCLUDED from the baseline
 * (h24-h1 over 23h, else h6-h1 over 5h). Null for very young pools or when
 * the preceding window has no volume — that is insufficient history, not a
 * giant multiple.
 */
function volumeProxy(pool, nowMs) {
  const h1 = win(pool, "volumeUsd", "h1");
  if (h1 === null) return { ratio: null, status: "missing", basis: null };
  const age = poolAgeHours(pool, nowMs);
  if (age !== null && age < 1.5) return { ratio: null, status: "insufficient", basis: null };
  for (const [w, windowHours] of [["h24", 24], ["h6", 6]]) {
    const total = win(pool, "volumeUsd", w);
    // A 2-hour-old pool has 1 prior hour inside its "h24", not 23: dividing
    // by the full window would turn flat volume into a 23x acceleration.
    const priorHours = age === null ? windowHours - 1 : Math.min(windowHours - 1, age - 1);
    if (total !== null && total > h1 && priorHours >= 0.5) {
      const base = (total - h1) / priorHours;
      if (base > 0) return { ratio: h1 / base, status: "ok", basis: `${w} excluding the last hour` };
    }
  }
  return { ratio: null, status: "insufficient", basis: null };
}

function buyPressure(pool) {
  const t = txWin(pool, "h1");
  if (!t) return null;
  const buys = countNum(t.buys), sells = countNum(t.sells);
  if (buys === null || sells === null || buys + sells <= 0) return null;
  const buyers = countNum(t.buyers), sellers = countNum(t.sellers);
  return {
    buys, sells, buyers, sellers,
    total: buys + sells,
    buyShare: buys / (buys + sells),
    buyerShare: buyers !== null && sellers !== null && buyers + sellers > 0 ? buyers / (buyers + sellers) : null,
  };
}

/** Buy-pressure component (max given): 70% transaction share, 30% wallet breadth. */
const BASE_FIELDS_NOTE = "The selected mint is this pool's quote token, and pool price, price-change and buy/sell transaction windows are base-token fields; they are not scored as if they described the quote token. Pool reserve, USD volume and age are symmetric and still count.";
const baseFieldsMissing = (pool) => pool?.baseTokenFieldsUnavailable === true;

function buyPressureComp(pool, max, key = "buy_pressure") {
  const label = "Buy pressure and buyer breadth (1h)";
  if (baseFieldsMissing(pool))
    return { c: missingComp(key, label, max, BASE_FIELDS_NOTE, SRC_POOL), bp: null };
  const bp = buyPressure(pool);
  if (!bp) return { c: missingComp(key, label, max, "No 1h buy/sell transaction counts were reported.", SRC_POOL), bp: null };
  if (bp.total < THRESHOLDS.minTransactionsH1)
    return { c: missingComp(key, label, max, `Only ${bp.total} transactions in the last hour (need ${THRESHOLDS.minTransactionsH1}); too small a sample to score.`, SRC_POOL, "insufficient"), bp };
  const txPart = 0.7 * max * ramp(bp.buyShare, 0.35, 0.75);
  const breadthPart = bp.buyerShare === null ? 0 : 0.3 * max * ramp(bp.buyerShare, 0.35, 0.75);
  return {
    bp,
    c: comp(key, label, max, txPart + breadthPart, r2(bp.buyShare * 100), "ok",
      `${bp.buys} buys vs ${bp.sells} sells in 1h (${fmtPct(bp.buyShare * 100, 0)} buys)` +
      (bp.buyerShare === null ? "; unique buyers/sellers not reported, so the breadth part scores 0."
        : `; ${bp.buyers} buyers vs ${bp.sellers} sellers. Full marks at 75% buys and 75% buyers.`),
      SRC_POOL),
  };
}

function multiWindowComp(pool, max) {
  const label = "Multi-window price momentum";
  const parts = [["h1", 0.4, 20], ["h6", 0.35, 40], ["h24", 0.25, 80]];
  const seen = parts.map(([w]) => win(pool, "priceChangePct", w));
  if (seen.every((x) => x === null))
    return missingComp("multi_window_momentum", label, max,
      baseFieldsMissing(pool) ? BASE_FIELDS_NOTE : "No h1/h6/h24 price change was reported.", SRC_POOL);
  let points = 0;
  const notes = [];
  parts.forEach(([w, share, full], i) => {
    if (seen[i] === null) { notes.push(`${w} missing (0)`); return; }
    points += share * max * ramp(seen[i], 0, full);
    notes.push(`${w} ${seen[i] >= 0 ? "+" : ""}${fmtPct(seen[i])}`);
  });
  return comp("multi_window_momentum", label, max, points, seen[0], "ok",
    `${notes.join(", ")}. Each window saturates (+20% h1, +40% h6, +80% h24); extreme extension is penalised separately, not rewarded twice.`, SRC_POOL);
}

function turnoverComp(pool, max) {
  const label = "Volume against reserve (1h turnover)";
  const h1 = win(pool, "volumeUsd", "h1"), reserve = reserveOf(pool);
  if (h1 === null || reserve === null || reserve <= 0)
    return missingComp("volume_reserve", label, max, "1h volume or pool reserve is missing.", SRC_POOL);
  const ratio = h1 / reserve;
  return comp("volume_reserve", label, max, max * ramp(ratio, 0, 0.25), r2(ratio * 100), "ok",
    `1h volume ${fmtUsd(h1)} is ${fmtPct(ratio * 100)} of the ${fmtUsd(reserve)} reserve; full marks at 25%. Very high turnover on a thin pool also appears under Risk.`, SRC_POOL);
}

function extensionComp(pool, max, key, label) {
  const ext = extensionPctOf(pool);
  if (ext === null) return missingComp(key, label, max,
    baseFieldsMissing(pool) ? BASE_FIELDS_NOTE : "No h1/h6/h24 price change was reported.", SRC_POOL);
  const worst = worstPctOf(pool);
  return comp(key, label, max, max * extensionFraction(ext, worst), r2(ext), "ok",
    `Largest h1/h6/h24 run-up is ${ext >= 0 ? "+" : ""}${fmtPct(ext)}${worst !== null && worst < -30 ? `, deepest fall ${fmtPct(worst)}` : ""}. Full marks between -30% and +25%, zero at +200% or -80% in any window.`, SRC_POOL);
}

function liquidityQualityComp(pool, max) {
  const reserve = reserveOf(pool);
  if (reserve === null)
    return missingComp("liquidity_quality", "Liquidity quality", max, "Pool reserve was not reported.", SRC_POOL);
  return comp("liquidity_quality", "Liquidity quality", max, max * logRamp(reserve, 5_000, 250_000), reserve, "ok",
    `Reserve ${fmtUsd(reserve)}; log scale from $5k (0) to $250k (full). Reserve is pool value, not a guaranteed exit amount.`, SRC_POOL);
}

/**
 * Which side of the pool was asked for? Pool price/FDV/price-change and the
 * buy/sell transaction windows describe the BASE token. Reserve, USD volume
 * and pool age describe the pool itself, and OHLCV/trades/token panels are
 * fetched for the selected mint, so those stay usable for a quote token.
 * A quote token's USD price change cannot be derived from the base token's
 * (both legs move), and the transaction windows are not documented well
 * enough to swap safely, so the base-only fields are blanked and score 0 as
 * missing instead of being scored under the wrong token's name.
 * The mint may arrive as input.mint / requestedMint / token.mint / inverted,
 * or be read from token info (the Analyst shape carries its mint). Callers
 * that know the mint should pass it: with no mint at all this cannot tell.
 */
function orientPool(pool, input = {}) {
  const p = isObj(pool) ? pool : {};
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const info = isObj(panel(input.tokenInfo)) ? panel(input.tokenInfo) : null;
  const selectedMint = str(input.mint) ?? str(input.requestedMint) ?? str(input.token?.mint)
    ?? str(p.selectedMint) ?? str(p.requestedMint) ?? str(info?.mint) ?? str(info?.address);
  const baseMint = str(p.base?.mint), quoteMint = str(p.quote?.mint);
  const inverted = input.inverted === true || p.inverted === true
    || (selectedMint !== null && baseMint !== null && selectedMint !== baseMint);
  const orientation = { inverted, selectedMint, baseMint, quoteMint,
    selectedInPool: selectedMint === null ? null : selectedMint === baseMint || selectedMint === quoteMint,
    note: inverted ? BASE_FIELDS_NOTE : null };
  if (!inverted) return { pool: p, orientation };
  return { orientation, pool: { ...p, priceUsd: null, fdvUsd: null, marketCapUsd: null,
    priceChangePct: {}, transactions: {}, baseTokenFieldsUnavailable: true } };
}

// ------------------------------------------------------------------- OHLCV

function normCandle(c) {
  if (Array.isArray(c)) {
    const [t, o, h, l, cl, v] = c;
    return { t: parseTime(t), o: num(o), h: num(h), l: num(l), c: num(cl), v: usd(v) };
  }
  if (!isObj(c)) return null;
  return {
    t: parseTime(pick(c, ["t", "timestamp", "time", "at", "date"]).value),
    o: pickNum(c, ["o", "open"]), h: pickNum(c, ["h", "high"]),
    l: pickNum(c, ["l", "low"]), c: pickNum(c, ["c", "close"]),
    v: pickUsd(c, ["v", "volume", "volumeUsd", "volume_usd"]),
  };
}

/**
 * Volume anomaly against a median baseline. The current window (default the
 * last candle; opts.currentWindow candles) is EXCLUDED from the baseline, so
 * a spike never inflates its own comparator. Fewer than minBaselineCandles
 * prior candles, or a zero median baseline, is "insufficient" — no ratio.
 */
export function ohlcvAnomaly(candles, opts = {}) {
  const base = { status: "missing", ratio: null, currentVolumeUsd: null, baselineMedianVolumeUsd: null,
    baselineCandles: 0, currentCandles: 0, priceChangePct: null, robustZ: null, reason: null };
  const raw = panel(candles);
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.candles) ? raw.candles : null;
  if (!list) return { ...base, reason: "OHLCV not available." };
  const cs = tidySeries(list.map(normCandle).filter((c) => c && c.v !== null));
  if (!cs.length) return { ...base, reason: "OHLCV contained no usable candles." };
  const currentWindow = Math.max(1, Math.floor(num(opts?.currentWindow) ?? 1));
  const minBaseline = Math.max(1, Math.floor(num(opts?.minBaselineCandles) ?? THRESHOLDS.minBaselineCandles));
  const current = cs.slice(-currentWindow);
  const prior = cs.slice(0, cs.length - current.length);
  const currentPerCandle = current.reduce((s, c) => s + c.v, 0) / current.length;
  const out = { ...base, currentVolumeUsd: r2(currentPerCandle), baselineCandles: prior.length, currentCandles: current.length };
  if (prior.length < minBaseline)
    return { ...out, status: "insufficient", reason: `Only ${prior.length} candles before the current window (need ${minBaseline}); insufficient history, not an anomaly.` };
  const med = median(prior.map((c) => c.v));
  out.baselineMedianVolumeUsd = r2(med);
  if (med === null || med <= 0)
    return { ...out, status: "insufficient", reason: "Median baseline volume is zero, so a multiple would be meaningless." };
  const mad = median(prior.map((c) => Math.abs(c.v - med)));
  const open = current[0].o ?? prior[prior.length - 1].c;
  const close = current[current.length - 1].c;
  return {
    ...out, status: "ok", ratio: r6(currentPerCandle / med),
    robustZ: mad ? r6((0.6745 * (currentPerCandle - med)) / mad) : null,
    priceChangePct: open !== null && open > 0 && close !== null && close >= 0
      ? r2(((close - open) / open) * 100) : null,
    reason: null,
  };
}

// ------------------------------------------------------------------ trades

function normTrade(t) {
  if (!isObj(t)) return null;
  const rawKind = String(pick(t, ["kind", "type", "side", "action"]).value ?? "").toLowerCase();
  const isBuy = /buy|bought/.test(rawKind), isSell = /sell|sold/.test(rawKind);
  const kind = isBuy === isSell ? null : isBuy ? "buy" : "sell"; // "buy/sell" is not a direction
  const volumeUsd = pickUsd(t, ["volumeUsd", "amountUsd", "valueUsd", "usd", "volume_usd"]);
  if (!kind || volumeUsd === null) return null;
  const tx = pick(t, ["txHash", "tx_hash", "hash", "signature", "id"]).value;
  const w = pick(t, ["wallet", "walletAddress", "address", "trader", "tx_from_address"]).value;
  return {
    at: parseTime(pick(t, ["at", "timestamp", "time", "block_timestamp"]).value),
    kind, volumeUsd,
    wallet: typeof w === "string" && w.trim() ? w.trim() : null,
    txHash: typeof tx === "string" && tx.trim() ? tx.trim() : null,
  };
}

function walletSet(wallets) {
  if (wallets === null || wallets === undefined) return null;
  const items = wallets instanceof Set ? [...wallets] : Array.isArray(wallets) ? wallets : null;
  if (!items) return new Set(); // a malformed restriction restricts; it never widens
  const s = new Set();
  for (const w of items) {
    const a = typeof w === "string" ? w : pick(w, ["wallet", "address", "walletAddress"]).value;
    if (typeof a === "string" && a.trim()) s.add(a.trim());
  }
  return s;
}

/**
 * Observed buy/sell flow over exactly the trades given (optionally only the
 * given wallets). No extrapolation beyond the fetched window.
 */
export function tradeFlow(trades, wallets) {
  const raw = panel(trades);
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.trades) ? raw.trades : null;
  const empty = { status: "missing", trades: 0, invalidTrades: 0, buys: 0, sells: 0, buyUsd: 0, sellUsd: 0,
    netUsd: 0, totalUsd: 0, netFlowRatio: null, buyShareUsd: null, activeWallets: 0, buyingWallets: 0,
    sellingWallets: 0, roundTripWallets: 0, largestWalletShare: null, largestTradeShare: null,
    roundTripVolumeShare: null, repeatedSizeShare: null, window: { from: null, to: null, trades: 0 } };
  if (!list) return empty;
  const only = walletSet(wallets);
  let invalid = 0;
  const ts = [];
  const seenRows = new Set();
  for (const t of list) {
    const n = normTrade(t);
    if (!n) { invalid++; continue; }
    if (only && (!n.wallet || !only.has(n.wallet))) continue;
    // Paginated fetches can repeat a row. Only identified rows are deduped,
    // and only when every field matches: one transaction can legitimately
    // contain several swaps, and unidentified equal trades may be real.
    if (n.txHash) {
      const id = JSON.stringify(n);
      if (seenRows.has(id)) continue;
      seenRows.add(id);
    }
    ts.push(n);
  }
  if (!ts.length) return { ...empty, status: "insufficient", invalidTrades: invalid };
  const byWallet = new Map();
  let buyUsd = 0, sellUsd = 0, buys = 0, sells = 0, largest = 0;
  const sizeBuckets = new Map();
  for (const t of ts) {
    if (t.kind === "buy") { buyUsd += t.volumeUsd; buys++; } else { sellUsd += t.volumeUsd; sells++; }
    largest = Math.max(largest, t.volumeUsd);
    const bucket = Math.round(t.volumeUsd); // repeated identical dollar sizes
    sizeBuckets.set(bucket, (sizeBuckets.get(bucket) ?? 0) + 1);
    if (t.wallet) {
      const w = byWallet.get(t.wallet) ?? { buy: 0, sell: 0 };
      w[t.kind] += t.volumeUsd;
      byWallet.set(t.wallet, w);
    }
  }
  const total = buyUsd + sellUsd;
  const ws = [...byWallet.values()];
  const roundTrip = ws.filter((w) => w.buy > 0 && w.sell > 0);
  const times = ts.map((t) => t.at).filter((x) => x !== null);
  const biggestBucket = Math.max(0, ...sizeBuckets.values());
  return {
    // Rows that move no dollars cannot support a flow or a clean bill.
    status: total > 0 ? "ok" : "insufficient",
    trades: ts.length, invalidTrades: invalid, buys, sells,
    buyUsd: r2(buyUsd), sellUsd: r2(sellUsd), netUsd: r2(buyUsd - sellUsd), totalUsd: r2(total),
    netFlowRatio: total > 0 ? r6((buyUsd - sellUsd) / total) : null,
    buyShareUsd: total > 0 ? r6(buyUsd / total) : null,
    activeWallets: byWallet.size,
    buyingWallets: ws.filter((w) => w.buy > 0).length,
    sellingWallets: ws.filter((w) => w.sell > 0).length,
    roundTripWallets: roundTrip.length,
    largestWalletShare: total > 0 && ws.length ? r6(Math.max(...ws.map((w) => w.buy + w.sell)) / total) : null,
    largestTradeShare: total > 0 ? r6(largest / total) : null,
    roundTripVolumeShare: total > 0 ? r6(roundTrip.reduce((s, w) => s + w.buy + w.sell, 0) / total) : null,
    repeatedSizeShare: r6(biggestBucket / ts.length),
    window: { from: times.length ? Math.min(...times) : null, to: times.length ? Math.max(...times) : null, trades: ts.length },
  };
}

/** Suspicious-activity INDICATORS only — patterns, never proof of wash trading. */
function suspiciousIndicators(flow, pool) {
  const out = [];
  if (!flow || flow.status !== "ok" || flow.trades < THRESHOLDS.minTradesSuspicious) return out;
  if (flow.largestWalletShare !== null && flow.largestWalletShare >= 0.4)
    out.push(flag("wallet_dominance", "high", "One wallet dominates fetched volume",
      `Largest wallet is ${fmtPct(flow.largestWalletShare * 100, 0)} of ${fmtUsd(flow.totalUsd)} across ${flow.trades} fetched trades.`,
      ">= 40% of fetched trade volume", SRC_TRADES));
  if (flow.roundTripVolumeShare !== null && flow.roundTripVolumeShare >= 0.3)
    out.push(flag("round_trip_wallets", "medium", "Much volume is wallets trading both ways",
      `${flow.roundTripWallets} wallet(s) both bought and sold, ${fmtPct(flow.roundTripVolumeShare * 100, 0)} of fetched volume. Market making can look like this too.`,
      ">= 30% of fetched volume from two-way wallets", SRC_TRADES));
  if (flow.buys >= 20 && flow.buyingWallets > 0 && flow.buyingWallets / flow.buys < 0.3)
    out.push(flag("few_unique_buyers", "medium", "Many buys, few unique buyers",
      `${flow.buys} buys from ${flow.buyingWallets} wallet(s) in the fetched window.`,
      "unique buyers < 30% of buys (min 20 buys)", SRC_TRADES));
  if (flow.repeatedSizeShare !== null && flow.repeatedSizeShare >= 0.3 && flow.trades >= 20)
    out.push(flag("repeated_trade_size", "low", "Repeated identical trade sizes",
      `${fmtPct(flow.repeatedSizeShare * 100, 0)} of fetched trades share the same rounded dollar size.`,
      ">= 30% of fetched trades at one size (min 20 trades)", SRC_TRADES));
  const reserve = reserveOf(pool), h1 = win(pool, "volumeUsd", "h1");
  if (reserve !== null && reserve > 0 && h1 !== null && h1 / reserve >= 1)
    out.push(flag("turnover_exceeds_reserve", "medium", "1h volume exceeds the whole reserve",
      `1h volume ${fmtUsd(h1)} vs reserve ${fmtUsd(reserve)}.`,
      "1h volume >= 100% of reserve", SRC_POOL));
  return out;
}

// ------------------------------------------------------------ wallet cohort

function tokenRows(pnl) {
  const p = panel(pnl);
  if (Array.isArray(p)) return { root: {}, rows: p };
  if (!isObj(p)) return { root: {}, rows: [] };
  for (const k of ["token_stats", "tokenStats", "tokens", "token_pnl", "positions"])
    if (Array.isArray(p[k])) return { root: p, rows: p[k] };
  return { root: p, rows: [] };
}

/**
 * Wallet track record from CoinGecko PnL. Token win rate = tokens sold with
 * realized PnL > 0, divided by tokens sold (0-1; tokenWinRatePct alongside).
 * It is a per-token rate, not a per-trade rate. Tokens sold with no recorded
 * buy are tracked separately: transfer-ins/airdrops can look like free profit
 * under average-cost PnL.
 */
export function walletStats(pnl) {
  const { root, rows } = tokenRows(pnl);
  const tokens = rows.filter(isObj).map((t) => {
    const a = isObj(t.attributes) ? t.attributes : t;
    return {
      realized: pickSignedUsd(a, ["realizedPnlUsd", "realized_pnl_usd", "realized_pnl", "realizedPnl"]),
      buyCount: pickCount(a, ["total_buy_count", "buy_count", "buyCount", "buys"]),
      sellCount: pickCount(a, ["total_sell_count", "sell_count", "sellCount", "sells"]),
      boughtUsd: pickUsd(a, ["total_bought_usd", "boughtUsd", "total_buy_usd", "buy_usd", "bought_usd"]),
      soldUsd: pickUsd(a, ["total_sold_usd", "soldUsd", "total_sell_usd", "sell_usd", "sold_usd"]),
    };
  });
  const sold = tokens.filter((t) => (t.sellCount ?? 0) > 0);
  const wins = sold.filter((t) => t.realized !== null && t.realized > 0);
  const noBuy = (t) => t.buyCount === 0 || t.boughtUsd === 0;
  const noBuyKnown = sold.filter((t) => t.buyCount !== null || t.boughtUsd !== null);
  const soldWithoutBuys = sold.filter(noBuy);
  const positiveProfit = wins.reduce((s, t) => s + t.realized, 0);
  const noBuyProfit = wins.filter(noBuy).reduce((s, t) => s + t.realized, 0);
  // A sum over partly-missing rows understates activity and inflates returns,
  // so a row sum exists only when every row reported the field.
  const sumComplete = (k) => tokens.length && tokens.every((t) => t[k] !== null)
    ? tokens.reduce((sum, t) => sum + t[k], 0) : null;
  const boughtUsd = sumComplete("boughtUsd") ?? pickUsd(root, ["total_bought_usd", "boughtUsd"]);
  const topRealized = pickSignedUsd(root, ["realizedPnlUsd", "realized_pnl_usd", "realized_pnl", "realizedPnl", "total_realized_pnl_usd"]);
  const realized = topRealized ?? sumComplete("realized");
  const buyCount = sumComplete("buyCount");
  const sellCount = sumComplete("sellCount");
  const winRate = sold.length ? wins.length / sold.length : null;
  return {
    realizedPnlUsd: r2(realized),
    unrealizedPnlUsd: r2(pickSignedUsd(root, ["unrealizedPnlUsd", "unrealized_pnl_usd", "unrealized_pnl"])),
    realizedPnlSource: topRealized !== null ? "reported total" : realized !== null ? "sum of token rows" : null,
    tokenCount: tokens.length || pickCount(root, ["total_tokens", "token_count", "tokenCount"]) || 0,
    soldTokens: sold.length,
    winningSoldTokens: wins.length,
    tokenWinRate: winRate === null ? null : r6(winRate),
    tokenWinRatePct: winRate === null ? null : r2(winRate * 100),
    boughtUsd: r2(boughtUsd),
    soldUsd: r2(sumComplete("soldUsd")),
    returnOnBought: realized !== null && boughtUsd ? r6(realized / boughtUsd) : null,
    buyCount, sellCount,
    tradeCount: buyCount !== null && sellCount !== null ? buyCount + sellCount : null,
    soldWithoutBuys: soldWithoutBuys.length,
    noBuySoldShare: noBuyKnown.length ? r6(soldWithoutBuys.length / noBuyKnown.length) : null,
    noBuyProfitUsd: r2(noBuyProfit),
    noBuyProfitShare: positiveProfit > 0 ? r6(noBuyProfit / positiveProfit) : null,
    profitConcentration: positiveProfit > 0 ? r6(Math.max(...wins.map((t) => t.realized)) / positiveProfit) : null,
  };
}

/**
 * Transparent cohort gate. Every rule is returned with its value and
 * threshold; a rule that cannot be checked does not pass. This filters the
 * obvious transfer-in / airdrop / bot-shaped records as far as PnL data
 * allows — it cannot identify who owns a wallet.
 */
export function qualifyWallet(stats) {
  const s = isObj(stats) ? stats : {};
  const T = THRESHOLDS.wallet;
  const rate = (v) => { const n = num(v); return n !== null && n >= 0 && n <= 1 ? n : null; };
  const tradesPerToken = countNum(s.tradeCount) !== null && countNum(s.tokenCount) > 0
    ? r2(s.tradeCount / s.tokenCount) : null;
  const check = (key, label, value, threshold, passed, explanation) =>
    ({ key, label, value: value ?? null, threshold, passed: passed === true, explanation });
  const checks = [
    check("sold_tokens", "Enough sold tokens", num(s.soldTokens), `>= ${T.minSoldTokens}`,
      countNum(s.soldTokens) !== null && s.soldTokens >= T.minSoldTokens,
      `${s.soldTokens ?? "unknown"} tokens sold; a track record needs closed positions.`),
    check("realized_pnl", "Material realized PnL", num(s.realizedPnlUsd), `>= $${T.minRealizedPnlUsd}`,
      num(s.realizedPnlUsd) !== null && s.realizedPnlUsd >= T.minRealizedPnlUsd,
      `Realized PnL ${fmtUsd(num(s.realizedPnlUsd))} (CoinGecko average-cost method); a few dollars of profit is not a track record.`),
    check("token_win_rate", "Token win rate", num(s.tokenWinRate), `>= ${T.minTokenWinRate}`,
      rate(s.tokenWinRate) !== null && s.tokenWinRate >= T.minTokenWinRate,
      s.tokenWinRate == null ? "No sold tokens, so no token win rate." : `${fmtPct(s.tokenWinRate * 100, 0)} of sold tokens closed in profit.`),
    check("no_buy_profit", "Profit not mostly from tokens never bought", num(s.noBuyProfitShare), `<= ${T.maxNoBuyProfitShare}`,
      rate(s.noBuyProfitShare) !== null && s.noBuyProfitShare <= T.maxNoBuyProfitShare,
      s.noBuyProfitShare == null ? "No positive token profit to inspect."
        : `${fmtPct(s.noBuyProfitShare * 100, 0)} of positive profit came from tokens with no recorded buy (transfer-in/airdrop shaped).`),
    check("no_buy_sold", "Sold tokens mostly bought first", num(s.noBuySoldShare), `<= ${T.maxNoBuySoldShare}`,
      rate(s.noBuySoldShare) !== null && s.noBuySoldShare <= T.maxNoBuySoldShare,
      s.noBuySoldShare == null ? "Buy counts were not reported."
        : `${s.soldWithoutBuys ?? "?"} sold token(s) had no recorded buy.`),
    check("profit_concentration", "Not a single-token record", num(s.profitConcentration), `<= ${T.maxProfitConcentration}`,
      rate(s.profitConcentration) !== null && s.profitConcentration <= T.maxProfitConcentration,
      s.profitConcentration == null ? "No positive token profit to inspect."
        : `Largest winner is ${fmtPct(s.profitConcentration * 100, 0)} of all positive token profit.`),
    check("activity", "Activity not bot-shaped", num(s.tradeCount), `<= ${T.maxTradeCount} trades and <= ${T.maxTradesPerToken}/token`,
      countNum(s.tradeCount) !== null && s.tradeCount <= T.maxTradeCount && (tradesPerToken === null || tradesPerToken <= T.maxTradesPerToken),
      s.tradeCount == null ? "Trade counts were not reported."
        : `${s.tradeCount} recorded trades${tradesPerToken === null ? "" : `, ${tradesPerToken} per token`}. Extreme activity suggests a bot or market maker.`),
  ];
  return {
    qualified: checks.every((c) => c.passed),
    checks,
    failed: checks.filter((c) => !c.passed).map((c) => c.key),
    reasons: checks.map((c) => `${c.passed ? "Pass" : "Fail"} — ${c.label}: ${c.explanation}`),
  };
}

// ----------------------------------------------------------------- holders

export function holderGrowth(chart) {
  const base = { status: "missing", points: 0, first: null, latest: null, change: null,
    changePct: null, from: null, to: null, spanHours: null, reason: null };
  const raw = panel(chart);
  const list = Array.isArray(raw) ? raw
    : ["points", "data", "chart", "holdersChart", "holders_chart", "series"].map((k) => raw?.[k]).find(Array.isArray);
  if (!list) return { ...base, reason: "Holders chart not available." };
  const usable = list.map((p) => {
    if (Array.isArray(p)) return { t: parseTime(p[0]), holders: countNum(p[1]) };
    if (!isObj(p)) return null;
    return {
      t: parseTime(pick(p, ["t", "timestamp", "time", "at", "date"]).value),
      holders: pickCount(p, ["holders", "holderCount", "holder_count", "count", "value"]),
    };
  }).filter((p) => p && p.holders !== null);
  const pts = tidySeries(usable);
  if (!pts.length) return usable.length
    ? { ...base, status: "insufficient", reason: "Holder points conflict at the same time or carry no distinct time; growth cannot be measured." }
    : { ...base, reason: "Holders chart contained no usable points." };
  const first = pts[0], latest = pts[pts.length - 1];
  const out = { ...base, points: pts.length, first: first.holders, latest: latest.holders,
    from: first.t, to: latest.t,
    spanHours: first.t !== null && latest.t !== null ? r2((latest.t - first.t) / 3_600_000) : null };
  if (pts.length < 2 || (first.t !== null && first.t === latest.t))
    return { ...out, status: "insufficient", reason: "Only one distinct holder observation; growth cannot be measured." };
  return {
    ...out, status: "ok", change: latest.holders - first.holders,
    changePct: first.holders > 0 ? r2(((latest.holders - first.holders) / first.holders) * 100) : null,
    reason: first.holders > 0 ? null : "Series starts at zero holders, so a percentage would be meaningless.",
  };
}

// ------------------------------------------------------- token / risk inputs

/** true = authority active, false = explicitly revoked, null = unknown. */
function authority(obj, keys) {
  const p = pick(obj, keys);
  if (!p.found) return null;
  if (p.value === null || p.value === false) return false;
  if (p.value === true) return true;
  if (typeof p.value === "string") {
    const s = p.value.trim().toLowerCase();
    // CoinGecko says "no" for no authority. "unknown" and an empty string
    // are not an address, and neither is the word "null".
    if (!s || ["unknown", "n/a", "na", "null", "?", "not supported"].includes(s)) return null;
    return ["no", "none", "revoked", "renounced", "false", "0", "not set"].includes(s) ? false : true;
  }
  return null;
}

function tokenFacts(tokenInfo, topHolders, mintRpc) {
  const info = isObj(panel(tokenInfo)) ? panel(tokenInfo) : null;
  const rpc = isObj(panel(mintRpc)) ? panel(mintRpc) : null;
  // A mint account that does not exist reports null authorities in the
  // adapter's shape; that is "not found", never "revoked".
  const rpcInfo = rpc?.exists === false ? null : isObj(rpc?.parsed?.info) ? rpc.parsed.info : rpc;
  const dist = info?.holders?.distribution_percentage ?? info?.distribution_percentage ?? info?.distribution;
  const holderCount = pickCount(info, ["holderCount", "holder_count", "holdersCount"]) ?? countNum(info?.holders?.count);
  let top10Pct = sharePct(pickNum(info, ["top10Pct", "top10HolderPct", "top_10_holder_percentage", "top10Percentage"])
    ?? (isObj(dist) ? pickNum(dist, ["top_10", "top10"]) : null));
  const topRaw = panel(topHolders);
  const byAddress = new Map();
  (Array.isArray(topRaw) ? topRaw : Array.isArray(topRaw?.holders) ? topRaw.holders
    : Array.isArray(topRaw?.data) ? topRaw.data : [])
    .filter(isObj).forEach((h, i) => {
      const a = isObj(h.attributes) ? h.attributes : h;
      const pct = pickNum(a, ["pct", "percentage", "percent", "holderPct", "supplyPct"]);
      const share = pickNum(a, ["share", "ratio"]);
      const value = sharePct(pct ?? (share !== null ? share * 100 : null));
      if (value === null) return;
      const addr = pick(a, ["address", "wallet", "walletAddress"]).value;
      const key = typeof addr === "string" && addr.trim() ? addr.trim() : `#${i}`;
      // One address listed twice is one holder; keep the larger reading.
      byAddress.set(key, Math.max(byAddress.get(key) ?? 0, value));
    });
  const rows = [...byAddress.values()].sort((a, b) => b - a);
  let top10Source = top10Pct !== null ? SRC_TOKEN : null;
  // A truncated holder list is not a top-10 figure: one 6% row out of a
  // thousand holders says nothing about the other nine.
  if (top10Pct === null && rows.length
      && (rows.length >= 10 || (holderCount !== null && holderCount <= rows.length))) {
    top10Pct = sharePct(rows.slice(0, 10).reduce((s, x) => s + x, 0));
    top10Source = SRC_TOP;
  }
  const dev = isObj(info?.developer) ? info.developer : null;
  const mintAuth = authority(rpcInfo, ["mintAuthority", "mint_authority"]);
  const freezeAuth = authority(rpcInfo, ["freezeAuthority", "freeze_authority"]);
  const metaKeys = ["websites", "website", "socials", "social", "twitter", "telegram", "discord", "links"];
  const metaSeen = metaKeys.filter((k) => has(info, k));
  const metaPresent = metaSeen.some((k) => {
    const v = info[k];
    const text = (x) => typeof x === "string" && x.trim();
    return text(v) || (Array.isArray(v) && v.some((x) => text(x) || (isObj(x) && Object.values(x).some(text))))
      || (isObj(v) && Object.values(v).some(text));
  });
  return {
    info, rpc,
    holderCount,
    top10Pct: top10Pct === null ? null : r6(top10Pct), top10Source,
    top1Pct: rows.length ? r6(rows[0]) : sharePct(pickNum(info, ["top1Pct", "largestHolderPct"])),
    developerPct: sharePct(pickNum(info, ["developerPct", "developer_percentage", "devPct"]) ?? pickNum(dev, ["pct", "percentage"])),
    mintAuthority: mintAuth ?? authority(info, ["mintAuthority", "mint_authority"]),
    freezeAuthority: freezeAuth ?? authority(info, ["freezeAuthority", "freeze_authority"]),
    authoritySource: mintAuth !== null || freezeAuth !== null ? SRC_RPC : SRC_TOKEN,
    metadata: metaSeen.length ? metaPresent : null,
  };
}

function liquidityFlow(events) {
  const raw = panel(events);
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.events) ? raw.events : Array.isArray(raw?.data) ? raw.data : null;
  if (!list) return null;
  let added = 0, removed = 0, count = 0;
  const seenRows = new Set();
  for (const e of list) {
    if (!isObj(e)) continue;
    const a = isObj(e.attributes) ? e.attributes : e;
    const kind = String(pick(a, ["kind", "type", "event", "event_type", "action"]).value ?? "").toLowerCase();
    const amount = pickSignedUsd(a, ["amountUsd", "volumeUsd", "usd", "valueUsd", "amount_usd", "volume_usd"]);
    const isRemove = /remove|withdraw|burn/.test(kind), isAdd = /add|deposit|mint|create/.test(kind);
    if (amount === null || isRemove === isAdd) continue;
    const tx = pick(a, ["txHash", "tx_hash", "hash", "signature", "id"]).value;
    if (typeof tx === "string" && tx.trim()) {
      const id = JSON.stringify([tx.trim(), kind, amount, pick(a, ["at", "timestamp", "block_timestamp"]).value ?? null]);
      if (seenRows.has(id)) continue; // repeated page row, not a second removal
      seenRows.add(id);
    }
    if (isRemove) removed += Math.abs(amount); else added += Math.abs(amount);
    count++;
  }
  // An empty list is an observed "none"; a list nothing could be read from is unknown.
  if (list.length && !count) return null;
  return { addedUsd: r2(added), removedUsd: r2(removed), netUsd: r2(added - removed), events: count };
}

function riskAnalysis({ pool, facts, events, flow, indicators, nowMs, scannerOnly }) {
  const reserve = reserveOf(pool);
  const ageH = poolAgeHours(pool, nowMs);
  const flags = [];
  const cs = [];

  cs.push(reserve === null
    ? missingComp("thin_liquidity", "Thin liquidity", 20, "Pool reserve was not reported; missing data scores 0 risk points and lowers confidence, it does not mean the pool is deep.", SRC_POOL)
    : comp("thin_liquidity", "Thin liquidity", 20, 20 * (1 - logRamp(reserve, 2_000, 200_000)), reserve, "ok",
        `Reserve ${fmtUsd(reserve)}; 20 points at $2k or less, 0 at $200k (log scale).`, SRC_POOL));
  if (reserve !== null && reserve < THRESHOLDS.thinReserveUsd)
    flags.push(flag("thin_reserve", "high", "Reserve below the hard-gate floor",
      `Reserve is ${fmtUsd(reserve)}; even small exits can move this price a long way.`, `< ${fmtUsd(THRESHOLDS.thinReserveUsd)} reserve`, SRC_POOL));
  else if (reserve !== null && reserve < 50_000)
    flags.push(flag("shallow_reserve", "medium", "Shallow reserve", `Reserve is ${fmtUsd(reserve)}.`, "< $50,000 reserve", SRC_POOL));

  if (facts.top10Pct === null) {
    cs.push(missingComp("concentration", "Holder concentration", 20,
      scannerOnly ? "Holder distribution is a detail-page call; not fetched for the scanner." : "Holder distribution was not available.", SRC_TOKEN));
  } else {
    const pts = 14 * ramp(facts.top10Pct, 20, 80) + (facts.top1Pct === null ? 0 : 6 * ramp(facts.top1Pct, 5, 30));
    cs.push(comp("concentration", "Holder concentration", 20, pts, facts.top10Pct, "ok",
      `Top 10 holders hold ${fmtPct(facts.top10Pct)}${facts.top1Pct === null ? "; largest holder not reported, so that part scores 0" : `, largest ${fmtPct(facts.top1Pct)}`}. Addresses are not people: one owner can hold many.`,
      facts.top10Source ?? SRC_TOKEN));
    if (facts.top10Pct >= THRESHOLDS.concentrationGateTop10Pct)
      flags.push(flag("top10_concentration", "high", "Top 10 holders control most supply",
        `Top 10 = ${fmtPct(facts.top10Pct)}.`, `>= ${THRESHOLDS.concentrationGateTop10Pct}% in top 10`, facts.top10Source ?? SRC_TOKEN));
    else if (facts.top10Pct >= 50)
      flags.push(flag("top10_concentration", "medium", "Concentrated holder base", `Top 10 = ${fmtPct(facts.top10Pct)}.`, ">= 50% in top 10", facts.top10Source ?? SRC_TOKEN));
    if (facts.top1Pct !== null && facts.top1Pct >= 30)
      flags.push(flag("largest_holder", "high", "Single holder above 30%", `Largest holder = ${fmtPct(facts.top1Pct)} (could be a pool or exchange address).`, ">= 30% in one address", SRC_TOP));
  }

  const { mintAuthority: mint, freezeAuthority: freeze } = facts;
  if (mint === null && freeze === null) {
    cs.push(missingComp("authorities", "Mint / freeze authority", 15,
      scannerOnly ? "Authorities are checked on the detail page, not in the scanner." : "Neither token info nor the mint account reported authorities.", SRC_TOKEN));
  } else {
    cs.push(comp("authorities", "Mint / freeze authority", 15, (mint ? 7 : 0) + (freeze ? 8 : 0),
      (mint ? 1 : 0) + (freeze ? 1 : 0), "ok",
      `Mint authority ${mint === null ? "unknown (0)" : mint ? "active (+7)" : "revoked"}; freeze authority ${freeze === null ? "unknown (0)" : freeze ? "active (+8)" : "revoked"}.`,
      facts.authoritySource));
    if (freeze) flags.push(flag("freeze_authority", "high", "Freeze authority is active",
      "The freeze authority can freeze token accounts; momentum does not offset this.", "freeze authority present", facts.authoritySource));
    if (mint) flags.push(flag("mint_authority", "high", "Mint authority is active",
      "New supply can still be minted by the authority holder.", "mint authority present", facts.authoritySource));
  }

  cs.push(facts.developerPct === null
    ? missingComp("developer_holding", "Developer holding", 10,
        scannerOnly ? "Developer holding is a detail-page call." : "No developer holding was reported (the source often cannot identify one).", SRC_TOKEN)
    : comp("developer_holding", "Developer holding", 10, 10 * ramp(facts.developerPct, 2, 30), facts.developerPct, "ok",
        `Developer address according to the source holds ${fmtPct(facts.developerPct)}; full points at 30%. An address is not an identity.`, SRC_TOKEN));
  if (facts.developerPct !== null && facts.developerPct >= THRESHOLDS.developerGatePct)
    flags.push(flag("developer_holding", "high", "Developer address holds a large share",
      `${fmtPct(facts.developerPct)} in the developer address reported by the source.`, `>= ${THRESHOLDS.developerGatePct}%`, SRC_TOKEN));

  cs.push(ageH === null
    ? missingComp("pool_age", "Pool age", 10, "Pool creation time was not reported.", SRC_POOL)
    : comp("pool_age", "Pool age", 10, 10 * (1 - logRamp(ageH, 1, 720)), r2(ageH), "ok",
        `Pool is ${ageH < 48 ? `${ageH.toFixed(1)} hours` : `${(ageH / 24).toFixed(1)} days`} old; 10 points under 1 hour, 0 at 30 days. Pool age is not necessarily token age.`, SRC_POOL));
  if (ageH !== null && ageH < 24)
    flags.push(flag("young_pool", ageH < 2 ? "high" : "medium", "Very young pool",
      `Pool created ${ageH.toFixed(1)} hours ago; baselines and holder history are necessarily short.`, "< 24 hours old", SRC_POOL));

  if (!flow || flow.status === "missing")
    cs.push(missingComp("suspicious_activity", "Suspicious activity indicators", 10,
      scannerOnly ? "Trade-level patterns need the detail-page trades call." : "Trades were not available.", SRC_TRADES));
  else if (flow.status !== "ok" || flow.trades < THRESHOLDS.minTradesSuspicious)
    cs.push(missingComp("suspicious_activity", "Suspicious activity indicators", 10,
      flow.status !== "ok" ? "Fetched trades moved no dollars, so wallet patterns cannot be judged."
        : `Only ${flow.trades} fetched trades (need ${THRESHOLDS.minTradesSuspicious}) to judge wallet patterns.`, SRC_TRADES, "insufficient"));
  else
    cs.push(comp("suspicious_activity", "Suspicious activity indicators", 10,
      Math.min(10, indicators.reduce((s, i) => s + (i.severity === "high" ? 4 : i.severity === "medium" ? 3 : 1.5), 0)),
      indicators.length, "ok",
      indicators.length ? `${indicators.length} indicator(s) in the fetched trades. Indicators are patterns to inspect, not proof of wash trading.`
        : `No dominance, round-trip, few-buyer or repeated-size indicator in ${flow.trades} fetched trades.`, SRC_TRADES));
  flags.push(...indicators);

  const liq = events;
  if (!liq) {
    cs.push(missingComp("liquidity_events", "Liquidity removal", 10,
      scannerOnly ? "Liquidity events are a detail-page call (and only some DEXes are supported)."
        : "Liquidity events unavailable or unsupported for this DEX; absence of data is not absence of removals.", SRC_EVENTS));
  } else {
    const share = reserve !== null && reserve > 0 ? liq.removedUsd / reserve : null;
    cs.push(comp("liquidity_events", "Liquidity removal", 10,
      share === null ? (liq.removedUsd > 0 ? 5 : 0) : 10 * ramp(share, 0, 0.5), liq.removedUsd, "ok",
      `${liq.events} event(s) fetched: ${fmtUsd(liq.addedUsd)} added, ${fmtUsd(liq.removedUsd)} removed${share === null ? "" : ` (${fmtPct(share * 100, 0)} of current reserve)`}. Full points when removals reach 50% of reserve.`, SRC_EVENTS));
    if (share !== null && share >= THRESHOLDS.liquidityRemovalGateShareOfReserve)
      flags.push(flag("liquidity_removal", "high", "Large liquidity removal observed",
        `${fmtUsd(liq.removedUsd)} removed in the fetched events, ${fmtPct(share * 100, 0)} of current reserve.`,
        "removals >= 25% of current reserve", SRC_EVENTS));
  }

  cs.push(facts.metadata === null
    ? missingComp("metadata", "Missing public metadata", 5,
        scannerOnly ? "Token metadata is a detail-page call." : "Token info carried no metadata fields to check.", SRC_TOKEN)
    : comp("metadata", "Missing public metadata", 5, facts.metadata ? 0 : 5, facts.metadata ? 1 : 0, "ok",
        facts.metadata ? "A website or social link is listed (presence only; not verified here)." : "No website or social link listed. Small weight on purpose.", SRC_TOKEN));

  const gate = (key, label, triggered, evidence, threshold, source) =>
    ({ key, label, triggered: triggered === true, severity: "high", evidence, threshold, source });
  const removalShare = liq && reserve !== null && reserve > 0 ? liq.removedUsd / reserve : null;
  const gates = [
    gate("freeze_authority", "Freeze authority active", freeze === true,
      freeze === null ? "Unknown." : freeze ? "Active." : "Revoked.", "freeze authority present", facts.authoritySource),
    gate("thin_reserve", "Reserve below floor", reserve !== null && reserve < THRESHOLDS.thinReserveUsd,
      `Reserve ${fmtUsd(reserve)}.`, `< ${fmtUsd(THRESHOLDS.thinReserveUsd)}`, SRC_POOL),
    gate("top10_concentration", "Top 10 control supply", facts.top10Pct !== null && facts.top10Pct >= THRESHOLDS.concentrationGateTop10Pct,
      facts.top10Pct === null ? "Unknown." : `Top 10 = ${fmtPct(facts.top10Pct)}.`, `>= ${THRESHOLDS.concentrationGateTop10Pct}%`, facts.top10Source ?? SRC_TOKEN),
    gate("developer_holding", "Developer share", facts.developerPct !== null && facts.developerPct >= THRESHOLDS.developerGatePct,
      facts.developerPct === null ? "Unknown." : `${fmtPct(facts.developerPct)}.`, `>= ${THRESHOLDS.developerGatePct}%`, SRC_TOKEN),
    gate("liquidity_removal", "Large liquidity removal", removalShare !== null && removalShare >= THRESHOLDS.liquidityRemovalGateShareOfReserve,
      liq ? `${fmtUsd(liq.removedUsd)} removed.` : "Unknown.", "removals >= 25% of reserve", SRC_EVENTS),
  ];
  const score = sumPoints(cs);
  const triggered = gates.filter((g) => g.triggered);
  const level = score >= 70 ? "severe" : score >= 50 || triggered.length ? "high" : score >= 30 ? "moderate" : "low";
  return {
    score, max: 100, level, components: cs, flags, gates,
    triggeredGates: triggered.map((g) => g.key),
    unknown: cs.filter((c) => c.status !== "ok").map((c) => c.label),
    note: "Higher is worse. Missing checks score 0 risk points and are listed as unknown, so a low score with low confidence is not a clean bill of health. Gates stand apart from the average.",
  };
}

// ------------------------------------------------------------- score builders

function alphaScore({ early, smart, momentum, pool }) {
  const scaled = (key, label, max, panelScore, status, explanation) =>
    status === "ok" ? comp(key, label, max, (panelScore / 100) * max, panelScore, "ok", explanation, SRC_DERIVED)
      : missingComp(key, label, max, explanation, SRC_DERIVED, status);
  const cs = [
    scaled("early_accumulation", "Early accumulation", ALPHA_WEIGHTS.earlyAccumulation, early.score,
      early.components.some((c) => c.status === "ok") ? "ok" : "missing",
      `Early-accumulation panel ${early.score}/100, weighted 30. Missing sub-components already scored 0 inside the panel.`),
    scaled("smart_money", "Tracked profitable-wallet cohort", ALPHA_WEIGHTS.smartMoney, smart.score,
      smart.status === "ok" ? "ok" : "missing",
      smart.status === "ok" ? `Cohort panel ${smart.score}/100, weighted 25.`
        : `Cohort data ${smart.status ?? "missing"}${smart.reason ? `: ${smart.reason}` : ""} Scores 0 of 25; the other weights are not scaled up to compensate.`),
    scaled("volume_momentum", "Volume and momentum", ALPHA_WEIGHTS.volumeMomentum, momentum.score,
      momentum.components.some((c) => c.status === "ok") ? "ok" : "missing",
      `Volume/momentum panel ${momentum.score}/100, weighted 25.`),
    liquidityQualityComp(pool, ALPHA_WEIGHTS.liquidityQuality),
    extensionComp(pool, ALPHA_WEIGHTS.priceExtensionDiscipline, "price_extension_discipline", "Price-extension discipline"),
  ];
  return { score: sumPoints(cs), max: 100, components: cs,
    note: "30/25/25/10/10. Missing data scores 0 and is never renormalized; this is an evidence score, not a probability of profit." };
}

function corePoolComp(pool, max) {
  const fields = [
    ["price", num(pool?.priceUsd) > 0 ? num(pool?.priceUsd) : null], ["reserve", reserveOf(pool)],
    ["FDV", usd(pool?.fdvUsd)], ["pool creation time", parseTime(pool?.poolCreatedAt)],
    ["1h volume", win(pool, "volumeUsd", "h1")], ["24h volume", win(pool, "volumeUsd", "h24")],
    ["1h transactions", txWin(pool, "h1") ? 1 : null], ["price change", extensionPctOf(pool)],
  ];
  const present = fields.filter(([, v]) => v !== null);
  if (!present.length) return missingComp("pool_core", "Pool core fields", max, "No core pool fields were reported.", SRC_POOL);
  return comp("pool_core", "Pool core fields", max, (present.length / fields.length) * max, present.length, "ok",
    `${present.length} of ${fields.length} core fields present${present.length < fields.length ? `; missing: ${fields.filter(([, v]) => v === null).map(([k]) => k).join(", ")}` : ""}.`, SRC_POOL);
}

const confidenceOf = (cs) => ({
  score: sumPoints(cs), max: 100, components: cs,
  missing: cs.filter((c) => c.status !== "ok").map((c) => c.label),
  note: "Completeness, freshness and sample size only. Not a probability that the token rises, and not a probability that the data is correct.",
});

// ------------------------------------------------------------------ scanner

/**
 * Scanner-only screen. OHLCV baseline, trade flow, holder growth and the
 * wallet cohort are detail-page calls, so those components are visibly
 * missing and score 0 — a scanner alpha is therefore capped well below 100
 * by construction, which is the honest answer for scanner data.
 */
export function screenPool(pool, nowMs = Date.now()) {
  // Scanner rows screen the base token; if a caller marks another mint as
  // selected, the base-only fields are blanked exactly as on the detail page.
  const { pool: p, orientation } = orientPool(pool);
  const proxy = volumeProxy(p, nowMs);
  const bp = buyPressureComp(p, 20);
  const earlyCs = [
    proxy.ratio === null
      ? missingComp("volume_acceleration", "Volume acceleration (scanner proxy)", 25,
          proxy.status === "missing" ? "1h volume was not reported."
            : "Pool too young, or no volume before the last hour: insufficient history for a baseline.", SRC_POOL, proxy.status)
      : comp("volume_acceleration", "Volume acceleration (scanner proxy)", 25, 25 * ramp(proxy.ratio, 1, 4), r2(proxy.ratio), "ok",
          `Last hour is ${fmtX(proxy.ratio)} the average hour of ${proxy.basis}. A window proxy, not the OHLCV median baseline used on the detail page; full marks at 4x.`, SRC_POOL),
    bp.c,
    missingComp("net_trade_flow", "Net trade flow", 20, "Trade-level flow is a detail-page call; not fetched for the scanner.", SRC_TRADES),
    missingComp("holder_growth", "Holder growth", 20, "Holder history is a detail-page call; not fetched for the scanner.", SRC_HOLDERS),
    extensionComp(p, 15, "price_extension", "Price not yet extended"),
  ];
  const early = { score: sumPoints(earlyCs), max: 100, components: earlyCs,
    evidence: earlyCs.filter((c) => c.status === "ok").map((c) => `${c.label}: ${c.explanation}`),
    flags: (extensionPctOf(p) ?? 0) >= 100
      ? [flag("already_extended", "medium", "Price already extended",
          `Largest h1/h6/h24 run-up is +${fmtPct(extensionPctOf(p))}.`, ">= +100% run-up", SRC_POOL)] : [],
    note: "Observed activity sequence only; this does not claim the token will move." };

  const momCs = [
    missingComp("volume_anomaly", "Volume vs OHLCV median baseline", 35, "OHLCV is a detail-page call; not fetched for the scanner.", SRC_OHLCV),
    multiWindowComp(p, 25),
    buyPressureComp(p, 20, "buy_pressure_momentum").c,
    turnoverComp(p, 20),
  ];
  const momentum = { score: sumPoints(momCs), max: 100, components: momCs,
    evidence: momCs.filter((c) => c.status === "ok").map((c) => `${c.label}: ${c.explanation}`),
    flags: [], anomaly: null, suspiciousIndicators: [] };

  const smart = { score: 0, max: 100, status: "missing", reason: "wallet cohort is a detail-page analysis", components: [], evidence: [], flags: [] };
  const risk = riskAnalysis({ pool: p, facts: tokenFacts(null, null, null), events: null, flow: null, indicators: [], nowMs, scannerOnly: true });
  const confidence = confidenceOf([
    corePoolComp(p, 25),
    (() => {
      const ws = ["m5", "m15", "m30", "h1", "h6", "h24"].filter((w) => win(p, "volumeUsd", w) !== null);
      return ws.length ? comp("pool_windows", "Pool time windows", 20, (ws.length / 6) * 20, ws.length, "ok",
        `${ws.length} of 6 volume windows reported (${ws.join(", ")}).`, SRC_POOL)
        : missingComp("pool_windows", "Pool time windows", 20, "No volume windows reported.", SRC_POOL);
    })(),
    missingComp("ohlcv", "OHLCV baseline", 15, "Not fetched for the scanner.", SRC_OHLCV),
    missingComp("trades", "Trade-level flow", 15, "Not fetched for the scanner.", SRC_TRADES),
    missingComp("holders", "Holders", 10, "Not fetched for the scanner.", SRC_HOLDERS),
    missingComp("smart_money", "Wallet cohort", 10, "Not fetched for the scanner.", SRC_COHORT),
    missingComp("authorities", "Authorities and liquidity events", 5, "Not fetched for the scanner.", SRC_TOKEN),
  ]);
  return {
    early, momentum, smartMoney: smart, risk,
    alpha: alphaScore({ early, smart, momentum, pool: p }),
    confidence,
    buyPressureH1: bp.bp ? r2(bp.bp.buyShare) : null,
    volumeAccelerationProxy: proxy.ratio === null ? null : r2(proxy.ratio),
    extensionPct: r2(extensionPctOf(p)),
    poolAgeHours: r2(poolAgeHours(p, nowMs)),
    orientation,
    scannerOnly: true,
  };
}

// --------------------------------------------------------------- smart money

function cohortAnalysis(smartMoney, trades, pool) {
  const sm = isObj(smartMoney) ? smartMoney : null;
  const labels = [
    ["cohort_net_flow", "Cohort net flow", 40],
    ["cohort_breadth", "Cohort breadth", 30],
    ["cohort_buy_share", "Cohort buy share", 15],
    ["cohort_quality", "Active cohort track record", 15],
  ];
  if (!sm || sm.status !== "ok") {
    const reason = sm?.reason ?? "Tracked profitable-wallet cohort not available for this token.";
    return { score: 0, max: 100, status: sm?.status ?? "missing", reason,
      components: labels.map(([k, l, m]) => missingComp(k, l, m, reason, SRC_COHORT)),
      evidence: [], flags: [], flow: null, cohortSize: 0, qualifiedWallets: 0, activeWallets: 0,
      coverage: sm?.coverage ?? null,
      note: "A tracked cohort found from scanned tokens, never all profitable wallets on Solana." };
  }
  // One entry per address; an entry with no address cannot be tracked, and
  // a wallet reported both qualified and not is not qualified.
  const byWallet = new Map();
  for (const w of Array.isArray(sm.cohort) ? sm.cohort.filter(isObj) : []) {
    const addr = [w.wallet, w.address].find((x) => typeof x === "string" && x.trim())?.trim();
    if (!addr) continue;
    const seen = byWallet.get(addr);
    if (!seen) byWallet.set(addr, { ...w, wallet: addr });
    else if (seen.qualified !== w.qualified) seen.qualified = false;
  }
  const cohort = [...byWallet.values()];
  // Only an explicit pass counts: an absent flag used to qualify a wallet.
  const qualified = cohort.filter((w) => w.qualified === true);
  // The server's flow is preferred when present (it is computed from the
  // same fetched trades, restricted to qualified wallets); otherwise the
  // qualified wallets are matched to the trades here. Either way the numbers
  // are reconciled before scoring: no qualified wallet means no cohort flow,
  // net is buys minus sells, and wallet counts cannot exceed the cohort.
  // Trust boundary: a reported flow's provenance cannot be re-verified here.
  const reconcile = (raw, source) => {
    const q = qualified.length;
    const buyUsd = q ? usd(raw.buyUsd) ?? 0 : 0;
    const sellUsd = q ? usd(raw.sellUsd) ?? 0 : 0;
    const side = (v, dollars) => dollars > 0 ? clamp(countNum(v) || 1, 1, q) : 0;
    const buyingWallets = side(raw.buyingWallets, buyUsd);
    const sellingWallets = side(raw.sellingWallets, sellUsd);
    const activeWallets = buyingWallets + sellingWallets === 0 ? 0
      : clamp(Math.max(countNum(raw.activeWallets) ?? 0, buyingWallets, sellingWallets),
          1, Math.min(q, buyingWallets + sellingWallets));
    return { netUsd: r2(buyUsd - sellUsd), buyUsd: r2(buyUsd), sellUsd: r2(sellUsd),
      activeWallets, buyingWallets, sellingWallets,
      window: typeof raw.window === "string" || isObj(raw.window) ? raw.window : null, source };
  };
  let flow = isObj(sm.flow) ? reconcile(sm.flow, "reported cohort flow") : null;
  if (!flow && qualified.length && trades)
    flow = reconcile(tradeFlow(trades, qualified.map((w) => w.wallet)),
      "qualified cohort matched to fetched trades");
  flow = flow ?? { netUsd: 0, buyUsd: 0, sellUsd: 0, activeWallets: 0, buyingWallets: 0, sellingWallets: 0, window: null, source: "no cohort activity observed" };
  const total = flow.buyUsd + flow.sellUsd;
  const reserve = reserveOf(pool);
  const target = reserve ? Math.max(reserve * 0.02, 1_000) : 5_000;
  // Track-record points need observed cohort activity, not just a claim of it.
  const active = flow.activeWallets > 0
    ? qualified.filter((w) => (countNum(w.currentBuys) ?? 0) > 0 || (countNum(w.currentSells) ?? 0) > 0
        || (signedUsd(w.currentFlowUsd) ?? 0) !== 0)
    : [];
  const winRates = active.map((w) => {
    const x = num(w.tokenWinRate);
    return x === null || x < 0 || x > 100 ? null : x > 1 ? x / 100 : x;
  }).filter((x) => x !== null);
  const cs = [
    comp("cohort_net_flow", labels[0][1], 40, 40 * clamp(flow.netUsd / target), flow.netUsd, "ok",
      `Qualified cohort bought ${fmtUsd(flow.buyUsd)} and sold ${fmtUsd(flow.sellUsd)} in the fetched window (net ${fmtUsd(flow.netUsd)}, ${flow.source}). Full marks at net ${fmtUsd(target)}${reserve ? " (2% of reserve, min $1k)" : ""}; net selling scores 0.`, SRC_COHORT),
    comp("cohort_breadth", labels[1][1], 30,
      30 * clamp(flow.buyingWallets / 5) * (flow.buyingWallets + flow.sellingWallets ? flow.buyingWallets / (flow.buyingWallets + flow.sellingWallets) : 0),
      flow.buyingWallets, "ok",
      `${flow.buyingWallets} qualified wallet(s) buying, ${flow.sellingWallets} selling, ${flow.activeWallets} active of ${qualified.length} qualified. One wallet is an anecdote; full marks need five buyers and no sellers.`, SRC_COHORT),
    total > 0
      ? comp("cohort_buy_share", labels[2][1], 15, 15 * ramp(flow.buyUsd / total, 0.5, 0.9), r2((flow.buyUsd / total) * 100), "ok",
          `${fmtPct((flow.buyUsd / total) * 100, 0)} of cohort dollar volume was buys.`, SRC_COHORT)
      : missingComp("cohort_buy_share", labels[2][1], 15, "No cohort dollar volume in the fetched window.", SRC_COHORT, "insufficient"),
    winRates.length
      ? comp("cohort_quality", labels[3][1], 15, 15 * ramp(winRates.reduce((s, x) => s + x, 0) / winRates.length, 0.3, 0.7),
          r2((winRates.reduce((s, x) => s + x, 0) / winRates.length) * 100), "ok",
          `Active qualified wallets average a ${fmtPct((winRates.reduce((s, x) => s + x, 0) / winRates.length) * 100, 0)} token win rate (sold tokens closed in profit). Past record, not a forecast.`, SRC_COHORT)
      : missingComp("cohort_quality", labels[3][1], 15, "No active qualified wallet with a token win rate in this window.", SRC_COHORT, "insufficient"),
  ];
  const flags = [];
  if (flow.netUsd < 0)
    flags.push(flag("cohort_net_selling", "medium", "Tracked cohort is net selling",
      `Net ${fmtUsd(flow.netUsd)} across ${flow.activeWallets} active qualified wallet(s) in the fetched window.`, "cohort net flow < $0", SRC_COHORT));
  return { score: sumPoints(cs), max: 100, status: "ok", reason: null, components: cs,
    evidence: cs.filter((c) => c.status === "ok").map((c) => `${c.label}: ${c.explanation}`), flags,
    flow, cohortSize: cohort.length, qualifiedWallets: qualified.length, activeWallets: flow.activeWallets,
    coverage: sm.coverage ?? null,
    note: "Tracked profitable-wallet cohort discovered from scanned tokens — biased toward wallets that won on visible tokens, and never all profitable wallets on Solana. Observed order of events only." };
}

// ------------------------------------------------------------------- detail

export function analyzeDetail(input = {}) {
  const { pool, ohlcv, trades, tokenInfo, holdersChart, topHolders, liquidityEvents, mintRpc, smartMoney } = isObj(input) ? input : {};
  const { pool: p, orientation } = orientPool(pool, isObj(input) ? input : {});
  const nowMs = num(input?.nowMs) ?? Date.now();
  const anomaly = ohlcvAnomaly(ohlcv);
  const flow = tradeFlow(trades);
  const holders = holderGrowth(holdersChart);
  const facts = tokenFacts(tokenInfo, topHolders, mintRpc);
  const events = liquidityFlow(liquidityEvents);
  const indicators = suspiciousIndicators(flow, p);
  const bp = buyPressureComp(p, 20);

  const anomalyComp = (max, key, label) => anomaly.status === "ok"
    ? comp(key, label, max, max * ramp(anomaly.ratio, 1, 4), anomaly.ratio, "ok",
        `Current candle volume ${fmtUsd(anomaly.currentVolumeUsd)} is ${fmtX(anomaly.ratio)} the median of the ${anomaly.baselineCandles} prior candles (${fmtUsd(anomaly.baselineMedianVolumeUsd)}); the current candle is excluded from its own baseline. Full marks at 4x.`, SRC_OHLCV)
    : missingComp(key, label, max, anomaly.reason ?? "OHLCV baseline unavailable.", SRC_OHLCV,
        anomaly.status === "insufficient" ? "insufficient" : "missing");

  const earlyCs = [
    anomalyComp(25, "volume_baseline", "Volume against its own baseline"),
    bp.c,
    flow.status === "missing"
      ? missingComp("net_trade_flow", "Net trade flow", 20, "Trades were not available.", SRC_TRADES)
      : flow.status !== "ok" || flow.trades < THRESHOLDS.minTradesFlow
        ? missingComp("net_trade_flow", "Net trade flow", 20,
            flow.status !== "ok" && flow.trades >= THRESHOLDS.minTradesFlow
              ? "Fetched trades moved no dollars, so there is no flow to score."
              : `Only ${flow.trades} fetched trades (need ${THRESHOLDS.minTradesFlow}).`, SRC_TRADES, "insufficient")
        : comp("net_trade_flow", "Net trade flow", 20, 20 * ramp(flow.netFlowRatio ?? 0, 0, 0.4), flow.netUsd, "ok",
            `Fetched trades: ${fmtUsd(flow.buyUsd)} bought, ${fmtUsd(flow.sellUsd)} sold, net ${fmtUsd(flow.netUsd)} (${fmtPct((flow.netFlowRatio ?? 0) * 100, 0)} of dollar volume) across ${flow.trades} trades. Only the fetched window, never extrapolated.`, SRC_TRADES),
    holders.status !== "ok" || holders.changePct === null
      ? missingComp("holder_growth", "Holder growth", 20, holders.reason ?? "Holder growth could not be measured.",
          SRC_HOLDERS, holders.status === "insufficient" || holders.status === "ok" ? "insufficient" : "missing")
      : comp("holder_growth", "Holder growth", 20,
          20 * (0.7 * ramp(holders.changePct, 0, 25) + 0.3 * ramp(holders.change, 0, 100)), holders.changePct, "ok",
          `Holders ${holders.first} to ${holders.latest} (${holders.change >= 0 ? "+" : ""}${holders.change}, ${fmtPct(holders.changePct)})${holders.spanHours === null ? "" : ` over ${holders.spanHours} hours`}. Percentage and absolute growth both count, so 4-to-6 holders is not a surge.`, SRC_HOLDERS),
    extensionComp(p, 15, "price_extension", "Price not yet extended"),
  ];
  const early = { score: sumPoints(earlyCs), max: 100, components: earlyCs,
    evidence: earlyCs.filter((c) => c.status === "ok").map((c) => `${c.label}: ${c.explanation}`),
    flags: (extensionPctOf(p) ?? 0) >= 100
      ? [flag("already_extended", "medium", "Price already extended",
          `Largest h1/h6/h24 run-up is +${fmtPct(extensionPctOf(p))}; whatever accumulated did so earlier.`, ">= +100% run-up", SRC_POOL)] : [],
    note: "Early accumulation here means activity rising against the token's own baseline before a large price extension — an observed sequence, not a prediction that price follows." };

  const momCs = [
    anomalyComp(35, "volume_anomaly", "Volume vs OHLCV median baseline"),
    multiWindowComp(p, 25),
    buyPressureComp(p, 20, "buy_pressure_momentum").c,
    turnoverComp(p, 20),
  ];
  const momentum = { score: sumPoints(momCs), max: 100, components: momCs,
    evidence: momCs.filter((c) => c.status === "ok").map((c) => `${c.label}: ${c.explanation}`),
    flags: indicators, anomaly, suspiciousIndicators: indicators,
    tradeFlow: flow,
    note: "Suspicious-activity entries are indicators to inspect. They do not prove wash trading; market making and one large trader can produce the same patterns." };

  const smart = cohortAnalysis(smartMoney, trades, p);
  const risk = riskAnalysis({ pool: p, facts, events, flow, indicators, nowMs, scannerOnly: false });
  const alpha = alphaScore({ early, smart, momentum, pool: p });

  const fetchedMs = parseTime(input?.fetchedAt);
  // A timestamp well in the future is a bad clock, not perfect freshness.
  const ageMin = fetchedMs === null || fetchedMs - nowMs > 5 * 60_000 ? null
    : Math.max(0, (nowMs - fetchedMs) / 60_000);
  const candleCount = anomaly.baselineCandles + anomaly.currentCandles;
  const confidence = confidenceOf([
    corePoolComp(p, 15),
    candleCount ? comp("ohlcv_sample", "OHLCV sample", 15, 15 * clamp(candleCount / 24), candleCount, "ok",
        `${candleCount} usable candles${anomaly.status === "ok" ? `, ${anomaly.baselineCandles} in the baseline` : "; not enough for a baseline"}.`, SRC_OHLCV)
      : missingComp("ohlcv_sample", "OHLCV sample", 15, "No usable candles.", SRC_OHLCV),
    flow.status === "ok" ? comp("trades_sample", "Trades sample", 15, 15 * clamp(flow.trades / 50), flow.trades, "ok",
        `${flow.trades} fetched trades from ${flow.activeWallets} wallet(s).`, SRC_TRADES)
      : missingComp("trades_sample", "Trades sample", 15, "No fetched trades.", SRC_TRADES, flow.status === "insufficient" ? "insufficient" : "missing"),
    (() => {
      const parts = [["token info", !!facts.info], ["holder count", facts.holderCount !== null],
        ["holder distribution", facts.top10Pct !== null], ["holders chart", holders.status === "ok"]];
      const n = parts.filter(([, ok]) => ok).length;
      return n ? comp("token_holders", "Token and holder data", 15, (n / 4) * 15, n, "ok",
          `${n} of 4 present${n < 4 ? `; missing: ${parts.filter(([, ok]) => !ok).map(([k]) => k).join(", ")}` : ""}.`, SRC_TOKEN)
        : missingComp("token_holders", "Token and holder data", 15, "No token or holder data.", SRC_TOKEN);
    })(),
    smart.status === "ok"
      ? comp("smart_money", "Wallet cohort", 10,
          smart.cohortSize ? 2 + 8 * clamp(smart.qualifiedWallets / 10) : 0, smart.qualifiedWallets, "ok",
          `${smart.qualifiedWallets} qualified wallet(s) of ${smart.cohortSize} examined.`, SRC_COHORT)
      : missingComp("smart_money", "Wallet cohort", 10, smart.reason ?? "Cohort unavailable.", SRC_COHORT),
    (() => {
      const parts = [["mint authority", facts.mintAuthority !== null], ["freeze authority", facts.freezeAuthority !== null],
        ["liquidity events", !!events], ["developer holding", facts.developerPct !== null]];
      const n = parts.filter(([, ok]) => ok).length;
      return n ? comp("risk_sources", "Risk sources", 10, (n / 4) * 10, n, "ok",
          `${n} of 4 checks answerable${n < 4 ? `; unknown: ${parts.filter(([, ok]) => !ok).map(([k]) => k).join(", ")}` : ""}.`, SRC_TOKEN)
        : missingComp("risk_sources", "Risk sources", 10, "No authority, event or developer data.", SRC_TOKEN);
    })(),
    ageMin === null
      ? missingComp("freshness", "Freshness", 20, "No fetch timestamp was supplied, so freshness cannot be claimed.", SRC_DERIVED)
      : comp("freshness", "Freshness", 20, 20 * (ageMin <= 60 ? 1 : clamp(1 - (ageMin - 60) / (7 * 24 * 60 - 60))), r2(ageMin), "ok",
          `Data fetched ${ageMin < 120 ? `${Math.round(ageMin)} minutes` : `${(ageMin / 60).toFixed(1)} hours`} ago; full marks within an hour, zero at a week.`, SRC_DERIVED),
  ]);

  // Deterministic report: same numbers as the panels, no generated claims.
  const sideSymbol = orientation.inverted ? p.quote?.symbol : p.base?.symbol;
  const symbol = (typeof sideSymbol === "string" && sideSymbol.trim() ? sideSymbol.trim() : "Selected token").slice(0, 24);
  const positive = [], negative = [], unknown = [];
  if (anomaly.status === "ok" && anomaly.ratio >= 1.5)
    positive.push(`Volume is ${fmtX(anomaly.ratio)} the median of the ${anomaly.baselineCandles} prior candles.`);
  if (anomaly.status === "ok" && anomaly.ratio < 0.75)
    negative.push(`Volume is only ${fmtX(anomaly.ratio)} its own median baseline.`);
  if (bp.bp && bp.bp.total >= THRESHOLDS.minTransactionsH1)
    (bp.bp.buyShare >= 0.55 ? positive : bp.bp.buyShare <= 0.45 ? negative : []).push(
      `${bp.bp.buys} buys vs ${bp.bp.sells} sells in the last hour${bp.bp.buyers === null || bp.bp.sellers === null ? "" : `, ${bp.bp.buyers} buyers vs ${bp.bp.sellers} sellers`}.`);
  if (flow.status === "ok" && flow.netUsd !== 0)
    (flow.netUsd > 0 ? positive : negative).push(
      `Net ${fmtUsd(flow.netUsd)} across ${flow.trades} fetched trades (${fmtUsd(flow.buyUsd)} bought, ${fmtUsd(flow.sellUsd)} sold).`);
  if (holders.status === "ok" && holders.change !== 0)
    (holders.change > 0 ? positive : negative).push(
      `Holders ${holders.first} to ${holders.latest} (${holders.change > 0 ? "+" : ""}${holders.change}${holders.changePct === null ? "" : `, ${fmtPct(holders.changePct)}`}).`);
  if (smart.status === "ok" && smart.flow && smart.flow.activeWallets > 0)
    (smart.flow.netUsd >= 0 ? positive : negative).push(
      `Tracked profitable-wallet cohort: ${smart.flow.buyingWallets} buying, ${smart.flow.sellingWallets} selling, net ${fmtUsd(smart.flow.netUsd)} in the fetched window.`);
  if (smart.status === "ok" && smart.flow?.activeWallets === 0)
    negative.push(`No qualified cohort wallet traded this token in the fetched window (${smart.qualifiedWallets} qualified wallets tracked).`);
  const ext = extensionPctOf(p);
  if (ext !== null && ext >= 100) negative.push(`Price is already extended: largest h1/h6/h24 run-up +${fmtPct(ext)}.`);
  if (ext !== null && ext <= 25 && ext >= -30 && anomaly.status === "ok" && anomaly.ratio >= 1.5)
    positive.push(`Activity rose while the largest h1/h6/h24 run-up is still ${fmtPct(ext)} — the observed order, nothing more.`);
  for (const f of risk.flags) negative.push(`${f.label}: ${f.evidence}`);
  for (const c of [...earlyCs, ...smart.components])
    if (c.status !== "ok") unknown.push(`${c.label}: ${c.explanation}`);
  for (const label of risk.unknown)
    if (!unknown.some((u) => u.startsWith(`${label}:`))) unknown.push(`${label}: not checked with the data available.`);
  if (orientation.inverted && !unknown.some((u) => /quote token/i.test(u))) unknown.push(BASE_FIELDS_NOTE);
  if (!unknown.length) unknown.push("Who controls these addresses, and anything outside the fetched windows.");

  const strongest = [...alpha.components].filter((c) => c.status === "ok")
    .sort((a, b) => b.points / b.max - a.points / a.max)[0];
  const conclusion =
    `Alpha ${alpha.score}/100 is an evidence score with missing data at 0, not a probability of profit. ` +
    (strongest ? `Strongest support: ${strongest.label.toLowerCase()} (${strongest.points}/${strongest.max}). ` : "No alpha component had usable data. ") +
    `Risk ${risk.score}/100 (${risk.level})` +
    (risk.triggeredGates.length ? `, with hard gate(s) triggered: ${risk.triggeredGates.join(", ")} — gates are not offset by momentum. ` : ", no hard gate triggered among the checks that could run. ") +
    `Data confidence ${confidence.score}/100 reflects completeness, freshness and sample size only. ` +
    `This report describes observed activity; it makes no recommendation.`;

  return {
    early, momentum, smartMoney: smart, risk, alpha, confidence,
    report: {
      headline: `${symbol}: alpha ${alpha.score}/100, risk ${risk.score}/100 (${risk.level}), data confidence ${confidence.score}/100`,
      positive, negative, unknown, conclusion,
    },
    evidence: [
      ...early.evidence,
      ...smart.evidence,
      // anomaly + buy pressure already appear via the early panel
      ...momentum.components
        .filter((c) => c.status === "ok" && !["volume_anomaly", "buy_pressure_momentum"].includes(c.key))
        .map((c) => `${c.label}: ${c.explanation}`),
      ...risk.components.filter((c) => c.status === "ok").map((c) => `${c.label}: ${c.explanation}`),
    ],
    buyPressureH1: bp.bp ? r2(bp.bp.buyShare) : null,
    volumeAccelerationProxy: (() => { const v = volumeProxy(p, nowMs); return v.ratio === null ? null : r2(v.ratio); })(),
    extensionPct: r2(ext),
    poolAgeHours: r2(poolAgeHours(p, nowMs)),
    facts: { holderCount: facts.holderCount, top10Pct: facts.top10Pct, top1Pct: facts.top1Pct,
      developerPct: facts.developerPct, mintAuthority: facts.mintAuthority, freezeAuthority: facts.freezeAuthority },
    holders, liquidityFlow: events, orientation,
  };
}
