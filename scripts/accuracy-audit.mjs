#!/usr/bin/env node
// accuracy-audit.mjs — INDEPENDENT recomputation audit (12 Dec 2026).
//
// The reference calculations below are written from the documented
// methodology (weights, ramps, gates) and do NOT call the helpers in
// lib/analytics.mjs to produce an expected value; the app code is only
// called for the ACTUAL value. "Accuracy" here means: displayed numbers
// match the inputs and the stated formulas. It does not mean the provider
// data is true, and nothing here predicts price.
//
//   node scripts/accuracy-audit.mjs
//       1,200 distinct seeded full scenarios (scanner + detail + wallet PnL
//       each), directed boundary cases, and the real public/app.js
//       sort/filter/formatter code exercised in a VM with DOM stubs.
//   node scripts/accuracy-audit.mjs --scanner=live.json --snapshot=data/snapshot.json
//       additionally recompute every live scanner pool from its raw fields,
//       and check UI sort order / the >= $500k liquidity filter.
//   node scripts/accuracy-audit.mjs --detail=kmno.json [--detail=ray.json]
//       additionally recompute a fetched token detail and check that the
//       HTML public/app.js renders carries the API numbers.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { analyzeDetail, screenPool, walletStats, qualifyWallet,
         ohlcvAnomaly, tradeFlow, holderGrowth } from "../lib/analytics.mjs";
import { normalizeTrades } from "../lib/coingecko.mjs";

// ------------------------------------------------------------------ harness
let checks = 0;
const failures = [];
function ok(cond, label, detail = "") {
  checks++;
  if (!cond && failures.length < 60) failures.push(`${label} ${detail}`.trim());
  else if (!cond) failures.count = (failures.count ?? 60) + 1;
  return cond;
}
const eq = (a, e, label) => ok(a === e || (a == null && e == null), label, `actual=${JSON.stringify(a)} expected=${JSON.stringify(e)}`);
// Points/scores are rounded to 2dp in the app; a different summation order in
// the reference may sit one cent away at an exact .005 boundary, never more.
function near(a, e, label, tol = 0.011) {
  if (a == null || e == null) return eq(a ?? null, e ?? null, label);
  return ok(Number.isFinite(a) && Math.abs(a - e) <= tol, label, `actual=${a} expected=${e} tol=${tol}`);
}
const nearTight = (a, e, label) =>
  a == null || e == null ? eq(a ?? null, e ?? null, label)
    : ok(Number.isFinite(a) && Math.abs(a - e) <= 1e-6 + Math.abs(e) * 1e-9, label, `actual=${a} expected=${e}`);
function finiteDeep(v, label, seen = new Set()) {
  if (typeof v === "number") return ok(Number.isFinite(v), `${label}: finite`, String(v));
  if (!v || typeof v !== "object" || seen.has(v)) return;
  seen.add(v);
  for (const x of Object.values(v)) finiteDeep(x, label, seen);
}

// ------------------------------------------------- reference primitives
// (from the methodology text, not imported)
const N = (v) => typeof v === "number" && Number.isFinite(v) ? v
  : typeof v === "string" && /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(v.trim()) ? Number(v) : null;
const clamp01 = (x) => Number.isNaN(x) ? 0 : Math.min(1, Math.max(0, x));
const ramp = (x, lo, hi) => clamp01((x - lo) / (hi - lo));
const logRamp = (x, lo, hi) => x == null || x <= 0 ? 0
  : clamp01((Math.log10(x) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)));
const R2 = (x) => x == null || !Number.isFinite(x) ? null : Math.abs(x) >= 1e12 ? x : Math.round(x * 100) / 100;
const R6 = (x) => x == null || !Number.isFinite(x) ? null : Math.abs(x) >= 1e12 ? x : Math.round(x * 1e6) / 1e6;
const usd = (v) => { const n = N(v); return n !== null && n >= 0 && n <= 1e15 ? n : null; };
const signed = (v) => { const n = N(v); return n !== null && Math.abs(n) <= 1e15 ? n : null; };
const cnt = (v) => { const n = N(v); return n !== null && n >= 0 && n <= 1e12 ? Math.floor(n) : null; };
const sharePct = (n) => n == null || n < 0 ? null : Math.min(100, n);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
function timeMs(v) {
  const n = N(v);
  if (n !== null) return n <= 0 ? null : n < 1e11 ? n * 1000 : n;
  if (typeof v === "string" && v.trim()) { const t = Date.parse(v); return Number.isFinite(t) ? t : null; }
  return null;
}
function refMedian(xs) {
  const a = xs.filter((x) => x !== null).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : a[m - 1] / 2 + a[m] / 2;
}
// A reference component: missing/insufficient always 0 points, never rescaled.
const C = (key, max, points, status = "ok", value = null) => ({
  key, max, status, value,
  points: status === "ok" ? R2(Math.min(max, Math.max(0, points ?? 0))) : 0,
});
const totalOf = (cs) => R2(Math.min(100, Math.max(0, cs.reduce((s, c) => s + c.points, 0))));

// ------------------------------------------------------ reference: pool
const vol = (p, w) => usd(p?.volumeUsd?.[w]);
const pctWin = (p, w) => { const n = N(p?.priceChangePct?.[w]); return n !== null && n >= -100 ? n : null; };
const reserveOf = (p) => usd(p?.reserveUsd);
function ageHours(p, now) {
  const t = timeMs(p?.poolCreatedAt);
  if (t === null || t - now > 300_000) return null;
  return Math.max(0, (now - t) / 3_600_000);
}
const priceWins = (p) => ["h1", "h6", "h24"].map((w) => pctWin(p, w)).filter((x) => x !== null);
const extOf = (p) => priceWins(p).length ? Math.max(...priceWins(p)) : null;
const worstOf = (p) => priceWins(p).length ? Math.min(...priceWins(p)) : null;
function extensionFraction(p) {
  const ext = extOf(p), worst = worstOf(p);
  if (ext === null) return null;
  return Math.min(ext > 25 ? clamp01(1 - (ext - 25) / 175) : 1,
                  worst !== null && worst < -30 ? clamp01(1 - (-30 - worst) / 50) : 1);
}
function refVolumeProxy(p, now) {
  const h1 = vol(p, "h1");
  if (h1 === null) return { ratio: null, status: "missing" };
  const age = ageHours(p, now);
  if (age !== null && age < 1.5) return { ratio: null, status: "insufficient" };
  for (const [w, hours] of [["h24", 24], ["h6", 6]]) {
    const t = vol(p, w);
    const prior = age === null ? hours - 1 : Math.min(hours - 1, age - 1);
    if (t !== null && t > h1 && prior >= 0.5) {
      const base = (t - h1) / prior; // last hour excluded from its own baseline
      if (base > 0) return { ratio: h1 / base, status: "ok" };
    }
  }
  return { ratio: null, status: "insufficient" };
}
function refBuyPressure(p) {
  const t = isObj(p?.transactions?.h1) ? p.transactions.h1 : null;
  if (!t) return null;
  const buys = cnt(t.buys), sells = cnt(t.sells);
  if (buys === null || sells === null || buys + sells <= 0) return null;
  const buyers = cnt(t.buyers), sellers = cnt(t.sellers);
  return { buys, sells, buyers, sellers, total: buys + sells, buyShare: buys / (buys + sells),
    buyerShare: buyers !== null && sellers !== null && buyers + sellers > 0 ? buyers / (buyers + sellers) : null };
}
function refBuyPressureComp(p, max, key = "buy_pressure") {
  if (p?.baseTokenFieldsUnavailable === true) return { c: C(key, max, 0, "missing"), bp: null };
  const bp = refBuyPressure(p);
  if (!bp) return { c: C(key, max, 0, "missing"), bp: null };
  if (bp.total < 10) return { c: C(key, max, 0, "insufficient"), bp };
  const pts = 0.7 * max * ramp(bp.buyShare, 0.35, 0.75)
    + (bp.buyerShare === null ? 0 : 0.3 * max * ramp(bp.buyerShare, 0.35, 0.75));
  return { c: C(key, max, pts, "ok", R2(bp.buyShare * 100)), bp };
}
function refMultiWindow(p, max) {
  const parts = [["h1", 0.4, 20], ["h6", 0.35, 40], ["h24", 0.25, 80]];
  const seen = parts.map(([w]) => pctWin(p, w));
  if (seen.every((x) => x === null)) return C("multi_window_momentum", max, 0, "missing");
  let pts = 0;
  parts.forEach(([, share, full], i) => { if (seen[i] !== null) pts += share * max * ramp(seen[i], 0, full); });
  return C("multi_window_momentum", max, pts, "ok", seen[0]);
}
function refTurnover(p, max) {
  const h1 = vol(p, "h1"), r = reserveOf(p);
  if (h1 === null || r === null || r <= 0) return C("volume_reserve", max, 0, "missing");
  return C("volume_reserve", max, max * ramp(h1 / r, 0, 0.25), "ok", R2((h1 / r) * 100));
}
function refExtension(p, max, key) {
  const ext = extOf(p);
  if (ext === null) return C(key, max, 0, "missing");
  return C(key, max, max * extensionFraction(p), "ok", R2(ext));
}
function refLiquidityQuality(p, max) {
  const r = reserveOf(p);
  if (r === null) return C("liquidity_quality", max, 0, "missing");
  return C("liquidity_quality", max, max * logRamp(r, 5_000, 250_000), "ok", r);
}
function refOrient(pool, mint) {
  const p = isObj(pool) ? pool : {};
  const base = p.base?.mint ?? null;
  const selected = mint ?? p.selectedMint ?? null;
  const inverted = p.inverted === true || (selected && base && selected !== base);
  if (!inverted) return { pool: p, inverted: false };
  // Base-only fields are blanked, not scored under the quote token's name.
  return { inverted: true, pool: { ...p, priceUsd: null, fdvUsd: null, marketCapUsd: null,
    priceChangePct: {}, transactions: {}, baseTokenFieldsUnavailable: true } };
}
function refCore(p, max) {
  const fields = [N(p?.priceUsd) > 0 ? N(p.priceUsd) : null, reserveOf(p), usd(p?.fdvUsd),
    timeMs(p?.poolCreatedAt), vol(p, "h1"), vol(p, "h24"),
    isObj(p?.transactions?.h1) ? 1 : null, extOf(p)];
  const n = fields.filter((v) => v !== null).length;
  return n ? C("pool_core", max, (n / 8) * max, "ok", n) : C("pool_core", max, 0, "missing");
}

// ------------------------------------------------ reference: OHLCV/trades
function refAnomaly(candles) {
  const base = { status: "missing", ratio: null, currentVolumeUsd: null,
    baselineMedianVolumeUsd: null, baselineCandles: 0, currentCandles: 0,
    priceChangePct: null, robustZ: null };
  if (!Array.isArray(candles)) return base;
  let cs = candles.filter(isObj).map((c) => ({ t: timeMs(c.t), o: N(c.o), h: N(c.h),
    l: N(c.l), c: N(c.c), v: usd(c.v) })).filter((c) => c.v !== null);
  if (cs.some((c) => c.t !== null)) { // dedupe exact, drop conflicting times
    const by = new Map();
    for (const c of cs) {
      if (c.t === null) continue;
      const s = by.get(c.t);
      if (s === undefined) by.set(c.t, c);
      else if (s !== null && JSON.stringify(s) !== JSON.stringify(c)) by.set(c.t, null);
    }
    cs = [...by.values()].filter(Boolean).sort((a, b) => a.t - b.t);
  }
  if (!cs.length) return base;
  const current = cs.at(-1), prior = cs.slice(0, -1);
  const out = { ...base, currentVolumeUsd: R2(current.v), baselineCandles: prior.length, currentCandles: 1 };
  if (prior.length < 6) return { ...out, status: "insufficient" };
  const med = refMedian(prior.map((c) => c.v));
  out.baselineMedianVolumeUsd = R2(med);
  if (med === null || med <= 0) return { ...out, status: "insufficient" };
  const mad = refMedian(prior.map((c) => Math.abs(c.v - med)));
  const open = current.o ?? prior.at(-1).c;
  return { ...out, status: "ok", ratio: R6(current.v / med),
    robustZ: mad ? R6((0.6745 * (current.v - med)) / mad) : null,
    priceChangePct: open !== null && open > 0 && current.c !== null && current.c >= 0
      ? R2(((current.c - open) / open) * 100) : null };
}
function refFlow(trades, onlyWallets = null) {
  const empty = { status: "missing", trades: 0, invalidTrades: 0, buys: 0, sells: 0,
    buyUsd: 0, sellUsd: 0, netUsd: 0, totalUsd: 0, netFlowRatio: null, buyShareUsd: null,
    activeWallets: 0, buyingWallets: 0, sellingWallets: 0, roundTripWallets: 0,
    largestWalletShare: null, largestTradeShare: null, roundTripVolumeShare: null,
    repeatedSizeShare: null };
  if (!Array.isArray(trades)) return empty;
  let invalid = 0;
  const ts = [], seen = new Set();
  for (const t of trades) {
    const kind = t?.kind === "buy" || t?.kind === "sell" ? t.kind : null;
    const volumeUsd = usd(t?.volumeUsd);
    if (!isObj(t) || !kind || volumeUsd === null) { invalid++; continue; }
    const row = { at: timeMs(t.at), kind, volumeUsd,
      wallet: typeof t.wallet === "string" && t.wallet.trim() ? t.wallet.trim() : null,
      txHash: typeof t.txHash === "string" && t.txHash.trim() ? t.txHash.trim() : null };
    if (onlyWallets && (!row.wallet || !onlyWallets.has(row.wallet))) continue;
    if (row.txHash) {
      const id = JSON.stringify(row);
      if (seen.has(id)) continue;
      seen.add(id);
    }
    ts.push(row);
  }
  if (!ts.length) return { ...empty, status: "insufficient", invalidTrades: invalid };
  const byWallet = new Map(), sizes = new Map();
  let buyUsd = 0, sellUsd = 0, buys = 0, sells = 0, largest = 0;
  for (const t of ts) {
    if (t.kind === "buy") { buyUsd += t.volumeUsd; buys++; } else { sellUsd += t.volumeUsd; sells++; }
    largest = Math.max(largest, t.volumeUsd);
    sizes.set(Math.round(t.volumeUsd), (sizes.get(Math.round(t.volumeUsd)) ?? 0) + 1);
    if (t.wallet) {
      const w = byWallet.get(t.wallet) ?? { buy: 0, sell: 0 };
      w[t.kind] += t.volumeUsd; byWallet.set(t.wallet, w);
    }
  }
  const total = buyUsd + sellUsd, ws = [...byWallet.values()];
  const rt = ws.filter((w) => w.buy > 0 && w.sell > 0);
  return { status: total > 0 ? "ok" : "insufficient", trades: ts.length, invalidTrades: invalid,
    buys, sells, buyUsd: R2(buyUsd), sellUsd: R2(sellUsd), netUsd: R2(buyUsd - sellUsd),
    totalUsd: R2(total), netFlowRatio: total > 0 ? R6((buyUsd - sellUsd) / total) : null,
    buyShareUsd: total > 0 ? R6(buyUsd / total) : null, activeWallets: byWallet.size,
    buyingWallets: ws.filter((w) => w.buy > 0).length,
    sellingWallets: ws.filter((w) => w.sell > 0).length, roundTripWallets: rt.length,
    largestWalletShare: total > 0 && ws.length ? R6(Math.max(...ws.map((w) => w.buy + w.sell)) / total) : null,
    largestTradeShare: total > 0 ? R6(largest / total) : null,
    roundTripVolumeShare: total > 0 ? R6(rt.reduce((s, w) => s + w.buy + w.sell, 0) / total) : null,
    repeatedSizeShare: R6(Math.max(0, ...sizes.values()) / ts.length) };
}
function refIndicators(flow, p) {
  const out = [];
  if (!flow || flow.status !== "ok" || flow.trades < 10) return out;
  if (flow.largestWalletShare !== null && flow.largestWalletShare >= 0.4) out.push(["wallet_dominance", "high"]);
  if (flow.roundTripVolumeShare !== null && flow.roundTripVolumeShare >= 0.3) out.push(["round_trip_wallets", "medium"]);
  if (flow.buys >= 20 && flow.buyingWallets > 0 && flow.buyingWallets / flow.buys < 0.3) out.push(["few_unique_buyers", "medium"]);
  if (flow.repeatedSizeShare !== null && flow.repeatedSizeShare >= 0.3 && flow.trades >= 20) out.push(["repeated_trade_size", "low"]);
  const r = reserveOf(p), h1 = vol(p, "h1");
  if (r !== null && r > 0 && h1 !== null && h1 / r >= 1) out.push(["turnover_exceeds_reserve", "medium"]);
  return out;
}
function refHolders(chart) {
  const base = { status: "missing", points: 0, first: null, latest: null, change: null, changePct: null };
  if (!Array.isArray(chart)) return base;
  let pts = chart.filter(isObj).map((p) => ({ t: timeMs(p.t ?? p.at),
    holders: cnt(p.holders ?? p.count) })).filter((p) => p.holders !== null);
  const usable = pts.length;
  if (pts.some((p) => p.t !== null)) {
    const by = new Map();
    for (const p of pts) {
      if (p.t === null) continue;
      const s = by.get(p.t);
      if (s === undefined) by.set(p.t, p);
      else if (s !== null && JSON.stringify(s) !== JSON.stringify(p)) by.set(p.t, null);
    }
    pts = [...by.values()].filter(Boolean).sort((a, b) => a.t - b.t);
  }
  if (!pts.length) return usable ? { ...base, status: "insufficient" } : base;
  const first = pts[0], latest = pts.at(-1);
  const out = { ...base, points: pts.length, first: first.holders, latest: latest.holders };
  if (pts.length < 2 || (first.t !== null && first.t === latest.t)) return { ...out, status: "insufficient" };
  return { ...out, status: "ok", change: latest.holders - first.holders,
    changePct: first.holders > 0 ? R2(((latest.holders - first.holders) / first.holders) * 100) : null };
}

// ------------------------------------------------- reference: risk inputs
function refAuthority(o, key) {
  if (!has(o, key)) return null;
  const v = o[key];
  if (v === null || v === false) return false;
  if (v === true) return true;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (!s || ["unknown", "n/a", "na", "null", "?", "not supported"].includes(s)) return null;
    return ["no", "none", "revoked", "renounced", "false", "0", "not set"].includes(s) ? false : true;
  }
  return null;
}
function refFacts(infoIn, topHolders, mintRpc) {
  const info = isObj(infoIn) && !["unavailable", "unsupported", "error"].includes(infoIn.status) ? infoIn : null;
  const rpc = isObj(mintRpc) ? mintRpc : null;
  const rpcInfo = rpc?.exists === false ? null : rpc;
  const holderCount = cnt(info?.holderCount) ?? cnt(info?.holders?.count);
  let top10Pct = sharePct(N(info?.top10Pct));
  const byAddr = new Map();
  (Array.isArray(topHolders) ? topHolders : []).filter(isObj).forEach((h, i) => {
    const value = sharePct(N(h.pct ?? h.percentage));
    if (value === null) return;
    const key = typeof h.address === "string" && h.address.trim() ? h.address.trim() : `#${i}`;
    byAddr.set(key, Math.max(byAddr.get(key) ?? 0, value));
  });
  const rows = [...byAddr.values()].sort((a, b) => b - a);
  if (top10Pct === null && rows.length && (rows.length >= 10 || (holderCount !== null && holderCount <= rows.length)))
    top10Pct = sharePct(rows.slice(0, 10).reduce((s, x) => s + x, 0));
  const metaKeys = ["websites", "website", "socials", "social", "twitter", "telegram", "discord", "links"];
  const seen = metaKeys.filter((k) => has(info, k));
  const texty = (x) => typeof x === "string" && x.trim();
  const present = seen.some((k) => texty(info[k])
    || (Array.isArray(info[k]) && info[k].some((x) => texty(x) || (isObj(x) && Object.values(x).some(texty))))
    || (isObj(info[k]) && Object.values(info[k]).some(texty)));
  return { info, holderCount,
    top10Pct: top10Pct === null ? null : R6(top10Pct),
    top1Pct: rows.length ? R6(rows[0]) : sharePct(N(info?.top1Pct)),
    developerPct: sharePct(N(info?.developerPct)),
    mintAuthority: refAuthority(rpcInfo, "mintAuthority") ?? refAuthority(info, "mintAuthority"),
    freezeAuthority: refAuthority(rpcInfo, "freezeAuthority") ?? refAuthority(info, "freezeAuthority"),
    metadata: seen.length ? present : null };
}
function refLiquidity(events) {
  if (!Array.isArray(events)) return null; // null/unsupported is UNKNOWN, not "none"
  let added = 0, removed = 0, count = 0;
  const seen = new Set();
  for (const e of events) {
    if (!isObj(e)) continue;
    const kind = String(e.kind ?? "").toLowerCase();
    const amount = signed(e.volumeUsd ?? e.amountUsd);
    const isRemove = /remove|withdraw|burn/.test(kind), isAdd = /add|deposit|mint|create/.test(kind);
    if (amount === null || isRemove === isAdd) continue;
    if (typeof e.txHash === "string" && e.txHash.trim()) {
      const id = JSON.stringify([e.txHash.trim(), kind, amount, e.at ?? null]);
      if (seen.has(id)) continue;
      seen.add(id);
    }
    if (isRemove) removed += Math.abs(amount); else added += Math.abs(amount);
    count++;
  }
  if (events.length && !count) return null;
  return { addedUsd: R2(added), removedUsd: R2(removed), netUsd: R2(added - removed), events: count };
}
function refRisk({ pool: p, facts, events, flow, indicators, now }) {
  const r = reserveOf(p), age = ageHours(p, now), cs = [];
  cs.push(r === null ? C("thin_liquidity", 20, 0, "missing")
    : C("thin_liquidity", 20, 20 * (1 - logRamp(r, 2_000, 200_000)), "ok", r));
  cs.push(facts.top10Pct === null ? C("concentration", 20, 0, "missing")
    : C("concentration", 20, 14 * ramp(facts.top10Pct, 20, 80)
        + (facts.top1Pct === null ? 0 : 6 * ramp(facts.top1Pct, 5, 30)), "ok", facts.top10Pct));
  const { mintAuthority: mint, freezeAuthority: freeze } = facts;
  cs.push(mint === null && freeze === null ? C("authorities", 15, 0, "missing")
    : C("authorities", 15, (mint ? 7 : 0) + (freeze ? 8 : 0), "ok", (mint ? 1 : 0) + (freeze ? 1 : 0)));
  cs.push(facts.developerPct === null ? C("developer_holding", 10, 0, "missing")
    : C("developer_holding", 10, 10 * ramp(facts.developerPct, 2, 30), "ok", facts.developerPct));
  cs.push(age === null ? C("pool_age", 10, 0, "missing")
    : C("pool_age", 10, 10 * (1 - logRamp(age, 1, 720)), "ok", R2(age)));
  if (!flow || flow.status === "missing") cs.push(C("suspicious_activity", 10, 0, "missing"));
  else if (flow.status !== "ok" || flow.trades < 10) cs.push(C("suspicious_activity", 10, 0, "insufficient"));
  else cs.push(C("suspicious_activity", 10, Math.min(10, indicators.reduce(
    (s, [, sev]) => s + (sev === "high" ? 4 : sev === "medium" ? 3 : 1.5), 0)), "ok", indicators.length));
  if (!events) cs.push(C("liquidity_events", 10, 0, "missing"));
  else {
    const share = r !== null && r > 0 ? events.removedUsd / r : null;
    cs.push(C("liquidity_events", 10, share === null ? (events.removedUsd > 0 ? 5 : 0)
      : 10 * ramp(share, 0, 0.5), "ok", events.removedUsd));
  }
  cs.push(facts.metadata === null ? C("metadata", 5, 0, "missing")
    : C("metadata", 5, facts.metadata ? 0 : 5, "ok", facts.metadata ? 1 : 0));
  const removalShare = events && r !== null && r > 0 ? events.removedUsd / r : null;
  const gates = [
    ["freeze_authority", freeze === true],
    ["thin_reserve", r !== null && r < 10_000],
    ["top10_concentration", facts.top10Pct !== null && facts.top10Pct >= 80],
    ["developer_holding", facts.developerPct !== null && facts.developerPct >= 30],
    ["liquidity_removal", removalShare !== null && removalShare >= 0.25],
  ];
  const score = totalOf(cs), triggered = gates.filter(([, t]) => t).map(([k]) => k);
  return { score, components: cs, triggeredGates: triggered,
    level: score >= 70 ? "severe" : score >= 50 || triggered.length ? "high" : score >= 30 ? "moderate" : "low" };
}

// ------------------------------------------------- reference: smart money
function refSmart(sm, trades, p) {
  const labels = [["cohort_net_flow", 40], ["cohort_breadth", 30],
                  ["cohort_buy_share", 15], ["cohort_quality", 15]];
  if (!isObj(sm) || sm.status !== "ok")
    return { score: 0, status: sm?.status ?? "missing",
      components: labels.map(([k, m]) => C(k, m, 0, "missing")),
      cohortSize: 0, qualifiedWallets: 0, activeWallets: 0, flow: null };
  const byWallet = new Map();
  for (const w of Array.isArray(sm.cohort) ? sm.cohort.filter(isObj) : []) {
    const addr = [w.wallet, w.address].find((x) => typeof x === "string" && x.trim())?.trim();
    if (!addr) continue;
    const s = byWallet.get(addr);
    if (!s) byWallet.set(addr, { ...w, wallet: addr });
    else if (s.qualified !== w.qualified) s.qualified = false;
  }
  const cohort = [...byWallet.values()];
  const qualified = cohort.filter((w) => w.qualified === true);
  const reconcile = (raw) => {
    const q = qualified.length;
    const buyUsd = q ? usd(raw.buyUsd) ?? 0 : 0, sellUsd = q ? usd(raw.sellUsd) ?? 0 : 0;
    const side = (v, d) => d > 0 ? Math.min(q, Math.max(1, cnt(v) || 1)) : 0;
    const buyingWallets = side(raw.buyingWallets, buyUsd);
    const sellingWallets = side(raw.sellingWallets, sellUsd);
    const activeWallets = buyingWallets + sellingWallets === 0 ? 0
      : Math.min(Math.min(q, buyingWallets + sellingWallets),
          Math.max(1, Math.max(cnt(raw.activeWallets) ?? 0, buyingWallets, sellingWallets)));
    return { netUsd: R2(buyUsd - sellUsd), buyUsd: R2(buyUsd), sellUsd: R2(sellUsd),
      activeWallets, buyingWallets, sellingWallets };
  };
  let flow = isObj(sm.flow) ? reconcile(sm.flow) : null;
  if (!flow && qualified.length && trades)
    flow = reconcile(refFlow(trades, new Set(qualified.map((w) => w.wallet))));
  flow ??= { netUsd: 0, buyUsd: 0, sellUsd: 0, activeWallets: 0, buyingWallets: 0, sellingWallets: 0 };
  const total = flow.buyUsd + flow.sellUsd, r = reserveOf(p);
  const target = r ? Math.max(r * 0.02, 1_000) : 5_000;
  const active = flow.activeWallets > 0 ? qualified.filter((w) =>
    (cnt(w.currentBuys) ?? 0) > 0 || (cnt(w.currentSells) ?? 0) > 0 || (signed(w.currentFlowUsd) ?? 0) !== 0) : [];
  const winRates = active.map((w) => { const x = N(w.tokenWinRate);
    return x === null || x < 0 || x > 100 ? null : x > 1 ? x / 100 : x; }).filter((x) => x !== null);
  const avg = winRates.length ? winRates.reduce((s, x) => s + x, 0) / winRates.length : null;
  const cs = [
    C("cohort_net_flow", 40, 40 * clamp01(flow.netUsd / target), "ok", flow.netUsd),
    C("cohort_breadth", 30, 30 * clamp01(flow.buyingWallets / 5)
      * (flow.buyingWallets + flow.sellingWallets
        ? flow.buyingWallets / (flow.buyingWallets + flow.sellingWallets) : 0), "ok", flow.buyingWallets),
    total > 0 ? C("cohort_buy_share", 15, 15 * ramp(flow.buyUsd / total, 0.5, 0.9), "ok", R2((flow.buyUsd / total) * 100))
      : C("cohort_buy_share", 15, 0, "insufficient"),
    winRates.length ? C("cohort_quality", 15, 15 * ramp(avg, 0.3, 0.7), "ok", R2(avg * 100))
      : C("cohort_quality", 15, 0, "insufficient"),
  ];
  return { score: totalOf(cs), status: "ok", components: cs, flow,
    cohortSize: cohort.length, qualifiedWallets: qualified.length, activeWallets: flow.activeWallets };
}
function refAlpha(early, smart, momentum, p) {
  // Documented weights: 30 / 25 / 25 / 10 / 10, missing = 0, no renormalizing.
  const scaled = (key, max, score, isOk) =>
    isOk ? C(key, max, (score / 100) * max, "ok", score) : C(key, max, 0, "missing");
  const cs = [
    scaled("early_accumulation", 30, early.score, early.components.some((c) => c.status === "ok")),
    scaled("smart_money", 25, smart.score, smart.status === "ok"),
    scaled("volume_momentum", 25, momentum.score, momentum.components.some((c) => c.status === "ok")),
    refLiquidityQuality(p, 10),
    refExtension(p, 10, "price_extension_discipline"),
  ];
  return { score: totalOf(cs), components: cs };
}

// ------------------------------------------------- reference: whole panels
function refScreen(pool, now) {
  const { pool: p, inverted } = refOrient(pool, null);
  const proxy = refVolumeProxy(p, now), bp = refBuyPressureComp(p, 20);
  const earlyCs = [
    proxy.ratio === null ? C("volume_acceleration", 25, 0, proxy.status)
      : C("volume_acceleration", 25, 25 * ramp(proxy.ratio, 1, 4), "ok", R2(proxy.ratio)),
    bp.c, C("net_trade_flow", 20, 0, "missing"), C("holder_growth", 20, 0, "missing"),
    refExtension(p, 15, "price_extension")];
  const early = { score: totalOf(earlyCs), components: earlyCs };
  const momCs = [C("volume_anomaly", 35, 0, "missing"), refMultiWindow(p, 25),
    refBuyPressureComp(p, 20, "buy_pressure_momentum").c, refTurnover(p, 20)];
  const momentum = { score: totalOf(momCs), components: momCs };
  const smart = { score: 0, status: "missing", components: [] };
  const risk = refRisk({ pool: p, facts: refFacts(null, null, null), events: null,
    flow: null, indicators: [], now });
  const ws = ["m5", "m15", "m30", "h1", "h6", "h24"].filter((w) => vol(p, w) !== null);
  const confCs = [refCore(p, 25),
    ws.length ? C("pool_windows", 20, (ws.length / 6) * 20, "ok", ws.length) : C("pool_windows", 20, 0, "missing"),
    C("ohlcv", 15, 0, "missing"), C("trades", 15, 0, "missing"), C("holders", 10, 0, "missing"),
    C("smart_money", 10, 0, "missing"), C("authorities", 5, 0, "missing")];
  return { early, momentum, smartMoney: smart, risk, alpha: refAlpha(early, smart, momentum, p),
    confidence: { score: totalOf(confCs), components: confCs },
    buyPressureH1: bp.bp ? R2(bp.bp.buyShare) : null,
    volumeAccelerationProxy: proxy.ratio === null ? null : R2(proxy.ratio),
    extensionPct: R2(extOf(p)), poolAgeHours: R2(ageHours(p, now)), inverted };
}
function refDetail(input) {
  const { pool: p, inverted } = refOrient(input.pool, input.mint ?? null);
  const now = input.nowMs;
  const anomaly = refAnomaly(input.ohlcv), flow = refFlow(input.trades);
  const holders = refHolders(input.holdersChart);
  const facts = refFacts(input.tokenInfo, input.topHolders, input.mintRpc);
  const events = refLiquidity(input.liquidityEvents);
  const indicators = refIndicators(flow, p), bp = refBuyPressureComp(p, 20);
  const anomalyComp = (max, key) => anomaly.status === "ok"
    ? C(key, max, max * ramp(anomaly.ratio, 1, 4), "ok", anomaly.ratio)
    : C(key, max, 0, anomaly.status === "insufficient" ? "insufficient" : "missing");
  const earlyCs = [anomalyComp(25, "volume_baseline"), bp.c,
    flow.status === "missing" ? C("net_trade_flow", 20, 0, "missing")
      : flow.status !== "ok" || flow.trades < 5 ? C("net_trade_flow", 20, 0, "insufficient")
      : C("net_trade_flow", 20, 20 * ramp(flow.netFlowRatio ?? 0, 0, 0.4), "ok", flow.netUsd),
    holders.status !== "ok" || holders.changePct === null
      ? C("holder_growth", 20, 0, holders.status === "insufficient" || holders.status === "ok" ? "insufficient" : "missing")
      : C("holder_growth", 20, 20 * (0.7 * ramp(holders.changePct, 0, 25)
          + 0.3 * ramp(holders.change, 0, 100)), "ok", holders.changePct),
    refExtension(p, 15, "price_extension")];
  const early = { score: totalOf(earlyCs), components: earlyCs };
  const momCs = [anomalyComp(35, "volume_anomaly"), refMultiWindow(p, 25),
    refBuyPressureComp(p, 20, "buy_pressure_momentum").c, refTurnover(p, 20)];
  const momentum = { score: totalOf(momCs), components: momCs };
  const smart = refSmart(input.smartMoney, input.trades, p);
  const risk = refRisk({ pool: p, facts, events, flow, indicators, now });
  const fetched = timeMs(input.fetchedAt);
  const ageMin = fetched === null || fetched - now > 300_000 ? null : Math.max(0, (now - fetched) / 60_000);
  const candles = anomaly.baselineCandles + anomaly.currentCandles;
  const th = [!!facts.info, facts.holderCount !== null, facts.top10Pct !== null,
              holders.status === "ok"].filter(Boolean).length;
  const rs = [facts.mintAuthority !== null, facts.freezeAuthority !== null,
              !!events, facts.developerPct !== null].filter(Boolean).length;
  const confCs = [refCore(p, 15),
    candles ? C("ohlcv_sample", 15, 15 * clamp01(candles / 24), "ok", candles) : C("ohlcv_sample", 15, 0, "missing"),
    flow.status === "ok" ? C("trades_sample", 15, 15 * clamp01(flow.trades / 50), "ok", flow.trades)
      : C("trades_sample", 15, 0, flow.status === "insufficient" ? "insufficient" : "missing"),
    th ? C("token_holders", 15, (th / 4) * 15, "ok", th) : C("token_holders", 15, 0, "missing"),
    smart.status === "ok"
      ? C("smart_money", 10, smart.cohortSize ? 2 + 8 * clamp01(smart.qualifiedWallets / 10) : 0, "ok", smart.qualifiedWallets)
      : C("smart_money", 10, 0, "missing"),
    rs ? C("risk_sources", 10, (rs / 4) * 10, "ok", rs) : C("risk_sources", 10, 0, "missing"),
    ageMin === null ? C("freshness", 20, 0, "missing")
      : C("freshness", 20, 20 * (ageMin <= 60 ? 1 : clamp01(1 - (ageMin - 60) / (7 * 24 * 60 - 60))), "ok", R2(ageMin))];
  const proxy = refVolumeProxy(p, now);
  return { early, momentum, smartMoney: smart, risk, alpha: refAlpha(early, smart, momentum, p),
    confidence: { score: totalOf(confCs), components: confCs },
    anomaly, flow, holders, facts, events, indicators,
    buyPressureH1: bp.bp ? R2(bp.bp.buyShare) : null,
    volumeAccelerationProxy: proxy.ratio === null ? null : R2(proxy.ratio),
    extensionPct: R2(extOf(p)), poolAgeHours: R2(ageHours(p, now)), inverted };
}

// ------------------------------------------------- reference: wallet PnL
function refWallet(pnl) {
  const rows = (Array.isArray(pnl?.token_stats) ? pnl.token_stats : []).filter(isObj).map((t) => ({
    realized: signed(t.realized_pnl_usd), buyCount: cnt(t.total_buy_count),
    sellCount: cnt(t.total_sell_count), boughtUsd: usd(t.total_bought_usd),
    soldUsd: usd(t.total_sold_usd) }));
  const sold = rows.filter((t) => (t.sellCount ?? 0) > 0);
  const wins = sold.filter((t) => t.realized !== null && t.realized > 0);
  const noBuy = (t) => t.buyCount === 0 || t.boughtUsd === 0;
  const known = sold.filter((t) => t.buyCount !== null || t.boughtUsd !== null);
  const pos = wins.reduce((s, t) => s + t.realized, 0);
  const noBuyProfit = wins.filter(noBuy).reduce((s, t) => s + t.realized, 0);
  const sum = (k) => rows.length && rows.every((t) => t[k] !== null)
    ? rows.reduce((s, t) => s + t[k], 0) : null;
  const boughtUsd = sum("boughtUsd"), realized = signed(pnl?.realized_pnl_usd) ?? sum("realized");
  const buyCount = sum("buyCount"), sellCount = sum("sellCount");
  const winRate = sold.length ? wins.length / sold.length : null;
  return { realizedPnlUsd: R2(realized), tokenCount: rows.length, soldTokens: sold.length,
    winningSoldTokens: wins.length, tokenWinRate: winRate === null ? null : R6(winRate),
    tokenWinRatePct: winRate === null ? null : R2(winRate * 100), boughtUsd: R2(boughtUsd),
    soldUsd: R2(sum("soldUsd")),
    returnOnBought: realized !== null && boughtUsd ? R6(realized / boughtUsd) : null,
    buyCount, sellCount,
    tradeCount: buyCount !== null && sellCount !== null ? buyCount + sellCount : null,
    soldWithoutBuys: sold.filter(noBuy).length,
    noBuySoldShare: known.length ? R6(sold.filter(noBuy).length / known.length) : null,
    noBuyProfitUsd: R2(noBuyProfit),
    noBuyProfitShare: pos > 0 ? R6(noBuyProfit / pos) : null,
    profitConcentration: pos > 0 ? R6(Math.max(...wins.map((t) => t.realized)) / pos) : null };
}
function refQualify(s) {
  // The seven documented gates, verbatim thresholds.
  const rate = (v) => v !== null && v >= 0 && v <= 1 ? v : null;
  const perToken = cnt(s.tradeCount) !== null && cnt(s.tokenCount) > 0 ? R2(s.tradeCount / s.tokenCount) : null;
  const checks = {
    sold_tokens: cnt(s.soldTokens) !== null && s.soldTokens >= 5,
    realized_pnl: s.realizedPnlUsd !== null && s.realizedPnlUsd >= 1_000,
    token_win_rate: rate(s.tokenWinRate) !== null && s.tokenWinRate >= 0.3,
    no_buy_profit: rate(s.noBuyProfitShare) !== null && s.noBuyProfitShare <= 0.5,
    no_buy_sold: rate(s.noBuySoldShare) !== null && s.noBuySoldShare <= 0.5,
    profit_concentration: rate(s.profitConcentration) !== null && s.profitConcentration <= 0.9,
    activity: cnt(s.tradeCount) !== null && s.tradeCount <= 10_000 && (perToken === null || perToken <= 200),
  };
  return { checks, qualified: Object.values(checks).every(Boolean) };
}

// ------------------------------------------------------------------ compare
function comparePanel(actual, expected, label, tol = 0.011) {
  near(actual?.score, expected.score, `${label}.score`, tol);
  ok(actual?.score >= 0 && actual?.score <= 100, `${label}.score bounds`, String(actual?.score));
  const acs = actual?.components ?? [];
  eq(acs.length, expected.components.length, `${label}.component count`);
  // The displayed total must be the sum of the displayed components.
  if (acs.length) near(actual.score, totalOf(acs), `${label}.score == sum(displayed components)`, 0.001);
  expected.components.forEach((e, i) => {
    const a = acs[i] ?? {};
    eq(a.key, e.key, `${label}[${i}].key`);
    eq(a.max, e.max, `${label}.${e.key}.max`);
    eq(a.status, e.status, `${label}.${e.key}.status`);
    near(a.points, e.points, `${label}.${e.key}.points`, tol);
    ok(a.points >= 0 && a.points <= e.max, `${label}.${e.key}.points bounds`, String(a.points));
    if (e.status !== "ok") eq(a.points, 0, `${label}.${e.key} missing scores 0`);
    if (typeof e.value === "number" || e.value === null)
      near(a.value ?? null, e.value, `${label}.${e.key}.value`, Math.max(0.011, Math.abs(e.value ?? 0) * 1e-9));
  });
}
function compareScreen(actual, pool, now, label) {
  const e = refScreen(pool, now);
  for (const k of ["early", "momentum", "risk", "alpha", "confidence"])
    comparePanel(actual[k], e[k], `${label}.${k}`);
  eq(actual.smartMoney.score, 0, `${label}.smart scanner 0`);
  eq(actual.risk.level, e.risk.level, `${label}.risk.level`);
  eq(JSON.stringify(actual.risk.triggeredGates), JSON.stringify(e.risk.triggeredGates), `${label}.risk.gates`);
  near(actual.buyPressureH1, e.buyPressureH1, `${label}.buyPressureH1`);
  near(actual.volumeAccelerationProxy, e.volumeAccelerationProxy, `${label}.volumeProxy`);
  near(actual.extensionPct, e.extensionPct, `${label}.extensionPct`);
  near(actual.poolAgeHours, e.poolAgeHours, `${label}.poolAgeHours`);
  eq(actual.orientation.inverted, e.inverted, `${label}.inverted`);
  finiteDeep(actual, label);
  return e;
}
function compareDetail(actual, input, label, tol = 0.011) {
  const e = refDetail(input);
  for (const k of ["early", "momentum", "smartMoney", "risk", "alpha", "confidence"])
    comparePanel(actual[k], e[k], `${label}.${k}`, tol);
  eq(actual.risk.level, e.risk.level, `${label}.risk.level`);
  eq(JSON.stringify(actual.risk.triggeredGates), JSON.stringify(e.risk.triggeredGates), `${label}.risk.gates`);
  eq(JSON.stringify((actual.momentum.suspiciousIndicators ?? []).map((i) => [i.key, i.severity])),
     JSON.stringify(e.indicators), `${label}.indicators`);
  for (const k of ["status", "baselineCandles", "currentCandles"])
    eq(actual.momentum.anomaly[k], e.anomaly[k], `${label}.anomaly.${k}`);
  for (const k of ["ratio", "currentVolumeUsd", "baselineMedianVolumeUsd", "priceChangePct", "robustZ"])
    nearTight(actual.momentum.anomaly[k], e.anomaly[k], `${label}.anomaly.${k}`);
  for (const k of Object.keys(e.flow)) {
    if (typeof e.flow[k] === "string") eq(actual.momentum.tradeFlow[k], e.flow[k], `${label}.flow.${k}`);
    else nearTight(actual.momentum.tradeFlow[k], e.flow[k], `${label}.flow.${k}`);
  }
  // Direction sanity, stated plainly: net = buys - sells.
  near(actual.momentum.tradeFlow.netUsd,
    actual.momentum.tradeFlow.buyUsd - actual.momentum.tradeFlow.sellUsd, `${label}.net=buy-sell`, 0.02);
  for (const k of ["status", "points", "first", "latest", "change"])
    eq(actual.holders[k], e.holders[k], `${label}.holders.${k}`);
  near(actual.holders.changePct, e.holders.changePct, `${label}.holders.changePct`);
  for (const k of ["holderCount", "mintAuthority", "freezeAuthority"])
    eq(actual.facts[k], e.facts[k], `${label}.facts.${k}`);
  for (const k of ["top10Pct", "top1Pct", "developerPct"])
    nearTight(actual.facts[k], e.facts[k], `${label}.facts.${k}`);
  eq(JSON.stringify(actual.liquidityFlow), JSON.stringify(e.events), `${label}.liquidityFlow`);
  eq(actual.smartMoney.cohortSize, e.smartMoney.cohortSize, `${label}.cohortSize`);
  eq(actual.smartMoney.qualifiedWallets, e.smartMoney.qualifiedWallets, `${label}.qualified`);
  if (e.smartMoney.flow) for (const k of Object.keys(e.smartMoney.flow))
    near(actual.smartMoney.flow[k], e.smartMoney.flow[k], `${label}.cohortFlow.${k}`);
  near(actual.buyPressureH1, e.buyPressureH1, `${label}.buyPressureH1`);
  near(actual.volumeAccelerationProxy, e.volumeAccelerationProxy, `${label}.volumeProxy`);
  near(actual.extensionPct, e.extensionPct, `${label}.extensionPct`);
  near(actual.poolAgeHours, e.poolAgeHours, `${label}.poolAgeHours`, Math.max(tol, 0.011));
  eq(actual.orientation.inverted, e.inverted, `${label}.inverted`);
  finiteDeep(actual, label);
  return e;
}

// ------------------------------------------------------------ scenario gen
function mulberry32(seed) {
  return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const NOW = Date.parse("2026-12-12T03:30:00Z");
const BASE = "BaseMint1111111111111111111111111111111111";
const QUOTE = "QuoteMint111111111111111111111111111111111";
function scenario(rng, i) {
  const pick = (xs) => xs[Math.floor(rng() * xs.length)];
  const maybe = (p, v) => rng() < p ? null : (typeof v === "function" ? v() : v);
  const money = () => Math.round(10 ** (2 + rng() * 5) * 100) / 100;
  const ageH = pick([0.3, 0.9, 1.4, 2, 5, 18, 90, 700, 5000]) * (0.7 + rng() * 0.8);
  const h1 = maybe(0.06, money);
  const quoteToken = i % 7 === 3;
  const pool = {
    poolAddress: `Pool${i}`, dexId: pick(["orca", "raydium", "pumpswap"]), dexName: "DEX",
    base: { mint: BASE, symbol: "BASE", name: "Base" },
    quote: { mint: QUOTE, symbol: "QUOT", name: "Quote" },
    ...(quoteToken ? { selectedMint: QUOTE } : {}),
    priceUsd: maybe(0.08, () => 10 ** (rng() * 4 - 4)),
    fdvUsd: maybe(0.1, money), marketCapUsd: maybe(0.5, money),
    reserveUsd: rng() < 0.06 ? null : Math.round((500 + 10 ** (rng() * 6)) * 100) / 100,
    poolCreatedAt: rng() < 0.05 ? null : new Date(NOW - ageH * 3_600_000).toISOString(),
    volumeUsd: {
      m5: maybe(0.15, money), m15: maybe(0.12, money), m30: maybe(0.1, money), h1,
      h6: h1 === null || rng() < 0.1 ? maybe(0.3, money) : Math.round(h1 * (0.6 + rng() * 9) * 100) / 100,
      h24: h1 === null || rng() < 0.08 ? maybe(0.3, money) : Math.round(h1 * (0.8 + rng() * 40) * 100) / 100,
    },
    priceChangePct: Object.fromEntries(["m5", "m15", "m30", "h1", "h6", "h24"].map((w) =>
      [w, rng() < 0.1 ? null : Math.round((rng() < 0.25 ? -(rng() * 96) : rng() * 380 - 35) * 100) / 100])),
    transactions: rng() < 0.08 ? {} : { h1: (() => {
      const small = rng() < 0.15;
      const buys = Math.floor(rng() * (small ? 6 : 400)), sells = Math.floor(rng() * (small ? 5 : 400));
      return { buys, sells,
        buyers: rng() < 0.15 ? null : Math.floor(rng() * (buys + 2)),
        sellers: rng() < 0.15 ? null : Math.floor(rng() * (sells + 2)) };
    })() },
  };
  const nCandles = pick([0, 2, 6, 7, 8, 14, 24, 40]);
  const ohlcv = Array.from({ length: nCandles }, (_, j) => {
    const price = 0.01 + rng() * 5;
    return { t: NOW - (nCandles - j) * 900_000, o: price, h: price * 1.05, l: price * 0.95,
      c: price * (0.8 + rng() * 0.5),
      v: rng() < 0.08 ? 0 : Math.round(money() * (j === nCandles - 1 ? pick([0.2, 1, 3, 9]) : 1) * 100) / 100 };
  });
  const nTrades = pick([0, 3, 6, 9, 14, 25, 45]);
  const dominant = rng() < 0.2, repeated = rng() < 0.2;
  const trades = Array.from({ length: nTrades }, (_, j) => ({
    at: new Date(NOW - j * 60_000).toISOString(),
    kind: rng() < 0.55 ? "buy" : "sell",
    volumeUsd: dominant && j === 0 ? 500_000 : repeated && j % 2 === 0 ? 250
      : Math.round((5 + rng() * 4000) * 100) / 100,
    wallet: `W${Math.floor(rng() * pick([2, 5, 12, 30]))}`,
    txHash: `tx-${i}-${j}`,
  }));
  const nHolderPts = pick([0, 1, 3, 8, 20]);
  const startHolders = rng() < 0.06 ? 0 : Math.floor(10 + rng() * 50000);
  const holdersChart = Array.from({ length: nHolderPts }, (_, j) => ({
    t: Math.floor((NOW - (nHolderPts - j) * 86_400_000) / 1000),
    holders: Math.max(0, Math.round(startHolders * (1 + (rng() - 0.35) * j * 0.08))) }));
  const tokenInfo = rng() < 0.1 ? null : {
    holderCount: maybe(0.1, () => Math.floor(5 + rng() * 80000)),
    top10Pct: rng() < 0.3 ? null : Math.round(rng() * 9900) / 100,
    developerPct: rng() < 0.3 ? null : Math.round(rng() * 6000) / 100,
    websites: rng() < 0.5 ? ["https://example.org"] : [],
    twitter: rng() < 0.3 ? "handle" : null, telegram: null,
    ...(rng() < 0.4 ? { mintAuthority: rng() < 0.5 ? null : "Auth111" } : {}),
    ...(rng() < 0.4 ? { freezeAuthority: rng() < 0.6 ? null : "Auth222" } : {}),
  };
  const nTop = pick([0, 1, 4, 9, 10, 16, 40]);
  const topHolders = Array.from({ length: nTop }, (_, j) => ({
    address: `H${j}`, pct: Math.max(0.01, Math.round((45 * rng() / (j + 1) + rng()) * 100) / 100) }));
  const liquidityEvents = rng() < 0.2 ? null : rng() < 0.12 ? []
    : Array.from({ length: 1 + Math.floor(rng() * 8) }, (_, j) => ({
        at: new Date(NOW - j * 3_600_000).toISOString(),
        kind: rng() < 0.5 ? "add" : "remove",
        volumeUsd: Math.round(money() * 0.4 * 100) / 100, txHash: `liq-${i}-${j}` }));
  const mintRpc = rng() < 0.25 ? null : { exists: true,
    ...(rng() < 0.85 ? { mintAuthority: rng() < 0.55 ? null : "RpcAuth1" } : {}),
    ...(rng() < 0.85 ? { freezeAuthority: rng() < 0.65 ? null : "RpcAuth2" } : {}) };
  let smartMoney;
  if (rng() < 0.2) smartMoney = { status: "unavailable", reason: "test", cohort: [], flow: null };
  else {
    const cohort = Array.from({ length: Math.floor(rng() * 9) }, (_, j) => ({
      wallet: `W${j}`, qualified: rng() < 0.55,
      tokenWinRate: rng() < 0.1 ? null : Math.round(rng() * 100) / 100,
      currentBuys: Math.floor(rng() * 4), currentSells: Math.floor(rng() * 3),
      currentFlowUsd: Math.round((rng() - 0.45) * 20000) }));
    const q = cohort.filter((w) => w.qualified).length;
    smartMoney = { status: "ok", cohort,
      ...(rng() < 0.55 ? { flow: {
        buyUsd: q && rng() < 0.85 ? Math.round(rng() * 80000 * 100) / 100 : 0,
        sellUsd: q && rng() < 0.7 ? Math.round(rng() * 60000 * 100) / 100 : 0,
        buyingWallets: Math.floor(rng() * (q + 1)), sellingWallets: Math.floor(rng() * (q + 1)),
        activeWallets: Math.floor(rng() * (q + 1)) } } : {}) };
  }
  const pnlRows = Array.from({ length: Math.floor(rng() * 16) }, () => {
    const bot = rng() < 0.12, noBuy = rng() < 0.15;
    return {
      realized_pnl_usd: Math.round((rng() - 0.38) * 12000 * 100) / 100,
      total_buy_count: noBuy ? 0 : Math.floor(rng() * (bot ? 4000 : 30)),
      total_sell_count: Math.floor(rng() * (bot ? 4000 : 25)),
      total_bought_usd: noBuy ? 0 : Math.round(rng() * 50000 * 100) / 100,
      total_sold_usd: Math.round(rng() * 60000 * 100) / 100,
    };
  });
  const pnl = { token_stats: pnlRows,
    ...(rng() < 0.3 ? { realized_pnl_usd: R2(pnlRows.reduce((s, r) => s + r.realized_pnl_usd, 0)) } : {}) };
  return { input: { mint: quoteToken ? QUOTE : BASE, pool, ohlcv, trades, tokenInfo,
      holdersChart, topHolders, liquidityEvents, mintRpc, smartMoney, nowMs: NOW,
      fetchedAt: rng() < 0.08 ? null
        : new Date(NOW - pick([0, 30, 90, 1500, 20000]) * 60_000 * (0.5 + rng())).toISOString() },
    pnl };
}

// ------------------------------------------- real public/app.js in a VM
function loadUi() {
  const src = readFileSync(new URL("../public/app.js", import.meta.url), "utf8")
    .replace(/\ninit\(\);\s*$/, "\n");
  const els = new Map();
  const el = (sel) => {
    if (!els.has(sel)) els.set(sel, { value: "", innerHTML: "", textContent: "", hidden: false,
      disabled: false, dataset: {}, style: {}, setAttribute() {}, removeAttribute() {},
      addEventListener() {}, focus() {}, reset() {}, scrollIntoView() {},
      querySelector: () => null, querySelectorAll: () => [] });
    return els.get(sel);
  };
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, URLSearchParams,
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: true }),
    document: { title: "", querySelector: el, querySelectorAll: () => [], addEventListener() {} } });
  vm.runInContext(src + `\nglobalThis.__ui = { state, filteredPools, renderDetail, renderScanner,
    fmtUsd, fmtPrice, fmtPct, fmtScore, fmtPoints, fmtRate, fmtNum, fmtAge, buyPressure };`, ctx);
  return { ui: ctx.__ui, el };
}
function refFiltered(pools, f) {
  // Independent restatement of the filter/sort contract.
  const numOr = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;
  const out = pools.filter((p) => {
    const hay = [p.base?.symbol, p.base?.name, p.base?.mint, p.poolAddress, p.dexName, p.dexId]
      .map((v) => String(v ?? "").trim().toLowerCase()).join(" ");
    if (f.query && !hay.includes(f.query.toLowerCase())) return false;
    if (f.dex && (p.dexId || p.dexName) !== f.dex) return false;
    if (f.minLiquidity !== null && (numOr(p.reserveUsd) === null || p.reserveUsd < f.minLiquidity)) return false;
    if (f.maxFdv !== null && (numOr(p.fdvUsd) === null || p.fdvUsd > f.maxFdv)) return false;
    if (f.minAlpha !== null && (numOr(p.screen?.alpha?.score) ?? -Infinity) < f.minAlpha) return false;
    return true;
  });
  const get = {
    alpha: (p) => numOr(p.screen?.alpha?.score), early: (p) => numOr(p.screen?.early?.score),
    momentum: (p) => numOr(p.screen?.momentum?.score),
    confidence: (p) => numOr(p.screen?.confidence?.score), risk: (p) => numOr(p.screen?.risk?.score),
    liquidity: (p) => numOr(p.reserveUsd), volume1h: (p) => numOr(p.volumeUsd?.h1),
    volume24h: (p) => numOr(p.volumeUsd?.h24),
    newest: (p) => { const t = Date.parse(p.poolCreatedAt); return Number.isFinite(t) && t > 0 ? t : null; },
    fdv: (p) => numOr(p.fdvUsd),
  }[f.sort] ?? ((p) => numOr(p.screen?.alpha?.score));
  const asc = f.sort === "risk" || f.sort === "fdv";
  return out.sort((a, b) => {
    const av = get(a), bv = get(b);
    if (av === null && bv === null) return (a.base?.symbol || "Unknown token").localeCompare(b.base?.symbol || "Unknown token");
    if (av === null) return 1;
    if (bv === null) return -1;
    return asc ? av - bv : bv - av;
  });
}
function uiFiltered({ ui, el }, pools, f) {
  ui.state.pools = structuredClone(pools);
  el("#filter-search").value = f.query ?? "";
  el("#filter-dex").value = f.dex ?? "";
  el("#filter-liquidity").value = f.minLiquidity === null ? "" : String(f.minLiquidity);
  el("#filter-fdv").value = f.maxFdv === null ? "" : String(f.maxFdv);
  el("#filter-alpha").value = f.minAlpha === null ? "" : String(f.minAlpha);
  el("#filter-sort").value = f.sort;
  return ui.filteredPools();
}

// ---------------------------------------------------------------- directed
function directed(uiCtx) {
  let n = 0;
  const d = (cond, label, detail = "") => { n++; ok(cond, `directed: ${label}`, detail); };
  // Known-answer volume anomaly: prior median 100 (current 400 excluded).
  const candles = [50, 100, 100, 150, 100, 200, 400].map((v, j) =>
    ({ t: NOW - (7 - j) * 900_000, o: 1, h: 1.1, l: 0.9, c: j === 6 ? 1.25 : 1, v }));
  const an = ohlcvAnomaly(candles);
  d(an.ratio === 4 && an.baselineMedianVolumeUsd === 100 && an.priceChangePct === 25,
    "OHLCV 400 vs prior median 100 = 4x", JSON.stringify(an));
  d(ohlcvAnomaly(candles.slice(0, 6)).status === "insufficient", "5 prior candles insufficient");
  // Buy/sell direction and net flow, by hand.
  const flow = tradeFlow([
    { at: NOW, kind: "buy", volumeUsd: 300, wallet: "A", txHash: "1" },
    { at: NOW, kind: "sell", volumeUsd: 100, wallet: "B", txHash: "2" },
    { at: NOW, kind: "buy", volumeUsd: 100, wallet: "B", txHash: "3" }]);
  d(flow.buyUsd === 400 && flow.sellUsd === 100 && flow.netUsd === 300
    && flow.netFlowRatio === 0.6 && flow.roundTripWallets === 1, "trade flow by hand", JSON.stringify(flow));
  // Holder growth by hand.
  const hg = holderGrowth([{ t: 1700000000, holders: 1000 }, { t: 1700864000, holders: 1250 }]);
  d(hg.change === 250 && hg.changePct === 25, "holders 1000->1250 = +25%");
  // Wallet gates at their exact boundaries.
  const good = { soldTokens: 5, realizedPnlUsd: 1000, tokenWinRate: 0.3, noBuyProfitShare: 0.5,
    noBuySoldShare: 0.5, profitConcentration: 0.9, tradeCount: 1000, tokenCount: 5, soldWithoutBuys: 2 };
  d(qualifyWallet(good).qualified === true, "all wallet gates pass AT the boundary ($1000, 30%, 200/token)");
  for (const [patch, key] of [
    [{ realizedPnlUsd: 999.99 }, "realized_pnl"], [{ tokenWinRate: 0.299 }, "token_win_rate"],
    [{ tradeCount: 10001, tokenCount: 100 }, "activity"], [{ tradeCount: 1005 }, "activity"],
    [{ soldTokens: 4 }, "sold_tokens"], [{ noBuyProfitShare: 0.501 }, "no_buy_profit"],
    [{ profitConcentration: 0.901 }, "profit_concentration"], [{ realizedPnlUsd: null }, "realized_pnl"]])
    d(qualifyWallet({ ...good, ...patch }).failed.includes(key), `gate ${key} fails just past boundary ${JSON.stringify(patch)}`);
  // Win rate is per sold TOKEN: 2 of 5 sold in profit = 0.4.
  const ws = walletStats({ token_stats: [500, 300, -10, -20, -30].map((r) => ({
    realized_pnl_usd: r, total_buy_count: 2, total_sell_count: 1,
    total_bought_usd: 1000, total_sold_usd: 900 })) });
  d(ws.tokenWinRate === 0.4 && ws.realizedPnlUsd === 740 && ws.tradeCount === 15,
    "wallet stats by hand", JSON.stringify(ws));
  // Missing everything: alpha 0, risk components unknown (not "safe"), confidence 0.
  const empty = analyzeDetail({ pool: {}, nowMs: NOW });
  d(empty.alpha.score === 0 && empty.confidence.score === 0
    && empty.risk.components.every((c) => c.status !== "ok" && c.points === 0)
    && empty.risk.unknown.length === empty.risk.components.length,
    "missing data scores 0 and risk is unknown, not safe");
  // Quote-token orientation: base price windows must not be scored.
  const pool = { base: { mint: BASE, symbol: "B" }, quote: { mint: QUOTE, symbol: "Q" },
    priceUsd: 2, fdvUsd: 1e6, reserveUsd: 500_000, poolCreatedAt: new Date(NOW - 90 * 86_400_000).toISOString(),
    volumeUsd: { h1: 10_000, h6: 50_000, h24: 200_000 },
    priceChangePct: { h1: 15, h6: 30, h24: 60 },
    transactions: { h1: { buys: 90, sells: 10, buyers: 80, sellers: 9 } } };
  const asBase = analyzeDetail({ mint: BASE, pool, nowMs: NOW });
  const asQuote = analyzeDetail({ mint: QUOTE, pool, nowMs: NOW });
  d(asQuote.orientation.inverted === true && asQuote.extensionPct === null
    && asQuote.buyPressureH1 === null && asQuote.alpha.score < asBase.alpha.score
    && asQuote.alpha.components.find((c) => c.key === "liquidity_quality").points
       === asBase.alpha.components.find((c) => c.key === "liquidity_quality").points,
    "quote token: base fields blanked, symmetric reserve still counts");
  // Holder concentration from rows: top10 = 30+9*5 = 75, top1 = 30.
  const conc = analyzeDetail({ mint: BASE, pool, nowMs: NOW,
    tokenInfo: { holderCount: 5000, top10Pct: null, websites: [] },
    topHolders: [{ address: "H0", pct: 30 },
      ...Array.from({ length: 11 }, (_, j) => ({ address: `H${j + 1}`, pct: 5 }))] });
  d(conc.facts.top10Pct === 75 && conc.facts.top1Pct === 30, "top10 from rows = 75%", JSON.stringify(conc.facts));
  const truncated = analyzeDetail({ mint: BASE, pool, nowMs: NOW,
    tokenInfo: { holderCount: 5000, top10Pct: null, websites: [] },
    topHolders: [{ address: "H0", pct: 6 }] });
  d(truncated.facts.top10Pct === null, "one truncated holder row is not a top-10 figure");
  // Trade direction re-orientation in the adapter (provider kind is base-oriented).
  const M = "KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS";
  const S = "So11111111111111111111111111111111111111112";
  const W = "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R";
  const row = (from, to, kind, hash) => ({ attributes: { block_timestamp: "2026-12-12T01:00:00Z",
    kind, volume_in_usd: "100", tx_from_address: W, tx_hash: hash,
    from_token_address: from, to_token_address: to,
    price_from_in_usd: "1", price_to_in_usd: "2" } });
  const trades = normalizeTrades({ data: [
    row(S, M, "sell", "a"),   // provider says sell, but mint is received = buy
    row(M, S, "buy", "b"),    // mint sent = sell
    row(M, M, "buy", "c"),    // mint->mint: dropped
    row(S, W, "buy", "d"),    // unrelated: dropped
    row(S, M, "sell", "a"),   // exact duplicate page row: counted once
  ] }, M);
  d(trades.length === 2 && trades[0].kind === "buy" && trades[1].kind === "sell",
    "trade direction from from/to mints, duplicates/unrelated dropped", JSON.stringify(trades.map((t) => t.kind)));
  // UI formatters, known answers.
  const { ui } = uiCtx;
  d(ui.fmtUsd(1_155_487.6365) === "$1.16M" && ui.fmtUsd(500_000) === "$500K"
    && ui.fmtUsd(null) === "—" && ui.fmtUsd(-1500) === "−$1.5K", "fmtUsd known answers", ui.fmtUsd(1_155_487.6365));
  d(ui.fmtPrice(0.01838063383) === "$0.01838" && ui.fmtPrice(1.1381764559) === "$1.1382"
    && ui.fmtPrice(0) === "$0", "fmtPrice known answers", `${ui.fmtPrice(0.01838063383)} ${ui.fmtPrice(1.1381764559)}`);
  d(ui.fmtPct(12.34) === "+12.3%" && ui.fmtPct(-5) === "-5.0%" && ui.fmtRate(0.4) === "40.0%"
    && ui.fmtScore(49.96) === "50" && ui.fmtPoints(3.56) === "3.6", "fmtPct/Rate/Score/Points known answers");
  return n;
}

// --------------------------------------------------------------------- main
const args = process.argv.slice(2);
const argVal = (k) => args.filter((a) => a.startsWith(`--${k}=`)).map((a) => a.slice(k.length + 3));
const summary = {};
{
  const rng = mulberry32(20261212);
  const seen = new Set();
  let quote = 0, smartOk = 0, qualified = 0;
  const N_SCEN = 1200;
  for (let i = 0; i < N_SCEN; i++) {
    const { input, pnl } = scenario(rng, i);
    seen.add(JSON.stringify([input, pnl]));
    if (input.mint === QUOTE) quote++;
    if (input.smartMoney?.status === "ok") smartOk++;
    compareScreen(screenPool(input.pool, NOW), input.pool, NOW, `s${i}.screen`);
    compareDetail(analyzeDetail(input), input, `s${i}.detail`);
    const actual = walletStats(pnl), e = refWallet(pnl);
    for (const k of Object.keys(e)) nearTight(actual[k], e[k], `s${i}.wallet.${k}`);
    const q = qualifyWallet(actual), eq2 = refQualify(e);
    eq(q.qualified, eq2.qualified, `s${i}.wallet.qualified`);
    if (q.qualified) qualified++;
    for (const c of q.checks) eq(c.passed, eq2.checks[c.key], `s${i}.wallet.gate.${c.key}`);
    finiteDeep(actual, `s${i}.wallet`);
  }
  ok(seen.size === N_SCEN, "scenarios distinct", `${seen.size}/${N_SCEN}`);
  summary.scenarios = { total: N_SCEN, distinct: seen.size, quoteToken: quote,
    smartMoneyOk: smartOk, walletQualified: qualified, seed: 20261212 };
}
const uiCtx = loadUi();
summary.directed = directed(uiCtx);
{
  // UI sort/filter: 240 random filter combinations over synthetic pools.
  const rng = mulberry32(777);
  const pools = Array.from({ length: 40 }, (_, j) => {
    const score = () => rng() < 0.1 ? null : Math.round(rng() * 10000) / 100;
    return { poolAddress: `P${j}`, dexId: ["orca", "raydium", "pumpswap"][j % 3], dexName: "DEX",
      base: { mint: `M${j}`, symbol: `T${j % 9}`, name: `Token ${j}` },
      reserveUsd: rng() < 0.1 ? null : Math.round(rng() * 2_000_000),
      fdvUsd: rng() < 0.15 ? null : Math.round(rng() * 50_000_000),
      volumeUsd: { h1: Math.round(rng() * 100000), h24: Math.round(rng() * 2_000_000) },
      poolCreatedAt: rng() < 0.1 ? null : new Date(NOW - rng() * 1e10).toISOString(),
      screen: { alpha: { score: score() }, early: { score: score() }, momentum: { score: score() },
        confidence: { score: score() }, risk: { score: score() } } };
  });
  const sorts = ["alpha", "early", "momentum", "confidence", "risk", "liquidity",
                 "volume1h", "volume24h", "newest", "fdv"];
  let combos = 0;
  for (let i = 0; i < 240; i++) {
    const f = { sort: sorts[i % sorts.length],
      query: i % 5 === 0 ? "token 1" : "", dex: i % 4 === 0 ? "orca" : "",
      minLiquidity: i % 3 === 0 ? [0, 500_000, 1_500_000][i % 3] : null,
      maxFdv: i % 6 === 0 ? 10_000_000 : null, minAlpha: i % 7 === 0 ? 50 : null };
    if (i % 3 === 0) f.minLiquidity = [0, 500_000, 1_500_000][Math.floor(i / 3) % 3];
    const actual = uiFiltered(uiCtx, pools, f).map((p) => p.poolAddress);
    const expected = refFiltered(structuredClone(pools), f).map((p) => p.poolAddress);
    eq(JSON.stringify(actual), JSON.stringify(expected), `ui filter/sort #${i} ${JSON.stringify(f)}`);
    combos++;
  }
  summary.uiSortFilterCombos = combos;
}

// ------------------------------------------------------------- live scanner
for (const path of argVal("scanner")) {
  const live = JSON.parse(readFileSync(path, "utf8"));
  const now = Date.parse(live.meta.fetchedAt);
  const pools = live.pools;
  pools.forEach((p, i) => compareScreen(p.screen, p, now, `live[${i}] ${p.base?.symbol}`));
  const sorts = ["alpha", "early", "momentum", "confidence", "risk", "liquidity",
                 "volume1h", "volume24h", "newest", "fdv"];
  const orders = {};
  for (const sort of sorts) {
    const f = { sort, query: "", dex: "", minLiquidity: null, maxFdv: null, minAlpha: null };
    const actual = uiFiltered(uiCtx, pools, f).map((p) => p.poolAddress);
    eq(JSON.stringify(actual),
       JSON.stringify(refFiltered(structuredClone(pools), f).map((p) => p.poolAddress)),
       `live UI sort ${sort}`);
    orders[sort] = actual.length;
  }
  const f500 = { sort: "alpha", query: "", dex: "", minLiquidity: 500_000, maxFdv: null, minAlpha: null };
  const shown = uiFiltered(uiCtx, pools, f500);
  const hand = pools.filter((p) => typeof p.reserveUsd === "number" && p.reserveUsd >= 500_000);
  eq(shown.length, hand.length, "live >=$500k filter count");
  ok(shown.every((p) => p.reserveUsd >= 500_000), "live >=$500k all rows qualify");
  ok(shown.every((p, i) => i === 0 || shown[i - 1].screen.alpha.score >= p.screen.alpha.score),
     "live >=$500k alpha descending");
  let snapshotMatch = null;
  for (const sp of argVal("snapshot")) {
    const snap = JSON.parse(readFileSync(sp, "utf8"));
    eq(live.meta.fetchedAt, snap.fetchedAt, "live scanner fetchedAt == snapshot");
    eq(pools.length, snap.pools.length, "live pool count == snapshot");
    snapshotMatch = pools.every((p, i) => {
      const { screen, ...raw } = p;
      return JSON.stringify(raw) === JSON.stringify(snap.pools[i]);
    });
    ok(snapshotMatch, "live raw pools byte-identical to bundled snapshot");
  }
  summary.liveScanner = { fetchedAt: live.meta.fetchedAt, mode: live.meta.mode,
    pools: pools.length, sortsChecked: sorts, filter500k: shown.length,
    filter500kSymbols: shown.map((p) => p.base?.symbol), snapshotMatch,
    alphaTop5: uiFiltered(uiCtx, pools, { sort: "alpha", query: "", dex: "",
      minLiquidity: null, maxFdv: null, minAlpha: null })
      .slice(0, 5).map((p) => [p.base?.symbol, p.screen.alpha.score]) };
}

// -------------------------------------------------------------- live detail
summary.liveDetails = [];
for (const path of argVal("detail")) {
  const d = JSON.parse(readFileSync(path, "utf8"));
  const label = `detail ${d.token?.symbol ?? path}`;
  // The server scores with Date.now() just after meta.fetchedAt; recomputing
  // at fetchedAt may differ by <0.01 pool-age points, hence the tolerance.
  const input = { mint: d.token?.mint, pool: d.pool, ohlcv: d.ohlcv, trades: d.trades,
    tokenInfo: d.tokenInfo, holdersChart: d.holdersChart, topHolders: d.topHolders,
    liquidityEvents: d.liquidityEvents, mintRpc: d.mintRpc, smartMoney: d.smartMoney,
    nowMs: Date.parse(d.meta.fetchedAt), fetchedAt: d.meta.fetchedAt };
  compareDetail(d.analysis, input, label, 0.02);
  // Panel honesty: an unsupported/unavailable liquidity panel must NOT be
  // scored as an observed "0 events fetched".
  const liqPanel = d.meta.panels?.liquidityEvents?.status;
  const liqComp = d.analysis.risk.components.find((c) => c.key === "liquidity_events");
  if (liqPanel && liqPanel !== "ok")
    ok(liqComp.status !== "ok", `${label}: liquidity panel ${liqPanel} is not scored as observed none`,
       JSON.stringify(liqComp));
  // UI: run the real renderDetail() and read the numbers back out of the HTML.
  const { ui, el } = uiCtx;
  ui.state.detail = { ...structuredClone(d), requestedMint: d.token?.mint, requestedPool: "" };
  ui.renderDetail();
  const html = el("#detail-region").innerHTML;
  const metrics = html.split('class="metrics-strip"')[1]?.split("</div>\n      <div class=\"source-line\"")[0] ?? "";
  for (const [name, s] of [["price", ui.fmtPrice(d.pool.priceUsd)],
      ["liquidity", ui.fmtUsd(d.pool.reserveUsd)], ["fdv", ui.fmtUsd(d.pool.fdvUsd)],
      ["volume24h", ui.fmtUsd(d.pool.volumeUsd?.h24)]])
    ok(metrics.includes(`<strong>${s}</strong>`), `${label} UI metric ${name} = ${s}`);
  const rings = [...html.matchAll(/class="ring-number"[^>]*>(\d+|—)</g)].map((m) => m[1]);
  eq(JSON.stringify(rings.slice(0, 3)),
     JSON.stringify([d.analysis.alpha, d.analysis.risk, d.analysis.confidence]
       .map((s) => String(Math.round(s.score)))), `${label} UI score rings`);
  const points = [...html.matchAll(/class="component-points">([^<]+)</g)].map((m) => m[1]);
  const triad = [d.analysis.alpha, d.analysis.risk, d.analysis.confidence]
    .flatMap((s) => s.components.map((c) => `${ui.fmtPoints(c.points)} / ${ui.fmtPoints(c.max)}`));
  eq(JSON.stringify(points.slice(0, triad.length)), JSON.stringify(triad),
     `${label} UI component points (alpha+risk+confidence)`);
  ok(html.includes(d.token.mint), `${label} UI shows the requested mint`);
  ok(!/NaN|Infinity|undefined</.test(html), `${label} UI has no NaN/Infinity/undefined`);
  summary.liveDetails.push({ symbol: d.token?.symbol, mint: d.token?.mint,
    fetchedAt: d.meta.fetchedAt, panels: Object.fromEntries(
      Object.entries(d.meta.panels ?? {}).map(([k, v]) => [k, v.status])),
    apiCalls: d.meta.apiCalls?.length, candles: d.ohlcv?.length, trades: d.trades?.length,
    alpha: d.analysis.alpha.score, risk: d.analysis.risk.score,
    confidence: d.analysis.confidence.score, uiComponentRowsChecked: triad.length });
}

summary.checks = checks;
summary.failures = failures.length + (failures.count ? failures.count - 60 : 0);
console.log(JSON.stringify(summary, null, 2));
if (failures.length) {
  console.error(`\nFAIL (${summary.failures}):\n` + failures.join("\n"));
  process.exit(1);
}
console.log(`\nPASS: ${checks} independent-recomputation checks, 0 mismatches`);
