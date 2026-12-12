// Deterministic fuzz / invariant harness for lib/analytics.mjs.
//
//   node scripts/fuzz-analytics.mjs            (default seed + count)
//   node scripts/fuzz-analytics.mjs 1234 2000  (seed, random scenarios)
//
// Local and synthetic only: no network, no API key, no snapshot mutation.
// Every random scenario is generated from a fixed-seed PRNG and is distinct
// (uniqueness of the generated input JSON is asserted, not assumed). The
// scenarios mix plausible pools with missing panels, nulls, numeric strings,
// junk strings, negatives, zeroes, duplicates, shuffled rows and extreme
// magnitudes. Directed cases at the end pin specific methodology rules
// (baseline exclusion, young-pool proxy, authority wording, cohort gates,
// threshold rounding, duplicates, ...) that random data might miss.
//
// Invariants checked on every random scenario:
//   I1  no throw, and every number anywhere in the output is finite
//   I2  every panel score in [0,100]; every component in [0,max];
//       non-"ok" components score exactly 0; panel score == sum of points
//   I3  component maxima sum to 100 (alpha/early/momentum/risk/confidence,
//       and smart money whenever it has components)
//   I4  missing cohort scores 0/25 and leaves the other alpha weights and
//       points bit-identical (no renormalisation, hidden or otherwise)
//   I5  risk and data confidence are separate: changing only fetchedAt
//       cannot change alpha or risk, and staler data never raises confidence
//   I6  determinism: same input -> deep-identical output
//   I7  order independence: shuffling timed OHLCV / trades / holder points
//       does not change any score
//   I8  the report makes no recommendation and no profit claim
//   I9  hard gates are consistent with their inputs (thin reserve, freeze)
//   I10 input is not mutated
// Exit code 1 if anything fails; failures are grouped so a systemic bug
// prints once with a count and one example instead of 1600 times.

import assert from "node:assert/strict";
import {
  screenPool, analyzeDetail, ohlcvAnomaly, tradeFlow, walletStats,
  qualifyWallet, holderGrowth, median,
} from "../lib/analytics.mjs";

const SEED = Number(process.argv[2] ?? 20261212);
const SCENARIOS = Number(process.argv[3] ?? 1600);
const NOW = Date.parse("2026-12-12T02:00:00Z");
const H = 3_600_000;

// mulberry32: small, stable, seedable PRNG (same sequence on every Node).
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const chance = (p) => rand() < p;
const between = (lo, hi) => lo + rand() * (hi - lo);
const int = (lo, hi) => Math.floor(between(lo, hi + 1));
const shuffle = (xs) => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

/** A plausible magnitude, sometimes replaced by an edge case. */
function money(lo = 0, hi = 500_000) {
  const r = rand();
  if (r < 0.06) return null;
  if (r < 0.09) return 0;
  if (r < 0.12) return -between(1, hi);          // impossible negative USD
  if (r < 0.15) return String(Math.round(between(lo, hi))); // numeric string
  if (r < 0.17) return pick(["lots", "", true, NaN, Infinity, [], {}]);
  if (r < 0.20) return pick([1e308, 1e15, 1e-9, 5e307]);
  return Math.round(between(lo, hi) * 100) / 100;
}
function count(hi = 400) {
  const r = rand();
  if (r < 0.07) return null;
  if (r < 0.10) return 0;
  if (r < 0.13) return -int(1, hi);
  if (r < 0.16) return String(int(0, hi));
  if (r < 0.18) return pick([1e308, true, "many", NaN]);
  return int(0, hi);
}
const pctChange = () => chance(0.12) ? null
  : chance(0.08) ? pick([-95, -85, -150, 400, 5000, "12.5", 1e20])
  : Math.round(between(-60, 120) * 10) / 10;

function genPool(i) {
  const ageH = pick([0.2, 0.9, 1.4, 2, 5, 23, 100, 720, 5000, between(0, 2000)]);
  const h1 = money(0, 80_000);
  const base = typeof h1 === "number" && h1 > 0 && h1 < 1e9 ? h1 : 10_000;
  return {
    poolAddress: `Pool${i}`, name: `T${i} / SOL`, dexId: "raydium",
    base: { mint: `Mint${i}`, symbol: `TK${i}`, name: `Token ${i}` },
    quote: { mint: "So111", symbol: "SOL" },
    priceUsd: chance(0.1) ? pick([null, -1, 0, "0.01"]) : between(1e-7, 50),
    fdvUsd: money(0, 5_000_000), marketCapUsd: null,
    reserveUsd: chance(0.25) ? money(0, 400_000) : Math.round(between(500, 400_000)),
    poolCreatedAt: chance(0.08) ? pick([null, "not-a-date", new Date(NOW + 48 * H).toISOString()])
      : new Date(NOW - ageH * H).toISOString(),
    volumeUsd: {
      m5: money(0, base / 4), m15: money(0, base / 2), m30: money(0, base),
      h1, h6: chance(0.7) ? Math.round(base * between(0.5, 8)) : money(),
      h24: chance(0.7) ? Math.round(base * between(0.5, 30)) : money(),
    },
    priceChangePct: { m5: pctChange(), m15: pctChange(), m30: pctChange(), h1: pctChange(), h6: pctChange(), h24: pctChange() },
    transactions: chance(0.1) ? {} : {
      h1: { buys: count(), sells: count(), buyers: count(300), sellers: count(300) },
      h24: { buys: count(5000), sells: count(5000), buyers: count(2000), sellers: count(2000) },
    },
    source: "fuzz",
  };
}

function genCandles() {
  if (chance(0.1)) return pick([null, [], { status: "unavailable", reason: "429" }]);
  const n = int(0, 30);
  const cs = Array.from({ length: n }, (_, k) => {
    const v = chance(0.75) ? Math.round(between(0, 60_000)) : money(0, 60_000);
    const c = chance(0.1) ? pick([null, 0, -2]) : between(0.001, 5);
    return { t: NOW - (n - k) * H, o: c, h: c, l: c, c, v };
  });
  if (cs.length && chance(0.25)) cs.push({ ...cs[cs.length - 1] }); // exact duplicate
  return chance(0.5) ? shuffle(cs) : cs;
}

function genTrades() {
  if (chance(0.1)) return pick([null, [], { status: "error", reason: "boom" }]);
  const n = int(0, 60);
  const ts = Array.from({ length: n }, (_, k) => ({
    at: NOW - k * 60_000,
    kind: chance(0.06) ? pick(["??", "buy/sell", null, "liquidation"]) : pick(["buy", "buy", "sell"]),
    volumeUsd: chance(0.8) ? Math.round(between(0, 5_000)) : money(0, 5_000),
    wallet: chance(0.08) ? null : `W${int(0, 12)}`,
    txHash: `tx${k}`, priceUsd: 0.01,
  }));
  if (ts.length && chance(0.25)) ts.push({ ...ts[0] }); // exact duplicate row
  if (chance(0.1)) ts.push(null, { kind: "buy" }, "junk");
  return chance(0.5) ? shuffle(ts) : ts;
}

function genTokenInfo() {
  if (chance(0.15)) return pick([null, { status: "unavailable" }]);
  const info = {
    holderCount: count(5000),
    top10Pct: chance(0.15) ? pick([null, -20, 500, 79.996, "42.5"]) : Math.round(between(0, 100) * 10) / 10,
    developerPct: chance(0.2) ? pick([null, -5, 300]) : Math.round(between(0, 60) * 10) / 10,
    websites: pick([[], [""], ["https://example.invalid"], null]),
  };
  if (!chance(0.2)) info.mintAuthority = pick([null, "Minter111", "no", "unknown", "revoked"]);
  if (!chance(0.2)) info.freezeAuthority = pick([null, "Freezer111", "no", "unknown"]);
  return info;
}

function genHoldersChart() {
  if (chance(0.15)) return pick([null, [], { status: "unavailable" }]);
  const n = int(0, 10);
  let holders = int(0, 2000);
  const pts = Array.from({ length: n }, (_, k) => {
    holders = Math.max(0, holders + int(-200, 300));
    return { t: NOW - (n - k) * 6 * H, holders: chance(0.08) ? pick([null, -3, "900"]) : holders };
  });
  if (pts.length && chance(0.2)) pts.push({ ...pts[pts.length - 1] });
  return chance(0.5) ? shuffle(pts) : pts;
}

function genTopHolders() {
  if (chance(0.2)) return null;
  const n = int(0, 14);
  return Array.from({ length: n }, (_, k) => ({
    address: chance(0.1) ? "H0" : `H${k}`, // occasional duplicate address
    pct: chance(0.12) ? pick([null, -4, 250, "7.5"]) : Math.round(between(0, 40) * 10) / 10,
  }));
}

function genEvents() {
  if (chance(0.2)) return pick([null, { status: "unsupported" }, []]);
  const n = int(0, 6);
  const es = Array.from({ length: n }, (_, k) => ({
    kind: chance(0.1) ? "???" : pick(["add", "remove"]),
    amountUsd: chance(0.8) ? Math.round(between(0, 80_000)) : money(0, 80_000),
    at: NOW - k * H, txHash: `ev${k}`,
  }));
  if (es.length && chance(0.2)) es.push({ ...es[0] });
  return es;
}

function genSmartMoney() {
  const r = rand();
  if (r < 0.25) return pick([null, { status: "unavailable", reason: "no key", cohort: [], flow: null }]);
  const n = int(0, 12);
  const cohort = Array.from({ length: n }, (_, k) => {
    const w = {
      wallet: chance(0.1) ? "C0" : `C${k}`,
      realizedPnlUsd: money(-5000, 50_000), tokenWinRate: pick([between(0, 1), 60, 150, null, -0.5]),
      soldTokens: count(40), currentBuys: count(4), currentSells: count(4),
      currentFlowUsd: money(-2000, 2000), reasons: [],
    };
    if (!chance(0.15)) w.qualified = chance(0.6); // sometimes absent entirely
    return w;
  });
  const flow = chance(0.3) ? null : {
    // deliberately sometimes inconsistent with the cohort
    netUsd: money(-10_000, 10_000), buyUsd: money(0, 10_000), sellUsd: money(0, 10_000),
    activeWallets: count(20), buyingWallets: count(20), sellingWallets: count(20),
    window: "fetched trades",
  };
  return { status: "ok", coverage: "fuzz", cohort, flow };
}

function genWalletPnl() {
  const n = int(0, 14);
  return {
    ...(chance(0.5) ? { realizedPnlUsd: money(-10_000, 50_000) } : {}),
    token_stats: Array.from({ length: n }, () => ({
      realized_pnl_usd: chance(0.85) ? Math.round(between(-3000, 6000)) : pick([null, "500", 1e308]),
      total_buy_count: chance(0.85) ? int(0, 30) : pick([null, -2, 9000]),
      total_sell_count: chance(0.85) ? int(0, 30) : pick([null, -1, 9000]),
      total_bought_usd: chance(0.85) ? Math.round(between(0, 10_000)) : pick([null, -500, 1e308]),
      total_sold_usd: chance(0.85) ? Math.round(between(0, 10_000)) : null,
    })),
  };
}

const genScenario = (i) => ({
  pool: genPool(i), ohlcv: genCandles(), trades: genTrades(),
  tokenInfo: genTokenInfo(), holdersChart: genHoldersChart(),
  topHolders: genTopHolders(), liquidityEvents: genEvents(),
  mintRpc: chance(0.3) ? null : chance(0.15)
    ? { exists: false, mintAuthority: null, freezeAuthority: null }
    : { exists: true, mintAuthority: pick([null, "Minter111"]), freezeAuthority: pick([null, "Freezer111"]) },
  smartMoney: genSmartMoney(),
  nowMs: NOW,
  fetchedAt: new Date(NOW - between(0, 10 * 24) * H).toISOString(),
});

// ------------------------------------------------------------------ checking

const failures = new Map();
let checks = 0;
function check(name, ok, detail = "") {
  checks++;
  if (ok) return;
  const f = failures.get(name) ?? { count: 0, example: detail };
  f.count++;
  failures.set(name, f);
}
const eq = (a, b) => { try { assert.deepEqual(a, b); return true; } catch { return false; } };

function nonFinitePaths(v, path = "$", out = []) {
  if (typeof v === "number" && !Number.isFinite(v)) out.push(`${path}=${v}`);
  else if (Array.isArray(v)) v.forEach((x, i) => nonFinitePaths(x, `${path}[${i}]`, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) nonFinitePaths(x, `${path}.${k}`, out);
  return out;
}

function checkPanels(a, where, scenario) {
  const panels = { alpha: a.alpha, early: a.early, momentum: a.momentum, risk: a.risk, confidence: a.confidence, smartMoney: a.smartMoney };
  for (const [name, p] of Object.entries(panels)) {
    check(`I2 ${where} ${name} score in [0,100]`,
      Number.isFinite(p.score) && p.score >= 0 && p.score <= 100, `#${scenario} score=${p.score}`);
    for (const c of p.components ?? []) {
      check(`I2 ${where} component points in [0,max]`,
        Number.isFinite(c.points) && c.points >= 0 && c.points <= c.max,
        `#${scenario} ${name}.${c.key} points=${c.points} max=${c.max}`);
      check(`I2 ${where} non-ok component scores 0`, c.status === "ok" || c.points === 0,
        `#${scenario} ${name}.${c.key} ${c.status} points=${c.points}`);
    }
    if ((p.components ?? []).length) {
      check(`I3 ${where} ${name} maxima sum to 100`,
        p.components.reduce((s, c) => s + c.max, 0) === 100, `#${scenario}`);
      check(`I2 ${where} ${name} score == sum of points`,
        Math.abs(p.score - p.components.reduce((s, c) => s + c.points, 0)) <= 0.05,
        `#${scenario} score=${p.score} sum=${p.components.reduce((s, c) => s + c.points, 0)}`);
    }
  }
  const bad = nonFinitePaths(a);
  check(`I1 ${where} every output number finite`, bad.length === 0, `#${scenario} ${bad.slice(0, 3).join(", ")}`);
  check(`I1 ${where} no NaN/Infinity in text`, !/NaN|Infinity/.test(JSON.stringify(a)), `#${scenario}`);
}

const RECOMMENDATION = /\b(buy|sell|watch|avoid) (this|now|signal)\b|will (rise|moon|pump|profit)|guaranteed|probability of profit is|expected (profit|return) of/i;
const seenInputs = new Set();
let walletScenarios = 0;

for (let i = 0; i < SCENARIOS; i++) {
  const input = genScenario(i);
  seenInputs.add(JSON.stringify(input));
  const before = JSON.stringify(input);
  let a, s;
  try {
    a = analyzeDetail(input);
    s = screenPool(input.pool, NOW);
  } catch (e) {
    check("I1 no throw", false, `#${i} ${e.message}`);
    continue;
  }
  check("I1 no throw", true);
  checkPanels(a, "detail", i);
  checkPanels(s, "scanner", i);
  check("I10 input not mutated", JSON.stringify(input) === before, `#${i}`);

  // I4: kill the cohort; nothing else in alpha may move.
  const noCohort = analyzeDetail({ ...input, smartMoney: { status: "unavailable", reason: "fuzz", cohort: [], flow: null } });
  const smartComp = noCohort.alpha.components.find((c) => c.key === "smart_money");
  check("I4 missing cohort = 0/25", smartComp.points === 0 && smartComp.max === 25 && smartComp.status !== "ok", `#${i}`);
  check("I4 no renormalisation of other weights",
    a.alpha.components.filter((c) => c.key !== "smart_money")
      .every((c) => eq(c, noCohort.alpha.components.find((d) => d.key === c.key))), `#${i}`);
  check("I4 missing cohort never raises alpha", noCohort.alpha.score <= a.alpha.score + 0.001,
    `#${i} ${noCohort.alpha.score} > ${a.alpha.score}`);

  // I5: freshness touches confidence only.
  const stale = analyzeDetail({ ...input, fetchedAt: new Date(NOW - 30 * 24 * H).toISOString() });
  check("I5 fetchedAt cannot change alpha/risk",
    stale.alpha.score === a.alpha.score && stale.risk.score === a.risk.score, `#${i}`);
  check("I5 staler never raises confidence", stale.confidence.score <= a.confidence.score + 0.001, `#${i}`);

  // I6 determinism
  check("I6 deterministic", eq(analyzeDetail(input), a), `#${i}`);

  // I7 order independence for timed series
  const rev = (x) => Array.isArray(x) ? [...x].reverse() : x;
  const shuffled = analyzeDetail({ ...input, ohlcv: rev(input.ohlcv), trades: rev(input.trades), holdersChart: rev(input.holdersChart) });
  check("I7 shuffled timed rows, same scores",
    ["alpha", "early", "momentum", "risk", "confidence", "smartMoney"]
      .every((k) => shuffled[k].score === a[k].score),
    `#${i} ${["alpha", "early", "momentum", "risk", "confidence", "smartMoney"].map((k) => `${k}:${a[k].score}->${shuffled[k].score}`).join(" ")}`);

  // I8 report language
  const text = [a.report.headline, a.report.conclusion, ...a.report.positive, ...a.report.negative, ...a.report.unknown].join("\n");
  check("I8 no recommendation / profit claim", !RECOMMENDATION.test(text), `#${i} ${text.match(RECOMMENDATION)?.[0]}`);

  // I9 gates vs inputs (only where the input is unambiguous)
  const reserve = input.pool.reserveUsd;
  if (typeof reserve === "number" && reserve >= 0 && reserve < 10_000)
    check("I9 thin reserve gate fires", a.risk.triggeredGates.includes("thin_reserve"), `#${i} reserve=${reserve}`);
  if (typeof reserve === "number" && reserve >= 10_000 && reserve <= 1e15)
    check("I9 thin reserve gate stays off", !a.risk.triggeredGates.includes("thin_reserve"), `#${i} reserve=${reserve}`);
  if (a.facts.freezeAuthority === true)
    check("I9 freeze gate fires", a.risk.triggeredGates.includes("freeze_authority"), `#${i}`);
  if (a.risk.triggeredGates.length)
    check("I9 a triggered gate forces high/severe", ["high", "severe"].includes(a.risk.level), `#${i} level=${a.risk.level}`);

  // cohort flow sanity: no qualified wallet, no cohort flow points
  if (a.smartMoney.status === "ok") {
    const f = a.smartMoney.flow;
    check("cohort flow net == buys - sells", Math.abs(f.netUsd - (f.buyUsd - f.sellUsd)) <= 0.02,
      `#${i} net=${f.netUsd} buy=${f.buyUsd} sell=${f.sellUsd}`);
    check("cohort counts within qualified wallets",
      f.buyingWallets <= a.smartMoney.qualifiedWallets && f.sellingWallets <= a.smartMoney.qualifiedWallets
      && f.activeWallets <= a.smartMoney.qualifiedWallets && f.buyUsd >= 0 && f.sellUsd >= 0,
      `#${i} q=${a.smartMoney.qualifiedWallets} buying=${f.buyingWallets} selling=${f.sellingWallets} active=${f.activeWallets} buy=${f.buyUsd} sell=${f.sellUsd}`);
    if (a.smartMoney.qualifiedWallets === 0)
      check("zero qualified wallets earns no cohort score", a.smartMoney.score === 0, `#${i} score=${a.smartMoney.score}`);
  }

  // wallet PnL scenario riding along with each pool scenario
  const stats = walletStats(genWalletPnl());
  walletScenarios++;
  const q = qualifyWallet(stats);
  check("wallet stats finite", nonFinitePaths(stats).length === 0, `#${i} ${nonFinitePaths(stats).slice(0, 2)}`);
  for (const k of ["tokenWinRate", "noBuySoldShare", "noBuyProfitShare", "profitConcentration"])
    check(`wallet ${k} in [0,1] or null`, stats[k] === null || (stats[k] >= 0 && stats[k] <= 1), `#${i} ${k}=${stats[k]}`);
  check("qualified implies every check passed", !q.qualified || q.checks.every((c) => c.passed), `#${i}`);
  if (q.qualified) {
    check("qualified wallet really clears the gates",
      stats.soldTokens >= 5 && stats.realizedPnlUsd > 0 && stats.tokenWinRate >= 0.3
      && stats.noBuyProfitShare <= 0.5 && stats.profitConcentration <= 0.9 && stats.tradeCount <= 10_000,
      `#${i} ${JSON.stringify(stats)}`);
  }
}

check("all random scenarios distinct", seenInputs.size === SCENARIOS, `${seenInputs.size}/${SCENARIOS}`);

// ------------------------------------------------------------- directed cases
let directed = 0;
const d = (name, ok, detail = "") => { directed++; check(`directed: ${name}`, ok, detail); };
const H1 = H;
const basePool = (over = {}) => ({
  poolAddress: "P", base: { mint: "M", symbol: "TK" }, priceUsd: 0.01, fdvUsd: 1e6,
  reserveUsd: 100_000, poolCreatedAt: new Date(NOW - 10 * 24 * H).toISOString(),
  volumeUsd: { h1: 20_000, h6: 60_000, h24: 240_000 },
  priceChangePct: { h1: 5, h6: 10, h24: 15 },
  transactions: { h1: { buys: 70, sells: 30, buyers: 60, sellers: 25 } }, ...over,
});
const candles = (vs) => vs.map((v, i) => ({ t: NOW - (vs.length - i) * H, o: 1, h: 1, l: 1, c: 1, v }));
const byKey = (cs, k) => cs.find((c) => c.key === k);

// young pool: 2h old, flat $10k/h must be ~1x, not (20k-10k)/23 -> 23x
{
  const s = screenPool(basePool({
    poolCreatedAt: new Date(NOW - 2 * H).toISOString(),
    volumeUsd: { h1: 10_000, h6: 20_000, h24: 20_000 },
  }), NOW);
  d("young-pool proxy uses elapsed hours, not 23", s.volumeAccelerationProxy === 1, `proxy=${s.volumeAccelerationProxy}`);
}
// crash in one window masked by another window's run-up
{
  const s = screenPool(basePool({ priceChangePct: { h1: -90, h6: 10, h24: 20 } }), NOW);
  d("h1 crash is not masked by h24 run-up",
    byKey(s.alpha.components, "price_extension_discipline").points === 0,
    `points=${byKey(s.alpha.components, "price_extension_discipline").points}`);
}
// impossible counts
{
  const s = screenPool(basePool({ transactions: { h1: { buys: 100, sells: -50, buyers: 90, sellers: 0 } } }), NOW);
  d("negative sells are missing, not 200% buy pressure", s.buyPressureH1 === null, `bp=${s.buyPressureH1}`);
  const huge = screenPool(basePool({ transactions: { h1: { buys: 1e308, sells: 1e308 } }, reserveUsd: 1e308 }), NOW);
  d("extreme magnitudes stay finite", nonFinitePaths(huge).length === 0, nonFinitePaths(huge).slice(0, 3).join(","));
  d("median of two huge values is finite", Number.isFinite(median([1e308, 1e308])), `median=${median([1e308, 1e308])}`);
}
// authorities: provider wording and a non-existent mint
{
  const no = analyzeDetail({ pool: basePool(), nowMs: NOW, tokenInfo: { mint_authority: "no", freeze_authority: "no" } });
  d('authority "no" means revoked, not active', no.facts.mintAuthority === false && no.facts.freezeAuthority === false,
    JSON.stringify(no.facts));
  const unk = analyzeDetail({ pool: basePool(), nowMs: NOW, tokenInfo: { mint_authority: "unknown", freeze_authority: "unknown" } });
  d('authority "unknown" stays unknown', unk.facts.freezeAuthority === null, JSON.stringify(unk.facts));
  const gone = analyzeDetail({ pool: basePool(), nowMs: NOW, mintRpc: { exists: false, mintAuthority: null, freezeAuthority: null } });
  d("non-existent mint account is not 'revoked'", gone.facts.freezeAuthority === null && gone.facts.mintAuthority === null,
    JSON.stringify(gone.facts));
}
// duplicates
{
  const t = { at: NOW, kind: "buy", volumeUsd: 500, wallet: "A", txHash: "same" };
  d("duplicate trade row counted once", tradeFlow([t, { ...t }]).trades === 1, `trades=${tradeFlow([t, { ...t }]).trades}`);
  const cs = candles([100, 100, 100, 100, 100, 100, 100, 400]);
  const dup = ohlcvAnomaly([...cs, { ...cs[cs.length - 1] }]);
  d("duplicate current candle does not enter its own baseline",
    dup.baselineMedianVolumeUsd === 100 && dup.ratio === 4 && dup.baselineCandles === 7, JSON.stringify(dup));
  const ev = { kind: "remove", amountUsd: 30_000, at: NOW - H, txHash: "ev1" };
  const a = analyzeDetail({ pool: basePool(), nowMs: NOW, liquidityEvents: [ev, { ...ev }] });
  d("duplicate liquidity event counted once", a.liquidityFlow.removedUsd === 30_000, JSON.stringify(a.liquidityFlow));
  const g = holderGrowth([{ t: NOW - H, holders: 100 }, { t: NOW, holders: 150 }, { t: NOW, holders: 150 }]);
  d("duplicate holder point collapsed", g.points === 2 && g.changePct === 50, JSON.stringify(g));
}
// cohort qualification and flow
{
  const w = (wallet, over = {}) => ({ wallet, tokenWinRate: 0.6, currentBuys: 1, currentSells: 0, ...over });
  const absent = analyzeDetail({ pool: basePool(), nowMs: NOW,
    smartMoney: { status: "ok", cohort: [w("C0")], flow: { netUsd: 5000, buyUsd: 5000, sellUsd: 0, activeWallets: 1, buyingWallets: 1, sellingWallets: 0 } } });
  d("absent qualified flag is not qualified", absent.smartMoney.qualifiedWallets === 0 && absent.smartMoney.score === 0,
    `q=${absent.smartMoney.qualifiedWallets} score=${absent.smartMoney.score}`);
  const lying = analyzeDetail({ pool: basePool(), nowMs: NOW,
    smartMoney: { status: "ok", cohort: [w("C0", { qualified: true })],
      flow: { netUsd: 999_999, buyUsd: 100, sellUsd: 0, activeWallets: 50, buyingWallets: 50, sellingWallets: 0 } } });
  d("reported cohort flow is reconciled (net, counts)",
    lying.smartMoney.flow.netUsd === 100 && lying.smartMoney.flow.buyingWallets === 1, JSON.stringify(lying.smartMoney.flow));
  const dupW = analyzeDetail({ pool: basePool(), nowMs: NOW,
    smartMoney: { status: "ok", cohort: [w("C0", { qualified: true }), w("C0", { qualified: true })], flow: null } });
  d("duplicate cohort wallet counted once", dupW.smartMoney.qualifiedWallets === 1, `q=${dupW.smartMoney.qualifiedWallets}`);
  const conf = (cohort) => byKey(analyzeDetail({ pool: basePool(), nowMs: NOW, fetchedAt: NOW,
    smartMoney: { status: "ok", cohort, flow: null } }).confidence.components, "smart_money").points;
  d("cohort confidence is monotonic in qualified wallets",
    conf([w("C0", { qualified: true })]) >= conf([w("C0", { qualified: false })]),
    `1q=${conf([w("C0", { qualified: true })])} 0q=${conf([w("C0", { qualified: false })])}`);
}
// threshold rounding
{
  const s = walletStats({ token_stats: [
    { realized_pnl_usd: 904, total_buy_count: 1, total_sell_count: 1, total_bought_usd: 100 },
    { realized_pnl_usd: 96, total_buy_count: 1, total_sell_count: 1, total_bought_usd: 100 },
  ] });
  d("profit concentration 0.904 is not rounded down to the 0.9 gate", s.profitConcentration > 0.9, `conc=${s.profitConcentration}`);
  const a = analyzeDetail({ pool: basePool(), nowMs: NOW, tokenInfo: { top10Pct: 79.996, holderCount: 100 } });
  d("top10 79.996% does not trip the 80% gate", !a.risk.triggeredGates.includes("top10_concentration"),
    `top10=${a.facts.top10Pct} gates=${a.risk.triggeredGates}`);
  const f = tradeFlow([
    ...Array.from({ length: 10 }, (_, i) => ({ at: NOW - i, kind: "buy", volumeUsd: 396, wallet: "WHALE", txHash: `a${i}` })),
    ...Array.from({ length: 10 }, (_, i) => ({ at: NOW - 100 - i, kind: "buy", volumeUsd: 604, wallet: `W${i}`, txHash: `b${i}` })),
  ]);
  d("wallet share keeps gate precision", f.largestWalletShare < 0.4, `share=${f.largestWalletShare}`);
}
// truncated / junk data must not look clean
{
  const a = analyzeDetail({ pool: basePool(), nowMs: NOW,
    tokenInfo: { holderCount: 1000 }, topHolders: [{ address: "H1", pct: 6 }] });
  d("one holder row is not a top-10 figure", a.facts.top10Pct === null, `top10=${a.facts.top10Pct}`);
  const zero = analyzeDetail({ pool: basePool(), nowMs: NOW,
    trades: Array.from({ length: 20 }, (_, i) => ({ at: NOW - i, kind: "buy", volumeUsd: 0, wallet: `W${i}`, txHash: `z${i}` })) });
  d("zero-dollar trades are insufficient, not clean",
    byKey(zero.early.components, "net_trade_flow").status !== "ok"
    && byKey(zero.risk.components, "suspicious_activity").status !== "ok",
    `flow=${byKey(zero.early.components, "net_trade_flow").status} susp=${byKey(zero.risk.components, "suspicious_activity").status}`);
  const junk = analyzeDetail({ pool: basePool(), nowMs: NOW, liquidityEvents: [{ kind: "???", amountUsd: 50_000 }] });
  d("unreadable liquidity events are unknown, not zero removals",
    byKey(junk.risk.components, "liquidity_events").status === "missing", JSON.stringify(junk.liquidityFlow));
  const meta = analyzeDetail({ pool: basePool(), nowMs: NOW, tokenInfo: { websites: [""] } });
  d("empty-string website is not metadata", byKey(meta.risk.components, "metadata").points === 5,
    `points=${byKey(meta.risk.components, "metadata").points}`);
  const future = analyzeDetail({ pool: basePool(), nowMs: NOW, fetchedAt: new Date(NOW + 7 * 24 * H).toISOString() });
  d("a fetch timestamp a week in the future is not 'fresh'",
    byKey(future.confidence.components, "freshness").status !== "ok",
    JSON.stringify(byKey(future.confidence.components, "freshness")));
  d("ambiguous buy/sell kind is rejected", tradeFlow([{ at: NOW, kind: "buy/sell", volumeUsd: 100, wallet: "A" }]).trades === 0);
  d("a wallet restriction that is not a list restricts, not widens",
    tradeFlow([{ at: NOW, kind: "buy", volumeUsd: 100, wallet: "A" }], "A").trades === 0);
  const noCounts = walletStats({ token_stats: Array.from({ length: 6 }, () => ({ realized_pnl_usd: 1000, total_sell_count: 1 })) });
  d("missing buy counts make activity unverifiable", noCounts.tradeCount === null
    && qualifyWallet(noCounts).failed.includes("activity"), `tradeCount=${noCounts.tradeCount}`);
  const neg = ohlcvAnomaly(candles([100, 100, 100, 100, 100, 100, 100, 200])
    .map((c, i) => i === 7 ? { ...c, o: -1, c: 1 } : c));
  d("negative open price gives no price change", neg.priceChangePct === null, `pct=${neg.priceChangePct}`);
  const out = analyzeDetail({ pool: basePool(), nowMs: NOW, tokenInfo: { top10Pct: 500, developerPct: -5, holderCount: -3 } });
  d("impossible percentages are bounded or unknown",
    out.facts.top10Pct <= 100 && out.facts.developerPct === null && out.facts.holderCount === null, JSON.stringify(out.facts));
}
// monotonicity sweeps (each step is its own scenario)
{
  let prev = -1, ok = true;
  for (const reserve of [500, 2_000, 10_000, 50_000, 200_000, 1_000_000]) {
    const p = byKey(screenPool(basePool({ reserveUsd: reserve }), NOW).alpha.components, "liquidity_quality").points;
    if (p < prev) ok = false;
    prev = p;
  }
  d("liquidity quality monotonic in reserve", ok);
  prev = Infinity; ok = true;
  for (const reserve of [500, 2_000, 10_000, 50_000, 200_000, 1_000_000]) {
    const p = byKey(screenPool(basePool({ reserveUsd: reserve }), NOW).risk.components, "thin_liquidity").points;
    if (p > prev) ok = false;
    prev = p;
  }
  d("thin-liquidity risk monotonic in reserve", ok);
  prev = -1; ok = true;
  for (const top10 of [0, 20, 40, 60, 80, 100]) {
    const p = byKey(analyzeDetail({ pool: basePool(), nowMs: NOW, tokenInfo: { top10Pct: top10 } }).risk.components, "concentration").points;
    if (p < prev) ok = false;
    prev = p;
  }
  d("concentration risk monotonic in top10", ok);
  prev = -1; ok = true;
  for (const v of [50, 100, 200, 400, 800, 5000]) {
    const a = analyzeDetail({ pool: basePool(), nowMs: NOW, ohlcv: candles([100, 100, 100, 100, 100, 100, 100, v]) });
    const p = byKey(a.momentum.components, "volume_anomaly").points;
    if (p < prev) ok = false;
    prev = p;
  }
  d("anomaly points monotonic in current volume", ok);
  d("baseline exclusion: spike never inflates its own median",
    [400, 40_000, 4_000_000].every((v) => ohlcvAnomaly(candles([100, 120, 90, 110, 100, 95, 105, v])).baselineMedianVolumeUsd === 100));
  d("holder growth needs two distinct times",
    holderGrowth([{ t: NOW, holders: 10 }, { t: NOW, holders: 99 }]).status === "insufficient");
}

// quote / inverted token: pool price, price-change and transaction windows
// are base-token fields; reserve, USD volume and pool age are symmetric.
{
  const quotePool = basePool({
    base: { mint: "BaseMint", symbol: "BASE" }, quote: { mint: "QuoteMint", symbol: "QUOT" },
    priceChangePct: { h1: 180, h6: 250, h24: 400 },
    transactions: { h1: { buys: 95, sells: 5, buyers: 90, sellers: 5 } },
  });
  for (const [label, extra] of [
    ["explicit mint", { mint: "QuoteMint" }],
    ["token object", { token: { mint: "QuoteMint", symbol: "QUOT" } }],
    ["tokenInfo mint (Analyst shape)", { tokenInfo: { mint: "QuoteMint", holderCount: 100 } }],
    ["inverted flag", { inverted: true }],
  ]) {
    const a = analyzeDetail({ pool: quotePool, nowMs: NOW, fetchedAt: NOW,
      ohlcv: candles([100, 100, 100, 100, 100, 100, 100, 400]), ...extra });
    d(`quote token (${label}): base price-change/transactions not scored`,
      byKey(a.early.components, "buy_pressure").status !== "ok"
      && byKey(a.early.components, "price_extension").status !== "ok"
      && byKey(a.momentum.components, "multi_window_momentum").status !== "ok"
      && byKey(a.alpha.components, "price_extension_discipline").points === 0
      && a.buyPressureH1 === null && a.extensionPct === null,
      `bp=${byKey(a.early.components, "buy_pressure").status} ext=${a.extensionPct} alpha=${a.alpha.score}`);
    d(`quote token (${label}): symmetric pool data still scored, honestly flagged`,
      byKey(a.momentum.components, "volume_anomaly").status === "ok"
      && byKey(a.alpha.components, "liquidity_quality").status === "ok"
      && a.orientation?.inverted === true
      && a.report.unknown.some((u) => /quote token/i.test(u))
      && a.report.headline.startsWith("QUOT:"),
      `orientation=${JSON.stringify(a.orientation)} headline=${a.report.headline}`);
  }
  const base = analyzeDetail({ pool: quotePool, nowMs: NOW, mint: "BaseMint" });
  d("base token keeps its own price fields", base.extensionPct === 400 && base.buyPressureH1 !== null
    && base.orientation?.inverted === false);
}

const failed = [...failures.values()].reduce((s, f) => s + f.count, 0);
console.log(`seed=${SEED} random scenarios=${SCENARIOS} (distinct ${seenInputs.size}) wallet scenarios=${walletScenarios} directed=${directed} invariant checks=${checks}`);
if (failed) {
  console.log(`FAIL: ${failed} failing checks in ${failures.size} groups`);
  for (const [name, f] of [...failures].sort((a, b) => b[1].count - a[1].count))
    console.log(`  [${f.count}x] ${name} — e.g. ${f.example}`);
  process.exit(1);
}
console.log("PASS: all invariants hold");
