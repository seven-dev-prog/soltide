#!/usr/bin/env node
// Deterministic backend fuzz/audit harness. NO external network: every
// upstream call is a stub fetchImpl, the only sockets are to a local server
// instance on 127.0.0.1 with a temp fixture (fresh snapshot, so refresh is
// in cooldown; no valid-mint token request is ever made to it).
// Fixed seed => the exact same scenarios on every run. Exit 1 on any failure.
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchSnapshot, fetchTokenDetail, isBase58, num, normalizeHoldersChart,
         normalizeLiquidityEvents, normalizeOhlcv, normalizePools,
         normalizeTokenInfo, normalizeTopHolders, normalizeTrades }
  from "../lib/coingecko.mjs";

const SEED = 20261212;
let s = SEED >>> 0;
const rnd = () => { // mulberry32
  s = (s + 0x6d2b79f5) >>> 0; let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (a) => a[Math.floor(rnd() * a.length)];
const KEY = "TEST-KEY-FUZZ-123";
const MINT = "A".repeat(32), QUOTE = "B".repeat(32), POOL = "C".repeat(32);
const W1 = "D".repeat(32), W2 = "E".repeat(32), OTHER = "F".repeat(32);
const failures = []; const counts = {};
async function scenario(cat, id, fn) {
  counts[cat] = (counts[cat] || 0) + 1;
  try { await fn(); } catch (e) { failures.push(`${cat}#${id}: ${e.message}`); }
}
const ok = (c, m) => { if (!c) throw new Error(m); };
function finiteDeep(v, path = "$") {
  if (typeof v === "number") ok(Number.isFinite(v), `non-finite at ${path}`);
  else if (Array.isArray(v)) v.forEach((x, i) => finiteDeep(x, `${path}[${i}]`));
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) finiteDeep(x, `${path}.${k}`);
}
const clean = (v) => { finiteDeep(v);
  ok(!JSON.stringify(v ?? null).includes(KEY), "dummy key leaked in output"); };
const isDate = (v) => typeof v === "string" && Number.isFinite(Date.parse(v));
const nonNegOrNull = (v) => v === null || (typeof v === "number" && v >= 0);
const posOrNull = (v) => v === null || (typeof v === "number" && v > 0);
const pctOrNull = (v) => v === null || (typeof v === "number" && v >= 0 && v <= 100);
const addrOrNull = (v) => v === null || isBase58(v);

// ------------------------------------------------------------ base fixtures
// Shapes copied from the real keyless snapshot / documented Analyst shapes.
const poolPayload = () => ({
  data: [{ id: `solana_${POOL}`, type: "pool", attributes: {
    base_token_price_usd: "0.0519", address: POOL, name: "TIDE / SOL",
    pool_created_at: "2026-12-11T13:04:51Z", fdv_usd: "4546441.08",
    market_cap_usd: "0.0", reserve_in_usd: "125721.68",
    price_change_percentage: { m5: "-3.42", m15: "1", m30: "4.4", h1: "5.06", h6: "28.6", h24: "28.6" },
    transactions: Object.fromEntries(["m5","m15","m30","h1","h6","h24"].map((w) =>
      [w, { buys: 20, sells: 10, buyers: 16, sellers: 9 }])),
    volume_usd: { m5: "14594.3", m15: "67379.9", m30: "133544.5", h1: "375498.05", h6: "4631158.03", h24: "4631158.03" },
  }, relationships: {
    base_token: { data: { id: `solana_${MINT}`, type: "token" } },
    quote_token: { data: { id: `solana_${QUOTE}`, type: "token" } },
    dex: { data: { id: "pumpswap", type: "dex" } } } }],
  included: [
    { id: `solana_${MINT}`, type: "token", attributes: { address: MINT, name: "Tide", symbol: "TIDE", coingecko_coin_id: "tide-x" } },
    { id: `solana_${QUOTE}`, type: "token", attributes: { address: QUOTE, name: "SOL", symbol: "SOL" } },
    { id: "pumpswap", type: "dex", attributes: { name: "PumpSwap" } } ] });
const tradeRow = (wallet, from, to, usd, at) => ({ attributes: {
  block_timestamp: at, kind: "buy", volume_in_usd: String(usd),
  tx_from_address: wallet, tx_hash: "sig", from_token_address: from,
  to_token_address: to, price_from_in_usd: "0.05", price_to_in_usd: "0.05",
  pool_address: POOL, is_anomalous: false } });
const tradesPayload = () => ({ data: [
  tradeRow(W1, QUOTE, MINT, 1000, "2026-12-12T01:10:00Z"),
  tradeRow(W2, MINT, QUOTE, 200, "2026-12-12T01:20:00Z")] });
const infoPayload = () => ({ data: { attributes: {
  address: MINT, name: "Tide", symbol: "TIDE", decimals: 6, gt_score: 72.7,
  gt_score_details: { pool: 77, holders: 81 }, gt_verified: false,
  holders: { count: 1400, last_updated: "2026-12-11T03:08:40Z",
    distribution_percentage: { top_10: "32.95", "11_20": "7.14", "21_40": "9.50", rest: "50.41" } },
  mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown",
  developer_address: W2, developer_holding_percentage: "10.72",
  websites: ["https://example.com"], categories: ["meme"],
  launchpad_details: { graduation_percentage: "80", completed: false } } } });
const BASES = {
  pools: poolPayload, trades: tradesPayload, tokenInfo: infoPayload,
  ohlcv: () => ({ data: { attributes: { ohlcv_list: [
    [1765500000, 0.04, 0.05, 0.039, 0.048, 12000],
    [1765499100, 0.038, 0.041, 0.037, 0.04, 3000],
    [1765500900, "0.05", "0.06", "0.049", "0.055", "900"]] } } }),
  holdersChart: () => ({ data: { attributes: { token_holders_list: [
    ["2026-12-10T00:00:00.000Z", 1000], ["2026-12-11T00:00:00.000Z", 1400]] } } }),
  topHolders: () => ({ data: { attributes: { holders: [
    { rank: 1, address: W1, amount: "100", percentage: "12.5", value: "5000" },
    { rank: 2, address: W2, amount: "50", percentage: "6.25", value: "2500" }] } } }),
  liquidity: () => ({ data: [
    { attributes: { block_timestamp: "2026-12-12T01:00:00Z", kind: "add",
      volume_in_usd: "5000", tx_from_address: W1, tx_hash: "s1" } },
    { attributes: { block_timestamp: "2026-12-12T02:00:00Z", kind: "remove",
      volume_in_usd: "900", tx_from_address: W2, tx_hash: "s2" } }] }),
};
const EVIL = [null, 0, -5, -0.001, 1e308, 123, true, false, "", "  ", "abc",
  "0x10", "0b11", "1e999", "Infinity", "NaN", "12%", "$1,234.5", "1,2,3",
  "2026-13-99T99:99:99Z", "not-a-date", "../../etc/passwd", "javascript:alert(1)",
  "__proto__", "constructor", {}, [], [null], [null, "x"], { a: 1 },
  "999999999999999999999", "-42", "150", "100.5", Number.NaN, Infinity,
  "solana_" + "z".repeat(200), "A".repeat(31), "0".repeat(40)];
const PATHS = {
  pools: [["data"], ["included"], ["data",0], ["data",0,"id"], ["data",0,"attributes"],
    ["data",0,"attributes","address"], ["data",0,"attributes","volume_usd"],
    ["data",0,"attributes","volume_usd","h1"], ["data",0,"attributes","transactions","h1"],
    ["data",0,"attributes","transactions","h1","buys"], ["data",0,"attributes","pool_created_at"],
    ["data",0,"attributes","reserve_in_usd"], ["data",0,"attributes","base_token_price_usd"],
    ["data",0,"attributes","price_change_percentage","h24"], ["data",0,"relationships"],
    ["data",0,"relationships","base_token","data","id"], ["data",0,"relationships","dex","data","id"],
    ["included",0], ["included",0,"attributes","address"],
    ["included",0,"attributes","coingecko_coin_id"], ["included",2,"attributes","name"]],
  trades: [["data"], ["data",0], ["data",0,"attributes"], ["data",0,"attributes","kind"],
    ["data",0,"attributes","block_timestamp"], ["data",0,"attributes","volume_in_usd"],
    ["data",0,"attributes","from_token_address"], ["data",0,"attributes","to_token_address"],
    ["data",0,"attributes","tx_from_address"], ["data",0,"attributes","price_to_in_usd"],
    ["data",0,"attributes","pool_address"], ["data",1,"attributes","volume_in_usd"]],
  ohlcv: [["data"], ["data","attributes","ohlcv_list"],
    ["data","attributes","ohlcv_list",0], ["data","attributes","ohlcv_list",0,0],
    ["data","attributes","ohlcv_list",0,1], ["data","attributes","ohlcv_list",0,5],
    ["data","attributes","ohlcv_list",1,4]],
  tokenInfo: [["data"], ["data","attributes"], ["data","attributes","address"],
    ["data","attributes","holders"], ["data","attributes","holders","count"],
    ["data","attributes","holders","distribution_percentage","top_10"],
    ["data","attributes","developer_holding_percentage"], ["data","attributes","developer_address"],
    ["data","attributes","websites"], ["data","attributes","gt_score"],
    ["data","attributes","gt_score_details"], ["data","attributes","mint_authority"],
    ["data","attributes","is_honeypot"], ["data","attributes","launchpad_details"],
    ["data","attributes","decimals"], ["data","attributes","coingecko_coin_id"]],
  holdersChart: [["data"], ["data","attributes","token_holders_list"],
    ["data","attributes","token_holders_list",0], ["data","attributes","token_holders_list",0,0],
    ["data","attributes","token_holders_list",0,1], ["data","attributes","token_holders_list",1,1]],
  topHolders: [["data"], ["data","attributes","holders"], ["data","attributes","holders",0],
    ["data","attributes","holders",0,"address"], ["data","attributes","holders",0,"percentage"],
    ["data","attributes","holders",0,"rank"], ["data","attributes","holders",1,"value"]],
  liquidity: [["data"], ["data",0], ["data",0,"attributes","kind"],
    ["data",0,"attributes","block_timestamp"], ["data",0,"attributes","volume_in_usd"],
    ["data",1,"attributes","tx_from_address"]],
};
function setPath(o, path, v) {
  let cur = o;
  for (const k of path.slice(0, -1)) {
    if (!cur || typeof cur !== "object") return;
    cur = cur[k];
  }
  if (cur && typeof cur === "object") cur[path[path.length - 1]] = v;
}
const CHECKS = {
  pools: (p) => { const out = normalizePools(p, "fuzz"); clean(out);
    ok(Array.isArray(out), "not array");
    for (const x of out) {
      ok(isBase58(x.poolAddress), `poolAddress not base58: ${JSON.stringify(x.poolAddress)}`);
      ok(addrOrNull(x.base.mint) && addrOrNull(x.quote.mint), "mint not base58/null");
      ok(posOrNull(x.priceUsd) && posOrNull(x.reserveUsd) && posOrNull(x.fdvUsd), "bad positives");
      ok(x.poolCreatedAt === null || isDate(x.poolCreatedAt), `bad poolCreatedAt ${x.poolCreatedAt}`);
      ok(x.base.coingeckoId === null || /^[a-z0-9][a-z0-9._-]{0,127}$/.test(x.base.coingeckoId),
         `unsafe coingeckoId ${JSON.stringify(x.base.coingeckoId)}`);
      for (const w of Object.values(x.volumeUsd)) ok(nonNegOrNull(w), "negative volume");
      for (const t of Object.values(x.transactions))
        for (const v of Object.values(t)) ok(nonNegOrNull(v), "negative tx count");
    } },
  trades: (p) => { const out = normalizeTrades(p, MINT); clean(out);
    for (const t of out) { ok(isDate(t.at), `bad trade date ${t.at}`);
      ok(["buy","sell"].includes(t.kind), "bad kind");
      ok(nonNegOrNull(t.volumeUsd), "negative trade volume");
      ok(posOrNull(t.priceUsd), "bad trade price");
      ok(addrOrNull(t.wallet) && addrOrNull(t.poolAddress), "bad trade address"); } },
  ohlcv: (p) => { const out = normalizeOhlcv(p); clean(out);
    ok(out.every((c, i) => i === 0 || out[i-1].t <= c.t), "not sorted");
    for (const c of out) { ok(c.t > 0, "bad candle t");
      for (const k of ["o","h","l","c"]) ok(posOrNull(c[k]), `bad candle ${k}`);
      ok(nonNegOrNull(c.v), "negative candle volume"); } },
  tokenInfo: (p) => { const x = normalizeTokenInfo(p); clean(x); if (!x) return;
    ok(addrOrNull(x.mint) && addrOrNull(x.developerAddress), "bad info address");
    ok(nonNegOrNull(x.holderCount), "negative holders");
    ok(pctOrNull(x.top10Pct) && pctOrNull(x.developerPct), "pct out of 0..100");
    ok(x.websites.every((w) => /^https?:\/\//.test(w)), `unsafe website ${x.websites}`);
    ok(x.isHoneypot === null || typeof x.isHoneypot === "string" || typeof x.isHoneypot === "boolean", "honeypot type"); },
  holdersChart: (p) => { const out = normalizeHoldersChart(p); clean(out);
    for (const x of out) { ok(isDate(x.at), `bad chart date ${x.at}`);
      ok(nonNegOrNull(x.count), "negative holder count"); } },
  topHolders: (p) => { const out = normalizeTopHolders(p); clean(out);
    for (const x of out) { ok(isBase58(x.address), "holder not base58");
      ok(pctOrNull(x.percentage), "holder pct out of range");
      ok(posOrNull(x.rank), "bad rank"); } },
  liquidity: (p) => { const out = normalizeLiquidityEvents(p); clean(out);
    for (const x of out) { ok(isDate(x.at), "bad event date");
      ok(["add","remove"].includes(x.kind), "bad event kind");
      ok(nonNegOrNull(x.volumeUsd), "negative event volume"); } },
};
for (const [cat, n] of Object.entries({ pools: 190, trades: 90, ohlcv: 60,
     tokenInfo: 80, holdersChart: 45, topHolders: 45, liquidity: 35 })) {
  const seen = new Set();
  for (let i = 0; i < n; i++) {
    let muts, sig;
    do { // 1-3 mutations, signature-unique within the category
      muts = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () =>
        [Math.floor(rnd() * PATHS[cat].length), Math.floor(rnd() * EVIL.length)]);
      sig = JSON.stringify(muts);
    } while (seen.has(sig));
    seen.add(sig);
    await scenario(cat, i, () => {
      const p = BASES[cat]();
      for (const [pi, vi] of muts) setPath(p, PATHS[cat][pi], structuredClone(EVIL[vi]));
      CHECKS[cat](p);
    });
  }
}
// num(): every evil value + known-good / known-bad strings
const numCases = [...EVIL, "0.0519", "-3.42", "1e6", "+5", ".5", "5.", "1_000",
  "0o17", "--5", "5e", " 42 ", "$-5", "1,234,567.89", 1e-9, -0];
for (const [i, v] of numCases.entries()) await scenario("num", i, () => {
  const n = num(v);
  ok(n === null || Number.isFinite(n), "non-finite num");
  if (["0x10","0b11","0o17","12%","1_000","Infinity","1e999","1,2,3"].includes(v))
    ok(n === null, `num(${JSON.stringify(v)})=${n}, want null`);
  if (v === "0.0519") ok(n === 0.0519, "plain decimal broken");
  if (v === "$1,234.5") ok(n === 1234.5, "grouped decimal broken");
});
// Targeted parser cases
const targeted = [
  ["trade not involving mint is dropped", () => ok(normalizeTrades(
    { data: [tradeRow(W1, QUOTE, OTHER, 100, "2026-12-12T01:00:00Z")] }, MINT).length === 0, "kept")],
  ["mint-to-mint trade dropped", () => ok(normalizeTrades(
    { data: [tradeRow(W1, MINT, MINT, 100, "2026-12-12T01:00:00Z")] }, MINT).length === 0, "kept")],
  ["included as object", () => CHECKS.pools({ ...poolPayload(), included: {} })],
  ["included with nulls", () => CHECKS.pools({ ...poolPayload(), included: [null, "x", 3] })],
  ["numeric relationship id", () => { const p = poolPayload();
    p.data[0].relationships.base_token.data.id = 123; p.included = []; CHECKS.pools(p); }],
  ["object pool id is not an address", () => { const p = poolPayload();
    p.data[0].id = { x: 1 }; delete p.data[0].attributes.address;
    ok(normalizePools(p, "f").length === 0, "fake poolAddress"); }],
  ["top holders null row", () => CHECKS.topHolders({ data: { attributes: { holders: [null] } } })],
  ["huge pool list is capped", () => { const p = poolPayload();
    p.data = Array.from({ length: 5000 }, (_, i) => { const c = structuredClone(p.data[0]);
      c.attributes.address = "A".repeat(31) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[i % 58];
      c.id = `solana_${c.attributes.address}`; return c; });
    ok(normalizePools(p, "f").length <= 250, "uncapped list"); }],
  ["huge trade list is capped", () => ok(normalizeTrades({ data:
    Array.from({ length: 5000 }, () => tradeRow(W1, QUOTE, MINT, 1, "2026-12-12T01:00:00Z")) },
    MINT).length <= 1000, "uncapped trades")],
];
for (const [i, [name, fn]] of targeted.entries())
  await scenario("targeted", `${i} ${name}`, fn);

// ------------------------------------------------------------ adapter stubs
const res = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const markets = () => [
  { id: "solana", current_price: 150, market_cap: 8e10, total_volume: 3e9,
    price_change_percentage_24h: 2.5, last_updated: "2026-12-12T01:00:00Z" },
  { id: "tide-x", current_price: 0.05, market_cap: 4000000, total_volume: 9e5,
    price_change_percentage_24h: 28, market_cap_rank: 900, last_updated: "2026-12-12T01:00:00Z" }];
const rpcMint = (info) => ({ result: { value: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  data: { program: "spl-token", parsed: { type: "mint", info } } } } });
const rpcOk = rpcMint({ decimals: 6, supply: "1000", isInitialized: true,
                        mintAuthority: null, freezeAuthority: null });
const stat = (pnl) => ({ network: "solana", address: OTHER, realized_pnl_usd: String(pnl),
  total_buy_count: 3, total_sell_count: 2, total_buy_usd: "1000",
  total_sell_usd: String(1000 + pnl) });
function fault(kind) {
  if (kind === "429") return res({}, 429);
  if (kind === "500") return res({}, 500);
  if (kind === "404") return res({}, 404);
  if (kind === "html") return { ok: true, status: 200,
    json: async () => { throw new SyntaxError("Unexpected token '<'"); } };
  if (kind === "null") return res(null);
  if (kind === "string") return res("nope");
  if (kind === "malformed") return res({ data: "x", included: {}, result: "y" });
  if (kind === "network") throw new Error(`socket reset (key ${KEY} must be redacted)`);
  if (kind === "timeout") { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
  return null;
}
function makeStub(route) { // route(url) -> response; records 429-host reuse
  const stoppedHosts = new Set(); const violations = []; const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push(url);
    ok(!String(url).includes(KEY), "key in URL");
    const host = new URL(url).host;
    if (stoppedHosts.has(host)) violations.push(url);
    const r = route(String(url), init);
    if (r?.status === 429) stoppedHosts.add(host);
    return r;
  };
  return { fetchImpl, violations, urls };
}
const FAULTS = ["429","500","404","html","null","string","malformed","network","timeout","none"];
// Snapshot: mode x fault target x fault kind (systematic, deterministic)
let snapId = 0;
for (const mode of ["keyless", "analyst"])
 for (const target of ["first", "second", "markets", "all"])
  for (const kind of FAULTS) {
    const id = `${snapId++} ${mode}/${target}/${kind}`;
    await scenario("snapshot", id, async () => {
      let poolCalls = 0;
      const stub = makeStub((url) => {
        const isMarkets = url.includes("/coins/markets");
        if (!isMarkets) poolCalls++;
        const hit = target === "all" || (target === "markets" && isMarkets)
          || (target === "first" && !isMarkets && poolCalls === 1)
          || (target === "second" && !isMarkets && poolCalls === 2);
        if (hit && kind !== "none") return fault(kind);
        return isMarkets ? res(kind === "none" && target === "markets"
          ? [null, "x", 3, { id: "__proto__" }, ...markets()] : markets())
          : res(poolPayload());
      });
      try {
        const out = await fetchSnapshot(
          mode === "analyst" ? { COINGECKO_API_KEY: KEY } : {},
          { fetchImpl: stub.fetchImpl, delayMs: 0 });
        clean(out);
        ok(out.pools.every((p) => isBase58(p.poolAddress)), "bad pool in snapshot");
        ok(out.pools.every((p) => p.coingecko === null || typeof p.coingecko.id === "string"),
           "prototype/fake coingecko block");
      } catch (e) { ok(!e.message.includes(KEY), "key leaked in error");
        ok(/^No pools returned/.test(e.message), `unexpected throw: ${e.message}`); }
      ok(stub.violations.length === 0, `host reused after 429: ${stub.violations[0]}`);
    });
  }
// Detail: fault target x kind, alternating mode; known pool, stub everything
function detailRoute(target, kind, rpcBody = rpcOk) {
  return (url) => {
    const name = url.includes("mainnet-beta") ? "rpc"
      : url.includes("/ohlcv/") ? "ohlcv" : url.includes("/top_traders") ? "traders"
      : url.includes("/pnl") ? "pnl" : url.includes("/holders_chart") ? "chart"
      : url.includes("/top_holders") ? "holders"
      : url.includes("/liquidity_events") ? "liquidity"
      : url.includes("/info") ? "info" : url.includes("/trades") ? "trades" : "other";
    if ((name === target || target === "all") && kind !== "none") return fault(kind);
    return res({ rpc: rpcBody, ohlcv: BASES.ohlcv(), trades: tradesPayload(),
      info: infoPayload(), chart: BASES.holdersChart(), holders: BASES.topHolders(),
      liquidity: BASES.liquidity(),
      traders: { data: { attributes: { traders: [{ address: W1, realized_pnl_usd: "5000" }] } } },
      pnl: { data: { attributes: { total_realized_pnl_usd: "1250",
        token_stats: [500,400,300,200,-100,-50].map(stat) } } },
      other: {} }[name]);
  };
}
let detId = 0;
for (const target of ["ohlcv","trades","info","chart","holders","liquidity","traders","pnl","rpc","all"])
 for (const kind of FAULTS) {
  const analyst = detId % 3 !== 0; // mostly Analyst, some keyless
  const id = `${detId++} ${analyst ? "analyst" : "keyless"}/${target}/${kind}`;
  await scenario("detail", id, async () => {
    const stub = makeStub(detailRoute(target, kind));
    const d = await fetchTokenDetail(
      { mint: MINT, knownPool: normalizePools(poolPayload(), "t")[0] },
      analyst ? { COINGECKO_API_KEY: KEY } : {}, { fetchImpl: stub.fetchImpl, delayMs: 0 });
    clean(d);
    for (const [n, p] of Object.entries(d.meta.panels))
      ok(["ok","unavailable","unsupported","error"].includes(p.status), `panel ${n}=${p.status}`);
    ok(stub.violations.length === 0, `host reused after 429: ${stub.violations[0]}`);
  });
 }
// RPC honesty: only a parsed mint account may report authorities at all
const rpcCases = [
  ["revoked", rpcOk, (r) => r.mintAuthority === null && "mintAuthority" in r],
  ["active", rpcMint({ decimals: 6, supply: "1", isInitialized: true,
      mintAuthority: W1, freezeAuthority: null }), (r) => r.mintAuthority === W1],
  ["unparsed base64", { result: { value: { owner: "x", data: ["AA==", "base64"] } } },
      (r) => !("mintAuthority" in r) && !("freezeAuthority" in r)],
  ["token account not mint", { result: { value: { owner: "x", data: { program: "spl-token",
      parsed: { type: "account", info: { mint: MINT } } } } } },
      (r) => !("mintAuthority" in r)],
  ["mint missing authority fields", rpcMint({ decimals: 6 }), (r) => !("mintAuthority" in r)],
  ["account absent", { result: { value: null } },
      (r) => r.exists === false && !("mintAuthority" in r)],
  ["rpc error body", { error: { code: -32000, message: "node behind" } }, (r, d) =>
      r === null && d.meta.panels.mintRpc.status === "error"],
  ["result null", { result: null }, (r) => r === null || !("mintAuthority" in r)],
  ["authority wrong type", rpcMint({ decimals: 6, mintAuthority: 42, freezeAuthority: {} }),
      (r) => !("mintAuthority" in r) && !("freezeAuthority" in r)],
];
for (const [i, [name, body, check]] of rpcCases.entries())
  await scenario("rpc", `${i} ${name}`, async () => {
    const stub = makeStub(detailRoute("none", "none", body));
    const d = await fetchTokenDetail({ mint: MINT,
      knownPool: normalizePools(poolPayload(), "t")[0] }, {},
      { fetchImpl: stub.fetchImpl, delayMs: 0 });
    ok(check(d.mintRpc, d), `mintRpc=${JSON.stringify(d.mintRpc)} panel=${d.meta.panels.mintRpc.status}`);
  });
// Pool resolution honesty
await scenario("resolve", "unrelated top_pools", async () => {
  const p = poolPayload(); // pool contains MINT/QUOTE; ask for OTHER
  const stub = makeStub((url) => url.includes("/tokens/")
    ? res({ data: { attributes: { symbol: "X" } },
            included: [{ ...p.data[0] }, ...p.included] }) : res({}));
  let err = null;
  try { await fetchTokenDetail({ mint: OTHER }, {}, { fetchImpl: stub.fetchImpl, delayMs: 0 }); }
  catch (e) { err = e; }
  ok(err && err.status === 404, `expected 404, got ${err?.message || "a pool"}`);
});
await scenario("resolve", "pool by address returns different pool", async () => {
  const p = poolPayload(); p.data = p.data[0];
  const stub = makeStub((url) => url.includes("/pools/") && !url.includes("/ohlcv/")
    ? res(p) : res({}));
  let err = null;
  try { await fetchTokenDetail({ mint: MINT, poolAddress: OTHER }, {},
        { fetchImpl: stub.fetchImpl, delayMs: 0 }); } catch (e) { err = e; }
  ok(err, "accepted a different pool than requested");
});
await scenario("resolve", "quote-side mint re-orients", async () => {
  const stub = makeStub(detailRoute("none", "none"));
  const d = await fetchTokenDetail({ mint: QUOTE,
    knownPool: normalizePools(poolPayload(), "t")[0] }, {},
    { fetchImpl: stub.fetchImpl, delayMs: 0 });
  ok(d.trades[0].kind === "sell", "quote mint trade direction");
  ok(stub.urls.some((u) => u.includes(`token=${QUOTE}`)), "ohlcv token param missing");
});

// ------------------------------------------------------------ server matrix
const dir = await mkdtemp(join(tmpdir(), "soltide-fuzz-"));
const pub = join(dir, "public"); await mkdir(join(pub, "brand"), { recursive: true });
await writeFile(join(pub, "index.html"), "<h1>SolTide</h1>");
await writeFile(join(pub, "app.js"), "console.log(1)");
await writeFile(join(pub, ".env"), "MARKER-SECRET-1");
await writeFile(join(dir, "outside.txt"), "MARKER-SECRET-2");
await symlink(join(dir, "outside.txt"), join(pub, "escape.txt"));
await symlink(dir, join(pub, "escape-dir"));
const dataFile = join(dir, "snapshot.json");
await writeFile(dataFile, JSON.stringify({
  fetchedAt: new Date().toISOString(), mode: "keyless", sources: ["fuzz"],
  notes: [], apiCalls: [], sol: null,
  pools: [null, "junk", { poolAddress: "../../etc" },
          ...normalizePools(poolPayload(), "fuzz fixture"),
          { poolAddress: OTHER, base: { mint: MINT }, volumeUsd: "x",
            transactions: [], priceChangePct: null }] }));
const root = new URL("..", import.meta.url).pathname;
const child = spawn(process.execPath, [join(root, "server.mjs")], {
  env: { ...process.env, PORT: "0", SOLTIDE_DATA_FILE: dataFile,
         SOLTIDE_PUBLIC_DIR: pub, COINGECKO_API_KEY: "" },
  stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
const port = await new Promise((resolveP, reject) => {
  child.stdout.on("data", (c) => { serverLog += c;
    const m = serverLog.match(/localhost:(\d+)/); if (m) resolveP(Number(m[1])); });
  child.stderr.on("data", (c) => { serverLog += c; });
  setTimeout(() => reject(new Error("server did not start: " + serverLog)), 8000).unref?.();
});
const call = (method, path, { body, headers = {} } = {}) => new Promise((resolveP) => {
  const r = request({ host: "127.0.0.1", port, method, path, headers }, (resp) => {
    let b = ""; resp.on("data", (c) => b += c);
    resp.on("end", () => resolveP({ status: resp.statusCode, headers: resp.headers, body: b }));
  });
  r.on("error", (e) => resolveP({ status: 0, headers: {}, body: String(e.message) }));
  r.end(body);
});
const matrix = [
  ["GET","/",[200]], ["HEAD","/",[200]], ["GET","/app.js",[200]],
  ["GET","/lib/analytics.mjs",[200]], ["GET","/api/health",[200]],
  ["GET","/api/scanner",[200]], ["HEAD","/api/scanner",[200]],
  ["GET","/.env",[403,404]], ["GET","/%2eenv",[403,404]],
  ["GET","/..%2foutside.txt",[403,404]], ["GET","/%2e%2e/outside.txt",[403,404]],
  ["GET","/..%5coutside.txt",[403,404]], ["GET","/brand/../../outside.txt",[403,404]],
  ["GET","/brand/..%2f..%2foutside.txt",[403,404]],
  ["GET","/escape.txt",[403,404]], ["GET","/escape-dir/outside.txt",[403,404]],
  ["GET","/escape-dir/snapshot.json",[403,404]],
  ["GET","/%00",[400,403,404]], ["GET","/app.js%00.png",[400,403,404]],
  ["GET","/%zz",[400,403,404]], ["GET","/%",[400,403,404]],
  ["GET","/brand",[403,404]], ["GET","/brand/",[403,404]],
  ["GET","/nope.txt",[404]], ["GET","/api/",[404]], ["GET","/api/nope",[404]],
  ["GET","//api/health",[404]], ["GET","/api/health/",[404]],
  ["GET","/API/HEALTH",[404]], ["POST","/api/scanner",[405]],
  ["PUT","/",[405]], ["DELETE","/app.js",[405]], ["PATCH","/api/token",[405]],
  ["OPTIONS","/api/health",[405]], ["GET","/api/refresh",[405]],
  ["HEAD","/api/refresh",[405]], ["POST","/api/refresh",[429]], // cooldown: no upstream
  ["GET","/api/token",[400]], ["GET","/api/token?mint=",[400]],
  ["GET","/api/token?mint=0x" + "a".repeat(40),[400]],
  ["GET","/api/token?mint=..%2f..%2fetc",[400]],
  ["GET","/api/token?mint=" + "A".repeat(31),[400]],
  ["GET","/api/token?mint=" + "A".repeat(45),[400]],
  ["GET","/api/token?mint=" + "l".repeat(40),[400]], // l not in base58
  ["GET","/api/token?mint=short&limit=999999",[400]],
  ["GET","/api/token?mint=short&pool=also-bad",[400]],
  ["GET","/api/scanner?limit=-1",[200]], ["GET","/?x=" + "a".repeat(5000),[400,414,431]],
  ["GET","/" + "a".repeat(5000),[400,404,414,431]],
  ["GET","/api/health?mint=" + "A".repeat(32),[200]],
];
for (const [i, [method, path, want]] of matrix.entries())
  await scenario("server", `${i} ${method} ${path.slice(0, 60)}`, async () => {
    const r = await call(method, path);
    ok(want.includes(r.status), `status ${r.status}, want ${want}`);
    ok(!r.body.includes("MARKER-SECRET"), "secret marker served");
    if (r.status !== 431) {
      ok(/default-src 'self'/.test(r.headers["content-security-policy"] || ""), "no CSP");
      ok(r.headers["x-content-type-options"] === "nosniff", "no nosniff");
    }
    if (path.startsWith("/api/") && method !== "HEAD" && r.status !== 431)
      JSON.parse(r.body); // API always JSON
  });
await scenario("server", "scanner drops corrupt pools, keeps good", async () => {
  const d = JSON.parse((await call("GET", "/api/scanner")).body);
  ok(d.pools.every((p) => isBase58(p.poolAddress)), "corrupt pool served");
  ok(d.pools.length >= 1 && d.pools[0].screen, "screen missing");
});
await scenario("server", "cross-origin refresh refused", async () => {
  const r = await call("POST", "/api/refresh",
    { headers: { origin: "https://evil.example" } });
  ok(r.status === 403, `status ${r.status}`);
});
await scenario("server", "oversized refresh body refused", async () => {
  const r = await call("POST", "/api/refresh", { body: "x".repeat(65536),
    headers: { "content-length": "65536" } });
  ok([413, 429].includes(r.status) && r.status === 413, `status ${r.status}`);
});
await scenario("server", "concurrent scanner/health burst", async () => {
  const rs = await Promise.all(Array.from({ length: 40 }, (_, i) =>
    call("GET", i % 2 ? "/api/scanner" : "/api/health")));
  ok(rs.every((r) => r.status === 200), "burst failure");
});
child.kill();
ok(!serverLog.includes(KEY), "key in server log");

const total = Object.values(counts).reduce((a, b) => a + b, 0);
console.log(JSON.stringify({ seed: SEED, counts, total,
  parserAdapter: total - (counts.server || 0), serverMatrix: counts.server || 0,
  failures: failures.length }, null, 2));
for (const f of failures) console.log("FAIL", f);
process.exit(failures.length ? 1 : 0);
