// Fixtures below are invented test data in documented shapes. They exist only
// to pin the arithmetic and must never be shown in the UI as market data.
import test from "node:test";
import assert from "node:assert/strict";
import {
  num, median, screenPool, analyzeDetail, ohlcvAnomaly, tradeFlow,
  walletStats, qualifyWallet, holderGrowth, ALPHA_WEIGHTS, THRESHOLDS,
} from "../lib/analytics.mjs";

const NOW = Date.parse("2026-12-12T02:00:00Z");
const H = 3_600_000;

const pool = (over = {}) => ({
  poolAddress: "Pool111", name: "TEST / SOL", dexId: "raydium", dexName: "Raydium",
  base: { mint: "Mint111", symbol: "TEST", name: "Test", coingeckoId: null },
  quote: { mint: "So111", symbol: "SOL", name: "Solana" },
  priceUsd: 0.01, fdvUsd: 1_000_000, marketCapUsd: null, reserveUsd: 100_000,
  poolCreatedAt: new Date(NOW - 10 * 24 * H).toISOString(),
  volumeUsd: { m5: 2_000, m15: 5_000, m30: 9_000, h1: 20_000, h6: 60_000, h24: 240_000 },
  priceChangePct: { m5: 1, m15: 2, m30: 3, h1: 5, h6: 10, h24: 15 },
  transactions: {
    h1: { buys: 70, sells: 30, buyers: 60, sellers: 25 },
    h24: { buys: 900, sells: 700, buyers: 500, sellers: 400 },
  },
  source: "fixture",
  ...over,
});

const candles = (volumes, close = 1) =>
  volumes.map((v, i) => ({ t: NOW - (volumes.length - i) * H, o: close, h: close, l: close, c: close, v }));

const trades = (specs) => specs.map(([kind, volumeUsd, wallet], i) => ({
  at: NOW - i * 60_000, kind, volumeUsd, wallet, txHash: `tx${i}`, priceUsd: 0.01,
}));
const manyBuys = (n = 20, usd = 500) =>
  trades(Array.from({ length: n }, (_, i) => ["buy", usd + i * 7, `W${i}`]));

const byKey = (cs, k) => cs.find((c) => c.key === k);
const componentShape = (c) => {
  assert.deepEqual(Object.keys(c).sort(),
    ["explanation", "key", "label", "max", "points", "source", "status", "value"]);
  assert.ok(["ok", "missing", "insufficient"].includes(c.status), c.status);
  assert.ok(c.points >= 0 && c.points <= c.max);
  if (c.status !== "ok") assert.equal(c.points, 0, `${c.key} must score 0 when ${c.status}`);
  assert.ok(c.explanation.length > 10 && c.source.length > 3);
};

// ---------------------------------------------------------------- primitives

test("num accepts finite numbers and clean numeric strings", () => {
  assert.equal(num(3.5), 3.5);
  assert.equal(num(0), 0);
  assert.equal(num(" -1.5e3 "), -1500);
  assert.equal(num("+.5"), 0.5);
  assert.equal(num("42"), 42);
});

test("num rejects bool, arrays, objects, junk and non-finite", () => {
  for (const v of [true, false, [], [1], {}, "", "  ", "12usd", "1,000", "0x10", "NaN",
    "Infinity", Infinity, -Infinity, NaN, null, undefined, 10n, "1.2.3", "--1"])
    assert.equal(num(v), null, String(v));
});

test("median: odd, even, junk filtered, empty is null", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median(["10", null, true, 20, NaN]), 15);
  assert.equal(median([]), null);
  assert.equal(median(null), null);
  assert.equal(median([null, "x"]), null);
});

// -------------------------------------------------------------------- OHLCV

test("ohlcvAnomaly excludes the current candle from its own baseline", () => {
  const a = ohlcvAnomaly(candles([100, 100, 100, 100, 100, 100, 100, 400]));
  assert.equal(a.status, "ok");
  assert.equal(a.baselineMedianVolumeUsd, 100); // 400 must not inflate it
  assert.equal(a.ratio, 4);
  assert.equal(a.baselineCandles, 7);
  assert.equal(a.currentCandles, 1);
});

test("ohlcvAnomaly uses the median, so an old spike does not hide a new one", () => {
  const a = ohlcvAnomaly(candles([100, 100, 100, 100, 100, 100, 100_000, 300]));
  assert.equal(a.baselineMedianVolumeUsd, 100);
  assert.equal(a.ratio, 3);
});

test("ohlcvAnomaly: too few candles is insufficient history, never a multiple", () => {
  const a = ohlcvAnomaly(candles([10, 10, 10_000]));
  assert.equal(a.status, "insufficient");
  assert.equal(a.ratio, null);
  assert.match(a.reason, /insufficient history/);
});

test("ohlcvAnomaly: zero baseline and missing data produce no ratio", () => {
  assert.equal(ohlcvAnomaly(candles([0, 0, 0, 0, 0, 0, 0, 500])).status, "insufficient");
  assert.equal(ohlcvAnomaly(candles([0, 0, 0, 0, 0, 0, 0, 500])).ratio, null);
  assert.equal(ohlcvAnomaly(null).status, "missing");
  assert.equal(ohlcvAnomaly({ status: "unavailable", reason: "429" }).status, "missing");
  assert.equal(ohlcvAnomaly([]).status, "missing");
});

test("ohlcvAnomaly supports a multi-candle current window and tuples", () => {
  const rows = candles([100, 100, 100, 100, 100, 100, 200, 400])
    .map((c) => [c.t, c.o, c.h, c.l, c.c, c.v]);
  const a = ohlcvAnomaly(rows, { currentWindow: 2 });
  assert.equal(a.baselineCandles, 6);
  assert.equal(a.currentVolumeUsd, 300);
  assert.equal(a.ratio, 3);
});

test("ohlcvAnomaly sorts by time and reports current-window price change", () => {
  const cs = candles([100, 100, 100, 100, 100, 100, 100, 200]);
  cs[7] = { ...cs[7], o: 1, c: 1.1 };
  const a = ohlcvAnomaly([...cs].reverse());
  assert.equal(a.ratio, 2);
  assert.equal(a.priceChangePct, 10);
});

// ------------------------------------------------------------------- trades

test("tradeFlow sums observed flow, wallets and shares", () => {
  const f = tradeFlow(trades([
    ["buy", 600, "A"], ["buy", 400, "B"], ["sell", 250, "C"], ["sell", 250, "A"],
  ]));
  assert.equal(f.status, "ok");
  assert.deepEqual([f.buyUsd, f.sellUsd, f.netUsd, f.totalUsd], [1000, 500, 500, 1500]);
  assert.equal(f.netFlowRatio, 0.333333); // gate precision, not 2dp
  assert.deepEqual([f.activeWallets, f.buyingWallets, f.sellingWallets, f.roundTripWallets], [3, 2, 2, 1]);
  assert.equal(f.largestWalletShare, 0.566667); // A: 850/1500
  assert.ok(f.window.from < f.window.to);
});

test("tradeFlow can be restricted to a cohort, by address or object", () => {
  const ts = trades([["buy", 600, "A"], ["buy", 400, "B"], ["sell", 100, "A"]]);
  assert.equal(tradeFlow(ts, ["A"]).netUsd, 500);
  assert.equal(tradeFlow(ts, [{ wallet: "B" }]).buyUsd, 400);
  assert.equal(tradeFlow(ts, new Set(["Z"])).status, "insufficient");
});

test("tradeFlow ignores junk rows and reports missing vs empty", () => {
  const f = tradeFlow([{ kind: "buy", volumeUsd: "lots" }, { kind: "??", volumeUsd: 5 },
    null, { kind: "sell", volumeUsd: -3 }, { kind: "buy", volumeUsd: 100, wallet: "A" }]);
  assert.equal(f.trades, 1);
  assert.equal(f.invalidTrades, 4);
  assert.equal(tradeFlow(null).status, "missing");
  assert.equal(tradeFlow([]).status, "insufficient");
  assert.equal(tradeFlow({ status: "error" }).status, "missing");
});

// ------------------------------------------------------------------- wallet

const goodWallet = {
  realizedPnlUsd: 9_000,
  token_stats: [
    { realized_pnl_usd: 4000, total_buy_count: 3, total_sell_count: 2, total_bought_usd: 5000, total_sold_usd: 9000 },
    { realized_pnl_usd: 3000, total_buy_count: 2, total_sell_count: 1, total_bought_usd: 4000, total_sold_usd: 7000 },
    { realized_pnl_usd: 2000, total_buy_count: 2, total_sell_count: 1, total_bought_usd: 3000, total_sold_usd: 5000 },
    { realized_pnl_usd: 1000, total_buy_count: 1, total_sell_count: 1, total_bought_usd: 2000, total_sold_usd: 3000 },
    { realized_pnl_usd: -500, total_buy_count: 2, total_sell_count: 1, total_bought_usd: 2000, total_sold_usd: 1500 },
    { realized_pnl_usd: -500, total_buy_count: 1, total_sell_count: 1, total_bought_usd: 1000, total_sold_usd: 500 },
    { realized_pnl_usd: 0, total_buy_count: 1, total_sell_count: 0, total_bought_usd: 1000, total_sold_usd: 0 },
  ],
};

test("walletStats: token win rate is sold-and-profitable over sold", () => {
  const s = walletStats(goodWallet);
  assert.equal(s.soldTokens, 6); // unsold token excluded from both sides
  assert.equal(s.winningSoldTokens, 4);
  assert.equal(s.tokenWinRate, 0.666667); // 2dp would move qualification gates
  assert.equal(s.tokenWinRatePct, 66.67);
  assert.equal(s.boughtUsd, 18_000);
  assert.equal(s.returnOnBought, 0.5);
  assert.equal(s.tradeCount, 19);
  assert.equal(s.profitConcentration, 0.4); // 4000 / 10000 positive
  assert.equal(s.noBuyProfitShare, 0);
});

test("walletStats: no sold tokens means null win rate, not 0%", () => {
  const s = walletStats([{ realized_pnl_usd: 0, total_buy_count: 2, total_sell_count: 0 }]);
  assert.equal(s.tokenWinRate, null);
  assert.equal(walletStats(null).realizedPnlUsd, null);
  assert.equal(walletStats(null).tokenWinRate, null);
});

test("walletStats unwraps CoinGecko envelopes and sums rows without a total", () => {
  const s = walletStats({ data: { attributes: { token_stats: [
    { realized_pnl_usd: "100", total_buy_count: 1, total_sell_count: 1, total_bought_usd: 50 },
    { realized_pnl_usd: -40, total_buy_count: 1, total_sell_count: 1, total_bought_usd: 50 },
  ] } } });
  assert.equal(s.realizedPnlUsd, 60);
  assert.equal(s.realizedPnlSource, "sum of token rows");
  assert.equal(s.tokenWinRate, 0.5);
});

test("walletStats exposes transfer-in shaped profit", () => {
  const s = walletStats({ token_stats: [
    { realized_pnl_usd: 9000, total_buy_count: 0, total_sell_count: 1, total_bought_usd: 0 },
    { realized_pnl_usd: 1000, total_buy_count: 2, total_sell_count: 1, total_bought_usd: 1000 },
  ] });
  assert.equal(s.soldWithoutBuys, 1);
  assert.equal(s.noBuyProfitShare, 0.9);
  assert.equal(s.noBuySoldShare, 0.5);
});

test("qualifyWallet passes a real record and shows every check", () => {
  const q = qualifyWallet(walletStats(goodWallet));
  assert.equal(q.qualified, true);
  assert.deepEqual(q.failed, []);
  assert.equal(q.checks.length, 7);
  assert.equal(q.reasons.length, 7);
  for (const c of q.checks) assert.ok(c.threshold && c.explanation);
});

test("qualifyWallet rejects thin, transfer-in, one-hit and bot-shaped records", () => {
  const thin = qualifyWallet(walletStats({ token_stats: [
    { realized_pnl_usd: 5000, total_buy_count: 1, total_sell_count: 1, total_bought_usd: 100 }] }));
  assert.equal(thin.qualified, false);
  assert.ok(thin.failed.includes("sold_tokens") && thin.failed.includes("profit_concentration"));

  const airdropRows = Array.from({ length: 6 }, () =>
    ({ realized_pnl_usd: 1000, total_buy_count: 0, total_sell_count: 1, total_bought_usd: 0 }));
  const airdrop = qualifyWallet(walletStats({ token_stats: airdropRows }));
  assert.equal(airdrop.qualified, false);
  assert.ok(airdrop.failed.includes("no_buy_profit") && airdrop.failed.includes("no_buy_sold"));

  const botRows = Array.from({ length: 6 }, () =>
    ({ realized_pnl_usd: 1000, total_buy_count: 4000, total_sell_count: 4000, total_bought_usd: 1000 }));
  assert.ok(qualifyWallet(walletStats({ token_stats: botRows })).failed.includes("activity"));

  const loser = qualifyWallet(walletStats({ realizedPnlUsd: -1, token_stats: goodWallet.token_stats }));
  assert.ok(loser.failed.includes("realized_pnl"));
  assert.equal(qualifyWallet(null).qualified, false); // unverifiable never passes
});

// ------------------------------------------------------------------ holders

test("holderGrowth measures first to latest, sorted, with span", () => {
  const g = holderGrowth([
    { t: NOW, holders: 1200 }, { t: NOW - 24 * H, holders: 1000 }, { t: NOW - 12 * H, holders: 1100 },
  ]);
  assert.deepEqual([g.status, g.change, g.changePct, g.spanHours], ["ok", 200, 20, 24]);
});

test("holderGrowth: one point, zero base, missing, tuples", () => {
  assert.equal(holderGrowth([{ t: NOW, holders: 10 }]).status, "insufficient");
  const zero = holderGrowth([{ t: NOW - H, holders: 0 }, { t: NOW, holders: 50 }]);
  assert.equal(zero.changePct, null);
  assert.equal(holderGrowth(null).status, "missing");
  assert.equal(holderGrowth({ points: [[NOW - H, 10], [NOW, 15]] }).changePct, 50);
  assert.equal(holderGrowth({ status: "unavailable" }).status, "missing");
});

// ------------------------------------------------------------------ scanner

test("screenPool: proxy excludes the last hour from the baseline", () => {
  // h1 20k; preceding 23h = 220k -> 9565.2/h -> 2.09x
  assert.equal(screenPool(pool(), NOW).volumeAccelerationProxy, 2.09);
  assert.equal(screenPool(pool(), NOW).buyPressureH1, 0.7);
  assert.equal(screenPool(pool(), NOW).extensionPct, 15);
});

test("screenPool: young pool or no prior volume gives no proxy multiple", () => {
  const young = screenPool(pool({ poolCreatedAt: new Date(NOW - H / 2).toISOString() }), NOW);
  assert.equal(young.volumeAccelerationProxy, null);
  assert.equal(byKey(young.early.components, "volume_acceleration").status, "insufficient");
  const allNow = screenPool(pool({ volumeUsd: { h1: 50_000, h6: 50_000, h24: 50_000 } }), NOW);
  assert.equal(allNow.volumeAccelerationProxy, null);
});

test("screenPool: detail-only data is visibly missing and alpha is not renormalized", () => {
  const s = screenPool(pool(), NOW);
  for (const k of ["net_trade_flow", "holder_growth"])
    assert.equal(byKey(s.early.components, k).status, "missing");
  assert.equal(byKey(s.momentum.components, "volume_anomaly").status, "missing");
  const smart = byKey(s.alpha.components, "smart_money");
  assert.deepEqual([smart.status, smart.points, smart.max], ["missing", 0, 25]);
  // Weights still total 100 and the score is the plain sum.
  assert.equal(s.alpha.components.reduce((a, c) => a + c.max, 0), 100);
  assert.ok(Math.abs(s.alpha.score - s.alpha.components.reduce((a, c) => a + c.points, 0)) < 0.05);
  assert.ok(s.alpha.score < 60, "scanner data cannot earn a near-perfect alpha");
  assert.ok(s.confidence.missing.length >= 5);
  assert.ok(s.confidence.score <= 45);
});

test("screenPool: alpha weights are exactly 30/25/25/10/10", () => {
  assert.deepEqual({ ...ALPHA_WEIGHTS }, {
    earlyAccumulation: 30, smartMoney: 25, volumeMomentum: 25,
    liquidityQuality: 10, priceExtensionDiscipline: 10,
  });
  assert.deepEqual(screenPool(pool(), NOW).alpha.components.map((c) => c.max), [30, 25, 25, 10, 10]);
});

test("screenPool: extension discipline punishes a token that already ran", () => {
  const calm = screenPool(pool(), NOW);
  const ran = screenPool(pool({ priceChangePct: { h1: 180, h6: 250, h24: 400 } }), NOW);
  assert.equal(byKey(calm.alpha.components, "price_extension_discipline").points, 10);
  assert.equal(byKey(ran.alpha.components, "price_extension_discipline").points, 0);
  assert.equal(byKey(ran.early.components, "price_extension").points, 0);
  const crashed = screenPool(pool({ priceChangePct: { h1: -85, h6: -90, h24: -95 } }), NOW);
  assert.equal(byKey(crashed.alpha.components, "price_extension_discipline").points, 0);
});

test("screenPool: tiny transaction sample is insufficient, not 100% buy pressure", () => {
  const s = screenPool(pool({ transactions: { h1: { buys: 3, sells: 0, buyers: 3, sellers: 0 } } }), NOW);
  assert.equal(byKey(s.early.components, "buy_pressure").status, "insufficient");
  assert.equal(byKey(s.early.components, "buy_pressure").points, 0);
});

test("screenPool: thin reserve triggers a hard gate and raises the level", () => {
  const s = screenPool(pool({ reserveUsd: 3_000 }), NOW);
  assert.ok(s.risk.triggeredGates.includes("thin_reserve"));
  assert.equal(s.risk.level, "high");
  assert.ok(s.risk.flags.some((f) => f.key === "thin_reserve" && f.threshold && f.source));
  assert.ok(s.risk.unknown.length > 0, "unchecked risk items stay visible");
});

test("screenPool survives an empty / junk pool without inventing numbers", () => {
  for (const p of [{}, null, { reserveUsd: "deep", volumeUsd: { h1: true }, priceChangePct: null }]) {
    const s = screenPool(p, NOW);
    assert.equal(s.alpha.score, 0);
    assert.equal(s.buyPressureH1, null);
    assert.equal(s.volumeAccelerationProxy, null);
    assert.equal(s.extensionPct, null);
    s.alpha.components.forEach(componentShape);
  }
});

// ------------------------------------------------------------------- detail

const cohortWallet = (wallet, over = {}) => ({
  wallet, realizedPnlUsd: 20_000, tokenWinRate: 0.6, soldTokens: 12, boughtUsd: 40_000,
  returnOnBought: 0.5, qualified: true, reasons: [], currentFlowUsd: 0, currentBuys: 0, currentSells: 0,
  ...over,
});

const fullDetail = (over = {}) => ({
  pool: pool(),
  ohlcv: candles(Array(23).fill(10_000).concat(40_000)),
  trades: manyBuys(30).concat(trades([["sell", 300, "S1"], ["sell", 320, "S2"]])),
  tokenInfo: {
    holderCount: 1200, top10Pct: 25, developerPct: 1,
    mintAuthority: null, freezeAuthority: null, websites: ["https://example.invalid"],
  },
  holdersChart: [{ t: NOW - 24 * H, holders: 1000 }, { t: NOW, holders: 1200 }],
  topHolders: [{ address: "H1", pct: 6 }, { address: "H2", pct: 4 }],
  liquidityEvents: [{ kind: "add", amountUsd: 5_000, at: NOW - H }],
  mintRpc: { mintAuthority: null, freezeAuthority: null, supply: "1000000", decimals: 6 },
  smartMoney: {
    status: "ok", coverage: "fixture",
    cohort: Array.from({ length: 10 }, (_, i) =>
      cohortWallet(`C${i}`, i < 5 ? { currentBuys: 2, currentFlowUsd: 600 } : {})),
    flow: { netUsd: 3_000, buyUsd: 3_000, sellUsd: 0, activeWallets: 5, buyingWallets: 5, sellingWallets: 0, window: "fetched trades" },
  },
  nowMs: NOW, fetchedAt: new Date(NOW - 5 * 60_000).toISOString(),
  ...over,
});

test("analyzeDetail: full data scores every panel and sums honestly", () => {
  const a = analyzeDetail(fullDetail());
  assert.equal(a.momentum.anomaly.ratio, 4);
  assert.equal(byKey(a.early.components, "volume_baseline").points, 25);
  assert.equal(byKey(a.early.components, "holder_growth").status, "ok");
  assert.ok(a.early.score > 70 && a.smartMoney.score > 70 && a.momentum.score > 60);
  assert.ok(a.alpha.score > 65 && a.alpha.score <= 100);
  assert.ok(Math.abs(a.alpha.score - a.alpha.components.reduce((s, c) => s + c.points, 0)) < 0.05);
  assert.equal(a.risk.triggeredGates.length, 0);
  assert.ok(a.confidence.score > 85);
  assert.deepEqual(a.facts.mintAuthority, false);
  for (const panel of [a.early, a.momentum, a.smartMoney, a.risk, a.alpha, a.confidence]) {
    panel.components.forEach(componentShape);
    assert.ok(panel.score >= 0 && panel.score <= 100);
  }
  assert.equal(a.early.components.reduce((s, c) => s + c.max, 0), 100);
  assert.equal(a.risk.components.reduce((s, c) => s + c.max, 0), 100);
  assert.equal(a.confidence.components.reduce((s, c) => s + c.max, 0), 100);
});

test("analyzeDetail: missing cohort scores 0 of 25, other weights unchanged", () => {
  const full = analyzeDetail(fullDetail());
  const noCohort = analyzeDetail(fullDetail({
    smartMoney: { status: "unavailable", reason: "Analyst key not configured.", cohort: [], flow: null },
  }));
  const c = byKey(noCohort.alpha.components, "smart_money");
  assert.deepEqual([c.status, c.points, c.max], ["missing", 0, 25]);
  assert.match(c.explanation, /Analyst key not configured/);
  for (const k of ["early_accumulation", "volume_momentum", "liquidity_quality", "price_extension_discipline"])
    assert.equal(byKey(noCohort.alpha.components, k).points, byKey(full.alpha.components, k).points, k);
  assert.ok(noCohort.alpha.score < full.alpha.score - 15);
  assert.ok(noCohort.confidence.score < full.confidence.score);
  assert.ok(noCohort.report.unknown.some((u) => /cohort/i.test(u)));
});

test("analyzeDetail: cohort flow can be derived by matching qualified wallets to trades", () => {
  const a = analyzeDetail(fullDetail({
    trades: trades([["buy", 2000, "C0"], ["buy", 1500, "C1"], ["sell", 500, "C2"],
      ["buy", 99_000, "UNQUALIFIED"], ["buy", 99_000, "STRANGER"]]),
    smartMoney: {
      status: "ok", flow: null,
      cohort: [cohortWallet("C0", { currentBuys: 1 }), cohortWallet("C1", { currentBuys: 1 }),
        cohortWallet("C2", { currentSells: 1 }), cohortWallet("UNQUALIFIED", { qualified: false })],
    },
  }));
  assert.equal(a.smartMoney.flow.netUsd, 3000); // strangers and unqualified excluded
  assert.equal(a.smartMoney.flow.buyingWallets, 2);
  assert.equal(a.smartMoney.qualifiedWallets, 3);
});

test("analyzeDetail: net-selling cohort earns no net-flow points and is flagged", () => {
  const a = analyzeDetail(fullDetail({
    smartMoney: { status: "ok", cohort: [cohortWallet("C0", { currentSells: 3 })],
      flow: { netUsd: -4_000, buyUsd: 0, sellUsd: 4_000, activeWallets: 1, buyingWallets: 0, sellingWallets: 1, window: "fetched" } },
  }));
  assert.equal(byKey(a.smartMoney.components, "cohort_net_flow").points, 0);
  assert.equal(byKey(a.smartMoney.components, "cohort_breadth").points, 0);
  assert.ok(a.smartMoney.flags.some((f) => f.key === "cohort_net_selling"));
  assert.ok(a.report.negative.some((n) => /cohort/i.test(n)));
});

test("analyzeDetail: one tiny cohort buy is not strong smart-money evidence", () => {
  const a = analyzeDetail(fullDetail({
    smartMoney: { status: "ok", cohort: [cohortWallet("C0", { currentBuys: 1 })],
      flow: { netUsd: 10, buyUsd: 10, sellUsd: 0, activeWallets: 1, buyingWallets: 1, sellingWallets: 0, window: "fetched" } },
  }));
  assert.ok(byKey(a.smartMoney.components, "cohort_net_flow").points < 1);
  assert.ok(a.smartMoney.score < 45);
});

test("analyzeDetail: freeze authority is a hard gate momentum cannot offset", () => {
  const a = analyzeDetail(fullDetail({ mintRpc: { mintAuthority: null, freezeAuthority: "Freezer111" } }));
  assert.ok(a.risk.triggeredGates.includes("freeze_authority"));
  assert.ok(["high", "severe"].includes(a.risk.level));
  const f = a.risk.flags.find((x) => x.key === "freeze_authority");
  assert.deepEqual(Object.keys(f).sort(), ["evidence", "key", "label", "severity", "source", "threshold"]);
  assert.match(f.source, /Solana RPC/);
  assert.match(a.report.conclusion, /freeze_authority/);
  assert.ok(a.alpha.score > 65, "alpha stays separate instead of silently absorbing risk");
});

test("analyzeDetail: absent authority is unknown, present-and-null is revoked", () => {
  const unknown = analyzeDetail(fullDetail({ tokenInfo: { holderCount: 10 }, mintRpc: null }));
  assert.equal(unknown.facts.freezeAuthority, null);
  assert.equal(byKey(unknown.risk.components, "authorities").status, "missing");
  assert.ok(!unknown.risk.triggeredGates.includes("freeze_authority"));
  const revoked = analyzeDetail(fullDetail());
  assert.equal(revoked.facts.freezeAuthority, false);
  assert.equal(byKey(revoked.risk.components, "authorities").points, 0);
});

test("analyzeDetail: concentration, developer and removal gates", () => {
  const a = analyzeDetail(fullDetail({
    tokenInfo: { holderCount: 50, top10Pct: 88, developerPct: 45, mintAuthority: "Minter", freezeAuthority: null },
    topHolders: [{ address: "H1", pct: 40 }],
    liquidityEvents: [{ kind: "remove", amountUsd: 60_000, at: NOW - H }],
    mintRpc: null,
  }));
  for (const g of ["top10_concentration", "developer_holding", "liquidity_removal"])
    assert.ok(a.risk.triggeredGates.includes(g), g);
  assert.ok(a.risk.flags.some((f) => f.key === "mint_authority"));
  assert.ok(a.risk.flags.some((f) => f.key === "largest_holder"));
  assert.ok(a.risk.score > 50);
  a.risk.flags.forEach((f) => assert.ok(f.evidence && f.threshold && f.source && f.severity));
});

test("analyzeDetail: raw CoinGecko token-info shape is understood", () => {
  const a = analyzeDetail(fullDetail({
    tokenInfo: { data: { attributes: {
      holders: { count: 777, distribution_percentage: { top_10: "42.5", "11_20": "10" } },
      mint_authority: null, freeze_authority: null,
    } } },
    topHolders: null, mintRpc: null,
  }));
  assert.equal(a.facts.holderCount, 777);
  assert.equal(a.facts.top10Pct, 42.5);
  assert.equal(a.facts.mintAuthority, false);
});

test("analyzeDetail: suspicious patterns are indicators, never proof of wash trading", () => {
  const washShaped = trades([
    ...Array.from({ length: 15 }, () => ["buy", 1000, "WHALE"]),
    ...Array.from({ length: 15 }, () => ["sell", 1000, "WHALE"]),
  ]);
  const a = analyzeDetail(fullDetail({ trades: washShaped }));
  const keys = a.momentum.suspiciousIndicators.map((i) => i.key);
  assert.ok(keys.includes("wallet_dominance") && keys.includes("round_trip_wallets"));
  assert.ok(byKey(a.risk.components, "suspicious_activity").points > 0);
  const text = JSON.stringify(a);
  assert.doesNotMatch(text, /wash trading (detected|confirmed|proven)|is wash trading/i);
  assert.match(a.momentum.note, /do not prove wash trading/);
});

test("analyzeDetail: insufficient OHLCV history stays insufficient in both panels", () => {
  const a = analyzeDetail(fullDetail({ ohlcv: candles([100, 100, 50_000]) }));
  assert.equal(byKey(a.early.components, "volume_baseline").status, "insufficient");
  assert.equal(byKey(a.momentum.components, "volume_anomaly").points, 0);
  assert.ok(a.report.unknown.some((u) => /insufficient history/i.test(u)));
});

test("analyzeDetail: unsupported liquidity events are unknown, not zero removals", () => {
  const a = analyzeDetail(fullDetail({ liquidityEvents: { status: "unsupported", reason: "DEX not covered" } }));
  const c = byKey(a.risk.components, "liquidity_events");
  assert.equal(c.status, "missing");
  assert.match(c.explanation, /not absence of removals/);
  assert.equal(a.liquidityFlow, null);
  const none = analyzeDetail(fullDetail({ liquidityEvents: [] }));
  assert.equal(byKey(none.risk.components, "liquidity_events").status, "ok");
});

test("analyzeDetail: confidence falls with staleness and missing panels", () => {
  const fresh = analyzeDetail(fullDetail());
  const stale = analyzeDetail(fullDetail({ fetchedAt: new Date(NOW - 6 * 24 * H).toISOString() }));
  assert.ok(stale.confidence.score < fresh.confidence.score - 10);
  const bare = analyzeDetail({ pool: pool(), nowMs: NOW });
  assert.ok(bare.confidence.score < 30);
  assert.equal(byKey(bare.confidence.components, "freshness").status, "missing");
  assert.match(bare.confidence.note, /Not a probability/);
});

test("analyzeDetail: pool-only detail invents nothing", () => {
  const a = analyzeDetail({ pool: pool(), nowMs: NOW, fetchedAt: NOW });
  assert.equal(a.smartMoney.score, 0);
  assert.equal(byKey(a.early.components, "holder_growth").status, "missing");
  assert.equal(byKey(a.early.components, "net_trade_flow").status, "missing");
  assert.ok(a.report.unknown.length >= 5);
  assert.ok(a.evidence.every((e) => typeof e === "string"));
});

test("analyzeDetail: empty input is a zeroed, explicit report", () => {
  const a = analyzeDetail();
  assert.equal(a.alpha.score, 0);
  assert.ok(a.report.unknown.length > 0);
  assert.match(a.report.headline, /Selected token/);
  assert.match(a.report.conclusion, /no recommendation/);
});

test("report is deterministic and free of recommendations and profit claims", () => {
  const a = analyzeDetail(fullDetail());
  const b = analyzeDetail(fullDetail());
  assert.deepEqual(a, b);
  const text = [a.report.headline, a.report.conclusion, ...a.report.positive,
    ...a.report.negative, ...a.report.unknown].join("\n");
  assert.doesNotMatch(text, /\b(buy|watch|avoid|sell) (this|now|signal)\b|will (rise|moon|pump)|guaranteed|probability of profit is/i);
  assert.match(a.report.conclusion, /not a probability of profit/);
  assert.ok(a.report.positive.length > 0);
  assert.ok(THRESHOLDS.minBaselineCandles >= 5);
});

test("early accumulation needs breadth: holder percentage alone is not a surge", () => {
  const tiny = analyzeDetail(fullDetail({
    holdersChart: [{ t: NOW - H, holders: 4 }, { t: NOW, holders: 6 }],
  }));
  const real = analyzeDetail(fullDetail({
    holdersChart: [{ t: NOW - H, holders: 400 }, { t: NOW, holders: 600 }],
  }));
  assert.ok(byKey(real.early.components, "holder_growth").points >
    byKey(tiny.early.components, "holder_growth").points);
});

// ------------------------------------------- regressions (2026-12-12 audit)
// Each case below failed before the fix; scripts/fuzz-analytics.mjs covers
// the same rules plus 1600 seeded random scenarios.

test("young pool proxy divides by elapsed prior hours, not 23", () => {
  const s = screenPool(pool({
    poolCreatedAt: new Date(NOW - 2 * H).toISOString(),
    volumeUsd: { h1: 10_000, h6: 20_000, h24: 20_000 },
  }), NOW);
  assert.equal(s.volumeAccelerationProxy, 1); // flat $10k/h, was 23x
});

test("a crash in one window is not masked by another window's run-up", () => {
  const s = screenPool(pool({ priceChangePct: { h1: -90, h6: 10, h24: 20 } }), NOW);
  assert.equal(byKey(s.alpha.components, "price_extension_discipline").points, 0);
});

test("impossible counts and magnitudes are invalid, never evidence", () => {
  assert.equal(screenPool(pool({ transactions: { h1: { buys: 100, sells: -50 } } }), NOW).buyPressureH1, null);
  assert.ok(Number.isFinite(median([1e308, 1e308])));
  const a = analyzeDetail({ pool: pool({ reserveUsd: 1e308 }), nowMs: NOW,
    tokenInfo: { top10Pct: 500, developerPct: -5, holderCount: -3 } });
  assert.ok(a.facts.top10Pct <= 100);
  assert.equal(a.facts.developerPct, null);
  assert.equal(a.facts.holderCount, null);
  assert.doesNotMatch(JSON.stringify(a), /NaN|Infinity/);
});

test('authority wording: "no" is revoked, "unknown" and a missing mint are unknown', () => {
  const no = analyzeDetail({ pool: pool(), nowMs: NOW, tokenInfo: { mint_authority: "no", freeze_authority: "no" } });
  assert.deepEqual([no.facts.mintAuthority, no.facts.freezeAuthority], [false, false]);
  const unk = analyzeDetail({ pool: pool(), nowMs: NOW, tokenInfo: { mint_authority: "unknown", freeze_authority: "unknown" } });
  assert.equal(unk.facts.freezeAuthority, null);
  const gone = analyzeDetail({ pool: pool(), nowMs: NOW,
    mintRpc: { exists: false, mintAuthority: null, freezeAuthority: null } });
  assert.deepEqual([gone.facts.mintAuthority, gone.facts.freezeAuthority], [null, null]);
});

test("exact duplicate rows are counted once, in every series", () => {
  const t = { at: NOW, kind: "buy", volumeUsd: 500, wallet: "A", txHash: "same" };
  assert.equal(tradeFlow([t, { ...t }]).trades, 1);
  const cs = candles([100, 100, 100, 100, 100, 100, 100, 400]);
  const dup = ohlcvAnomaly([...cs, { ...cs[cs.length - 1] }]);
  assert.deepEqual([dup.baselineCandles, dup.baselineMedianVolumeUsd, dup.ratio], [7, 100, 4]);
  const ev = { kind: "remove", amountUsd: 30_000, at: NOW - H, txHash: "ev1" };
  assert.equal(analyzeDetail({ pool: pool(), nowMs: NOW, liquidityEvents: [ev, { ...ev }] })
    .liquidityFlow.removedUsd, 30_000);
  assert.equal(holderGrowth([{ t: NOW - H, holders: 100 }, { t: NOW, holders: 150 },
    { t: NOW, holders: 150 }]).points, 2);
  // a timestamp with conflicting values is dropped, not order-dependent
  assert.equal(holderGrowth([{ t: NOW, holders: 10 }, { t: NOW, holders: 99 }]).status, "insufficient");
});

test("cohort: only explicit qualification, reconciled flow, one entry per wallet", () => {
  const w = (wallet, over = {}) => ({ wallet, tokenWinRate: 0.6, currentBuys: 1, currentSells: 0, ...over });
  const absent = analyzeDetail({ pool: pool(), nowMs: NOW, smartMoney: { status: "ok",
    cohort: [w("C0")], flow: { netUsd: 5000, buyUsd: 5000, sellUsd: 0, activeWallets: 1, buyingWallets: 1, sellingWallets: 0 } } });
  assert.deepEqual([absent.smartMoney.qualifiedWallets, absent.smartMoney.score], [0, 0]);
  const lying = analyzeDetail({ pool: pool(), nowMs: NOW, smartMoney: { status: "ok",
    cohort: [w("C0", { qualified: true }), w("C0", { qualified: true })],
    flow: { netUsd: 999_999, buyUsd: 100, sellUsd: 0, activeWallets: 50, buyingWallets: 50, sellingWallets: 0 } } });
  assert.equal(lying.smartMoney.qualifiedWallets, 1);
  assert.deepEqual([lying.smartMoney.flow.netUsd, lying.smartMoney.flow.buyingWallets], [100, 1]);
  const conf = (cohort) => byKey(analyzeDetail({ pool: pool(), nowMs: NOW, fetchedAt: NOW,
    smartMoney: { status: "ok", cohort, flow: null } }).confidence.components, "smart_money").points;
  assert.ok(conf([w("C0", { qualified: true })]) >= conf([w("C0", { qualified: false })]));
});

test("rounding never moves a gate", () => {
  const s = walletStats({ token_stats: [
    { realized_pnl_usd: 904, total_buy_count: 1, total_sell_count: 1, total_bought_usd: 100 },
    { realized_pnl_usd: 96, total_buy_count: 1, total_sell_count: 1, total_bought_usd: 100 },
  ] });
  assert.ok(s.profitConcentration > 0.9); // was 0.90, passing a <= 0.9 gate
  const a = analyzeDetail({ pool: pool(), nowMs: NOW, tokenInfo: { top10Pct: 79.996, holderCount: 100 } });
  assert.ok(!a.risk.triggeredGates.includes("top10_concentration"));
});

test("truncated, zero-dollar and unreadable data do not look clean", () => {
  const one = analyzeDetail({ pool: pool(), nowMs: NOW,
    tokenInfo: { holderCount: 1000 }, topHolders: [{ address: "H1", pct: 6 }] });
  assert.equal(one.facts.top10Pct, null);
  const zero = analyzeDetail({ pool: pool(), nowMs: NOW,
    trades: Array.from({ length: 20 }, (_, i) => ({ at: NOW - i, kind: "buy", volumeUsd: 0, wallet: `W${i}`, txHash: `z${i}` })) });
  assert.notEqual(byKey(zero.early.components, "net_trade_flow").status, "ok");
  assert.notEqual(byKey(zero.risk.components, "suspicious_activity").status, "ok");
  const junk = analyzeDetail({ pool: pool(), nowMs: NOW, liquidityEvents: [{ kind: "???", amountUsd: 50_000 }] });
  assert.equal(byKey(junk.risk.components, "liquidity_events").status, "missing");
  assert.equal(byKey(analyzeDetail({ pool: pool(), nowMs: NOW, tokenInfo: { websites: [""] } })
    .risk.components, "metadata").points, 5);
  assert.notEqual(byKey(analyzeDetail({ pool: pool(), nowMs: NOW,
    fetchedAt: new Date(NOW + 7 * 24 * H).toISOString() }).confidence.components, "freshness").status, "ok");
  assert.equal(tradeFlow([{ at: NOW, kind: "buy/sell", volumeUsd: 100, wallet: "A" }]).trades, 0);
  assert.equal(tradeFlow([{ at: NOW, kind: "buy", volumeUsd: 100, wallet: "A" }], "A").trades, 0);
  const noCounts = walletStats({ token_stats: Array.from({ length: 6 }, () => ({ realized_pnl_usd: 1000, total_sell_count: 1 })) });
  assert.equal(noCounts.tradeCount, null);
  assert.ok(qualifyWallet(noCounts).failed.includes("activity"));
});

test("quote token: base-only pool fields are not scored, symmetric data is", () => {
  const quotePool = pool({
    base: { mint: "BaseMint", symbol: "BASE", name: "Base" },
    quote: { mint: "QuoteMint", symbol: "QUOT", name: "Quote" },
    priceChangePct: { h1: 180, h6: 250, h24: 400 },
    transactions: { h1: { buys: 95, sells: 5, buyers: 90, sellers: 5 } },
  });
  for (const extra of [{ mint: "QuoteMint" }, { token: { mint: "QuoteMint" } },
    { tokenInfo: { mint: "QuoteMint", holderCount: 100 } }, { inverted: true }]) {
    const a = analyzeDetail({ pool: quotePool, nowMs: NOW, fetchedAt: NOW,
      ohlcv: candles([100, 100, 100, 100, 100, 100, 100, 400]), ...extra });
    assert.equal(a.orientation.inverted, true);
    assert.notEqual(byKey(a.early.components, "buy_pressure").status, "ok");
    assert.notEqual(byKey(a.momentum.components, "multi_window_momentum").status, "ok");
    assert.equal(byKey(a.alpha.components, "price_extension_discipline").points, 0);
    assert.deepEqual([a.buyPressureH1, a.extensionPct], [null, null]);
    assert.equal(byKey(a.momentum.components, "volume_anomaly").status, "ok"); // pool USD volume
    assert.equal(byKey(a.alpha.components, "liquidity_quality").status, "ok"); // pool reserve
    assert.match(a.report.headline, /^QUOT:/);
    assert.ok(a.report.unknown.some((u) => /quote token/i.test(u)));
  }
  const base = analyzeDetail({ pool: quotePool, nowMs: NOW, mint: "BaseMint" });
  assert.equal(base.orientation.inverted, false);
  assert.equal(base.extensionPct, 400);
});
