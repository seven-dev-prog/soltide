// Backend tests. Fixtures copy the SHAPES of the official CoinGecko docs
// (verified 12 Dec 2026) with made-up values — test-only, never shown in UI.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchSnapshot, fetchTokenDetail, isBase58, normalizePools,
         normalizeTokenInfo, normalizeTopHolders, normalizeTrades, num }
  from "../lib/coingecko.mjs";
import { analyzeDetail, qualifyWallet, walletStats } from "../lib/analytics.mjs";

const MINT = "A".repeat(32), QUOTE = "B".repeat(32), POOL = "C".repeat(32);
const W1 = "D".repeat(32), W2 = "E".repeat(32), OTHER = "F".repeat(32);
const res = (body, status = 200) =>
  ({ ok: status < 300, status, json: async () => body });

const poolPayload = (pool = POOL, mint = MINT) => ({
  data: [{ id: `solana_${pool}`, type: "pool", attributes: {
    base_token_price_usd: "0.0519", address: pool, name: "TIDE / SOL",
    pool_created_at: "2026-12-11T13:04:51Z", fdv_usd: "4546441.08",
    market_cap_usd: "0.0", // unverified: must normalize to null, not 0
    price_change_percentage: { m5: "-3.42", m15: "1", m30: "4.4", h1: "5.06", h6: "28.6", h24: "28.6" },
    transactions: Object.fromEntries(["m5","m15","m30","h1","h6","h24"].map((w) =>
      [w, { buys: 20, sells: 10, buyers: 16, sellers: 9 }])),
    volume_usd: { m5: "14594.3", m15: "67379.9", m30: "133544.5", h1: "375498.05", h6: "4631158.03", h24: "4631158.03" },
    reserve_in_usd: "125721.68",
  }, relationships: {
    base_token: { data: { id: `solana_${mint}`, type: "token" } },
    quote_token: { data: { id: `solana_${QUOTE}`, type: "token" } },
    dex: { data: { id: "pumpswap", type: "dex" } },
    network: { data: { id: "solana", type: "network" } },
  } }],
  included: [
    { id: `solana_${mint}`, type: "token", attributes: { address: mint, name: "Tide", symbol: "TIDE", coingecko_coin_id: "tide-x" } },
    { id: `solana_${QUOTE}`, type: "token", attributes: { address: QUOTE, name: "SOL", symbol: "SOL" } },
    { id: "pumpswap", type: "dex", attributes: { name: "PumpSwap" } },
  ],
});
const markets = [{ id: "solana", current_price: 150, market_cap: 8e10, total_volume: 3e9,
                   price_change_percentage_24h: 2.5, last_updated: "2026-12-12T01:00:00Z" },
                 { id: "tide-x", current_price: 0.05, market_cap: 4000000,
                   fully_diluted_valuation: 4500000, total_volume: 900000,
                   price_change_percentage_24h: 28, market_cap_rank: 900,
                   last_updated: "2026-12-12T01:00:00Z" }];

test("base58 validation", () => {
  assert.ok(isBase58(MINT));
  assert.ok(!isBase58("0x" + "a".repeat(40)));
  assert.ok(!isBase58("../etc/passwd"));
  assert.ok(!isBase58("short"));
});

test("pool normalization: string numerics, unverified mcap is null", () => {
  const [p] = normalizePools(poolPayload(), "t");
  assert.equal(p.poolAddress, POOL);
  assert.equal(p.base.mint, MINT);
  assert.equal(p.base.coingeckoId, "tide-x");
  assert.equal(p.dexName, "PumpSwap");
  assert.equal(p.marketCapUsd, null);
  assert.equal(p.reserveUsd, 125721.68);
  assert.equal(p.volumeUsd.h1, 375498.05);
  assert.deepEqual(p.transactions.h1, { buys: 20, sells: 10, buyers: 16, sellers: 9 });
});

test("trade direction is re-oriented to the selected mint", () => {
  // Docs example shape: provider says "buy" while the queried token leaves
  // the wallet (from_token). For the selected mint that is a SELL.
  const [t] = normalizeTrades({ data: [{ attributes: {
    block_timestamp: "2026-12-12T01:00:00Z", kind: "buy", volume_in_usd: "100",
    tx_from_address: W1, tx_hash: "sig", from_token_address: MINT,
    to_token_address: QUOTE, price_from_in_usd: "0.05", price_to_in_usd: "150",
    is_anomalous: false } }] }, MINT);
  assert.equal(t.kind, "sell");
  assert.equal(t.providerKind, "buy");
  assert.equal(t.priceUsd, 0.05);
});

const pnlPayload = (wallet, stats, realized) => ({ data: { id: wallet, type: "wallet_pnl",
  attributes: { wallet_address: wallet, total_realized_pnl_usd: String(realized),
    total_unrealized_pnl_usd: "0", total_tokens: stats.length,
    networks: [{ network: "solana", realized_pnl_usd: String(realized),
                 unrealized_pnl_usd: "0", tokens: stats.length }],
    token_stats: stats } } });
const stat = (pnl, buyUsd, buys = 3, sells = 2) => ({
  network: "solana", address: OTHER, name: "X", symbol: "X", decimals: 6,
  realized_pnl_usd: String(pnl), unrealized_pnl_usd: null,
  average_buy_price_usd: "1", average_sell_price_usd: "1",
  total_buy_count: buys, total_sell_count: sells,
  total_buy_token_amount: "1", total_sell_token_amount: "1",
  total_buy_usd: String(buyUsd), total_sell_usd: String(buyUsd + pnl) });

test("wallet PnL: token win rate, zero-cost profit is disqualifying", () => {
  const good = walletStats(pnlPayload(W1,
    [stat(500, 1000), stat(400, 1000), stat(300, 1000), stat(200, 1000),
     stat(-100, 1000), stat(-50, 1000)], 1250).data.attributes);
  assert.equal(good.soldTokens, 6);
  assert.ok(Math.abs(good.tokenWinRate - 4 / 6) < 0.01);
  assert.equal(good.boughtUsd, 6000);
  assert.equal(qualifyWallet(good).qualified, true);

  const airdrop = walletStats(pnlPayload(W2,
    [stat(9000, 0, 0, 5), stat(100, 1000), stat(100, 1000), stat(100, 1000),
     stat(-50, 1000), stat(-50, 1000)], 9200).data.attributes);
  const q = qualifyWallet(airdrop);
  assert.equal(q.qualified, false);
  assert.match(q.reasons.join(" "), /never bought|no recorded buy/);
});

test("keyless snapshot: 429 stops that host, no retry", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.includes("geckoterminal") && url.includes("page=2")) return res({}, 429);
    if (url.includes("geckoterminal")) return res(poolPayload());
    return res(markets);
  };
  const s = await fetchSnapshot({}, { fetchImpl, delayMs: 0 });
  assert.equal(s.pools.length, 1);
  assert.equal(s.pools[0].marketCapUsd, 4000000); // filled from CoinGecko
  assert.equal(s.pools[0].marketCapSource, "CoinGecko");
  assert.equal(seen.filter((u) => u.includes("geckoterminal")).length, 2);
  assert.match(s.notes.join(" "), /429/);

  const seen2 = [];
  await assert.rejects(fetchSnapshot({}, { delayMs: 0, fetchImpl: async (u) => {
    seen2.push(u); return res({}, 429); } }), /No pools/);
  assert.equal(seen2.length, 1); // first 429 ends the provider entirely
});

test("Analyst key travels only in the header, never URL or call log", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return url.includes("megafilter") ? res(poolPayload()) : res(markets);
  };
  const s = await fetchSnapshot({ COINGECKO_API_KEY: "TEST-KEY-123" },
                                { fetchImpl, delayMs: 0 });
  assert.equal(s.mode, "analyst");
  assert.ok(seen.every((c) => c.headers["x-cg-pro-api-key"] === "TEST-KEY-123"));
  assert.ok(!JSON.stringify([seen.map((c) => c.url), s.apiCalls, s.notes])
    .includes("TEST-KEY-123"));
  assert.ok(seen[0].url.includes("/onchain/pools/megafilter?networks=solana"));
  assert.ok(!seen.some((c) => c.url.includes("no_honeypot"))); // unsupported on Solana
});

const rpcOk = { result: { value: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  data: { program: "spl-token", parsed: { type: "mint", info: {
    decimals: 6, supply: "1000000000000", isInitialized: true,
    mintAuthority: null, freezeAuthority: null } } } } } };
const ohlcvPayload = { data: { attributes: { ohlcv_list: [
  [1765500000, 0.04, 0.05, 0.039, 0.048, 12000],
  [1765499100, 0.038, 0.041, 0.037, 0.04, 3000]] } },
  meta: { base: { address: MINT }, quote: { address: QUOTE } } };
const tradeRow = (wallet, from, to, usd, at) => ({ attributes: {
  block_timestamp: at, kind: "buy", volume_in_usd: String(usd),
  tx_from_address: wallet, tx_hash: `sig-${wallet}-${usd}`,
  from_token_address: from, to_token_address: to,
  price_from_in_usd: "0.05", price_to_in_usd: "0.05", is_anomalous: false } });

test("keyless detail: core panels real, Analyst panels honestly locked", async () => {
  const knownPool = normalizePools(poolPayload(), "t")[0];
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.includes("mainnet-beta")) return res(rpcOk);
    if (url.includes("/ohlcv/")) return res(ohlcvPayload);
    if (url.includes("/trades")) return res({ data: [
      tradeRow(W1, QUOTE, MINT, 1000, "2026-12-12T01:10:00Z")] });
    throw new Error(`unexpected keyless call ${url}`);
  };
  const d = await fetchTokenDetail({ mint: MINT, knownPool }, {}, { fetchImpl, delayMs: 0 });
  assert.equal(d.ohlcv.length, 2);
  assert.ok(d.ohlcv[0].t < d.ohlcv[1].t); // sorted ascending
  assert.equal(d.trades[0].kind, "buy");
  assert.equal(d.mintRpc.mintAuthority, null);
  assert.equal(d.smartMoney.status, "unavailable");
  assert.deepEqual(d.smartMoney.cohort, []);
  for (const n of ["tokenInfo", "holdersChart", "topHolders", "liquidityEvents", "smartMoney"])
    assert.equal(d.meta.panels[n].status, "unavailable", n);
  assert.equal(seen.filter((u) => u.includes("geckoterminal")).length, 2);
});

test("Analyst detail: holders, unsupported liquidity DEX, cohort flow", async () => {
  const knownPool = normalizePools(poolPayload(), "t")[0];
  const fetchImpl = async (url) => {
    if (url.includes("mainnet-beta")) return res(rpcOk);
    if (url.includes("/ohlcv/")) return res(ohlcvPayload);
    if (url.includes("/top_traders")) return res({ data: { attributes: { traders: [
      { address: W1, realized_pnl_usd: "5000", total_buy_count: 3, total_sell_count: 2 },
      { address: W2, realized_pnl_usd: "9000", total_buy_count: 0, total_sell_count: 5 }] } } });
    if (url.includes(`/wallets/${W1}/pnl`)) return res(pnlPayload(W1,
      [stat(500, 1000), stat(400, 1000), stat(300, 1000), stat(200, 1000),
       stat(-100, 1000), stat(-50, 1000)], 1250));
    if (url.includes(`/wallets/${W2}/pnl`)) return res(pnlPayload(W2,
      [stat(9000, 0, 0, 5), stat(100, 1000), stat(100, 1000), stat(100, 1000),
       stat(-50, 1000), stat(-50, 1000)], 9200));
    if (url.includes("/holders_chart")) return res({ data: { attributes: {
      token_holders_list: [["2026-12-10T00:00:00.000Z", 1000],
                           ["2026-12-11T00:00:00.000Z", 1400]] } } });
    if (url.includes("/top_holders")) return res({ data: { attributes: {
      last_updated_at: "2026-12-12T00:00:00Z", holders: [
        { rank: 1, address: W1, label: null, amount: "100", percentage: "12.5", value: "5000" }] } } });
    if (url.includes("/liquidity_events")) return res({}, 400); // unsupported DEX
    if (url.includes("/info")) return res({ data: { attributes: {
      address: MINT, name: "Tide", symbol: "TIDE", decimals: 6, gt_score: 72.7,
      gt_score_details: { pool: 77, transaction: 64, creation: 100, info: 100, holders: 81 },
      gt_verified: false, holders: { count: 1400, last_updated: "2026-12-11T03:08:40Z",
        distribution_percentage: { top_10: "32.95", "11_20": "7.14", "21_40": "9.50", rest: "50.41" } },
      mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown",
      developer_address: W2, developer_holding_percentage: "10.72",
      websites: [], categories: [] } } });
    if (url.includes("/trades")) return res({ data: [
      tradeRow(W1, QUOTE, MINT, 1000, "2026-12-12T01:10:00Z"),
      tradeRow(W1, MINT, QUOTE, 200, "2026-12-12T01:20:00Z"),
      tradeRow(W2, QUOTE, MINT, 5000, "2026-12-12T01:15:00Z")] });
    throw new Error(`unexpected call ${url}`);
  };
  const d = await fetchTokenDetail({ mint: MINT, knownPool, shortlistMints: [OTHER] },
    { COINGECKO_API_KEY: "TEST-KEY-123" }, { fetchImpl, delayMs: 0 });
  assert.equal(d.tokenInfo.holderCount, 1400);
  assert.equal(d.tokenInfo.top10Pct, 32.95);
  assert.equal(d.holdersChart[1].count, 1400);
  assert.equal(d.topHolders[0].percentage, 12.5);
  assert.equal(d.meta.panels.liquidityEvents.status, "unsupported");
  // Accuracy audit 12 Dec: unsupported must stay null (unknown). [] was read
  // by analytics as an observed "0 events", scoring a measured clean 0 and
  // inflating Data Confidence for every Orca/Raydium pool.
  assert.equal(d.liquidityEvents, null);
  assert.equal(analyzeDetail({ mint: MINT, pool: d.pool, liquidityEvents: d.liquidityEvents })
    .risk.components.find((c) => c.key === "liquidity_events").status, "missing");
  assert.equal(d.smartMoney.status, "ok");
  const w1 = d.smartMoney.cohort.find((c) => c.wallet === W1);
  assert.equal(w1.qualified, true);
  assert.equal(w1.currentFlowUsd, 800);
  // Flow counts ONLY qualified wallets: W2's $5,000 buy must not leak in.
  assert.equal(d.smartMoney.flow.netUsd, 800);
  assert.equal(d.smartMoney.flow.activeWallets, 1);
  assert.match(d.smartMoney.coverage, /not all Solana smart money/);
  assert.ok(!JSON.stringify(d.meta.apiCalls).includes("TEST-KEY-123"));
});

test("cohort discovery: bot-shaped top traders do not eat the PnL cap", async () => {
  // Regression from the live Analyst test (12 Dec 2026): seenIn+PnL ranking
  // picked only MEV wallets with millions of trades; all 12 failed the gate.
  const knownPool = normalizePools(poolPayload(), "t")[0];
  const bots = "GHJKLMNPQRST".split("").map((c) => c.repeat(32));
  const human = "z".repeat(32), pnlCalls = []; // not W1: PnL cache is module-level
  const fetchImpl = async (url) => {
    if (url.includes("mainnet-beta")) return res(rpcOk);
    if (url.includes("/ohlcv/")) return res(ohlcvPayload);
    if (url.includes("/top_traders")) return res({ data: { attributes: { traders: [
      ...bots.map((address, i) => ({ address, realized_pnl_usd: String(9_000_000 - i),
        total_buy_count: 400_000, total_sell_count: 400_000 })),
      { address: human, realized_pnl_usd: "5000", total_buy_count: 3, total_sell_count: 2 },
    ] } } });
    if (url.includes("/pnl")) {
      pnlCalls.push(url);
      return res(pnlPayload(human,
        [stat(500, 1000), stat(400, 1000), stat(300, 1000), stat(200, 1000),
         stat(-100, 1000), stat(-50, 1000)], 1250));
    }
    if (url.includes("/holders_chart")) return res({ data: { attributes: { token_holders_list: [] } } });
    if (url.includes("/top_holders")) return res({ data: { attributes: { holders: [] } } });
    if (url.includes("/liquidity_events")) return res({}, 400);
    if (url.includes("/info")) return res({ data: { attributes: { address: MINT } } });
    if (url.includes("/trades")) return res({ data: [
      tradeRow(human, QUOTE, MINT, 1000, "2026-12-12T01:10:00Z")] });
    throw new Error(`unexpected call ${url}`);
  };
  const d = await fetchTokenDetail({ mint: MINT, knownPool },
    { COINGECKO_API_KEY: "TEST-KEY-123" }, { fetchImpl, delayMs: 0 });
  assert.ok(pnlCalls.some((u) => u.includes(`/wallets/${human}/pnl`)),
    "human candidate must get a PnL call despite 12 higher-PnL bots");
  assert.ok(pnlCalls.length <= 12);
  const h = d.smartMoney.cohort.find((c) => c.wallet === human);
  assert.equal(h.qualified, true);
  assert.equal(h.discoveryMaxTokenTrades, 5);
});

test("server: security headers, containment, 405/400, scanner shape", async (t) => {
  const root = new URL("..", import.meta.url).pathname;
  if (!existsSync(join(root, "lib/analytics.mjs")))
    return t.skip("lib/analytics.mjs not built yet");
  const dir = await mkdtemp(join(tmpdir(), "soltide-test-"));
  const pub = join(dir, "public");
  await import("node:fs/promises").then((fs) => fs.mkdir(pub));
  await writeFile(join(pub, "index.html"), "<h1>SolTide test</h1>");
  await writeFile(join(pub, ".env"), "SECRET=1");
  await writeFile(join(dir, "outside.txt"), "SECRET-OUTSIDE");
  await symlink(join(dir, "outside.txt"), join(pub, "escape.txt"));
  const dataFile = join(dir, "snapshot.json");
  await writeFile(dataFile, JSON.stringify({
    fetchedAt: "2026-12-12T01:00:00Z", mode: "keyless", sources: ["test"],
    notes: [], apiCalls: [], sol: null,
    pools: [null, { poolAddress: "../../etc" },
            ...normalizePools(poolPayload(), "test fixture (temp dir only)")] }));
  const child = spawn(process.execPath, [join(root, "server.mjs")], {
    env: { ...process.env, PORT: "0", SOLTIDE_DATA_FILE: dataFile,
           SOLTIDE_PUBLIC_DIR: pub, COINGECKO_API_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  const port = await new Promise((resolveP, reject) => {
    let buf = "";
    child.stdout.on("data", (c) => { buf += c;
      const m = buf.match(/localhost:(\d+)/); if (m) resolveP(Number(m[1])); });
    child.stderr.on("data", (c) => reject(new Error(String(c))));
    setTimeout(() => reject(new Error("server did not start")), 8000).unref?.();
  });
  const call = (method, path, headers = {}) => new Promise((resolveP, reject) => {
    const r = request({ host: "127.0.0.1", port, method, path, headers }, (resp) => {
      let body = ""; resp.on("data", (c) => body += c);
      resp.on("end", () => resolveP({ status: resp.statusCode, headers: resp.headers, body }));
    });
    r.on("error", reject); r.end();
  });
  const health = await call("GET", "/api/health");
  assert.equal(health.status, 200);
  assert.match(health.headers["content-security-policy"], /default-src 'self'/);
  const scanner = JSON.parse((await call("GET", "/api/scanner")).body);
  assert.equal(scanner.pools.length, 1);
  assert.ok(scanner.pools[0].screen, "screenPool output attached");
  assert.equal(scanner.meta.serverMode, "keyless");
  assert.equal((await call("GET", "/.env")).status, 403);
  assert.ok([403, 404].includes((await call("GET", "/..%2fsnapshot.json")).status));
  assert.ok([403, 404].includes((await call("GET", "/%2e%2e/server.mjs")).status));
  assert.equal((await call("POST", "/api/scanner")).status, 405);
  assert.equal((await call("GET", "/api/refresh")).status, 405);
  assert.equal((await call("GET", "/api/token?mint=not-a-mint")).status, 400);
  const head = await call("HEAD", "/");
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  // Symlink out of public/ passed resolve() containment before realpath().
  const esc = await call("GET", "/escape.txt");
  assert.ok([403, 404].includes(esc.status) && !esc.body.includes("SECRET"));
  assert.equal(scanner.meta.snapshotOrigin, "disk-cache");
  assert.ok(!health.headers["content-security-policy"].includes("unsafe-inline"));
  assert.equal((await call("GET", "/favicon.ico")).status, 204);
  assert.equal((await call("POST", "/api/refresh",
    { origin: "https://evil.example" })).status, 403);
  assert.equal((await call("GET", "/?" + "a".repeat(5000))).status, 414);
});

test("regressions: malformed provider data never crashes or invents", async () => {
  assert.equal(num("0x10"), null);
  assert.equal(num("1,2,3"), null);
  assert.equal(num("$1,234.5"), 1234.5);
  assert.deepEqual(normalizePools({ data: [], included: {} }, "t"), []);
  assert.equal(normalizePools({ ...poolPayload(), included: [null, "x"] }, "t").length, 1);
  const bad = poolPayload();
  bad.data[0].attributes.address = "../../etc/passwd"; bad.data[0].id = { x: 1 };
  assert.deepEqual(normalizePools(bad, "t"), []); // address must be base58
  assert.deepEqual(normalizeTopHolders({ data: { attributes: { holders: [null] } } }), []);
  // A trade that does not involve the mint is not this token's flow.
  assert.equal(normalizeTrades({ data: [
    tradeRow(W1, QUOTE, OTHER, 100, "2026-12-12T01:00:00Z")] }, MINT).length, 0);
  const info = normalizeTokenInfo({ data: { attributes: {
    address: MINT, websites: ["javascript:alert(1)", "https://example.com"],
    developer_holding_percentage: "150" } } });
  assert.deepEqual(info.websites, ["https://example.com"]);
  assert.equal(info.developerPct, null); // >100% is malformed, not a gate hit
  assert.equal(info.gtVerified, null);   // missing boolean is unknown, not "No"
  // Malformed markets rows / prototype ids must not crash the snapshot.
  const snap = await fetchSnapshot({}, { delayMs: 0, fetchImpl: async (u) =>
    u.includes("/coins/markets") ? res([null, "x", { id: "constructor" }])
                                 : res(poolPayload()) });
  assert.equal(snap.pools[0].coingecko, null);
});

test("regressions: RPC honesty and pool resolution", async () => {
  const knownPool = normalizePools(poolPayload(), "t")[0];
  const detailWithRpc = (rpcBody) => fetchTokenDetail({ mint: MINT, knownPool }, {},
    { delayMs: 0, fetchImpl: async (u) => u.includes("mainnet-beta") ? res(rpcBody)
      : u.includes("/ohlcv/") ? res(ohlcvPayload) : res({ data: [] }) });
  // Absent / unparsed / error: authority keys absent (present-null = revoked).
  for (const body of [{ result: { value: null } },
                      { result: { value: { owner: "x", data: ["AA==", "base64"] } } }]) {
    const d = await detailWithRpc(body);
    assert.ok(!("mintAuthority" in d.mintRpc), JSON.stringify(d.mintRpc));
  }
  const err = await detailWithRpc({ error: { code: -32000, message: "behind" } });
  assert.equal(err.mintRpc, null);
  assert.equal(err.meta.panels.mintRpc.status, "error"); // not "mint absent"
  const okRpc = await detailWithRpc(rpcOk);
  assert.equal(okRpc.mintRpc.mintAuthority, null); // explicitly renounced
  assert.equal(okRpc.mintRpc.isInitialized, true);
  // top_pools that do not contain the mint must 404, not pose as its pool.
  const p = poolPayload();
  await assert.rejects(fetchTokenDetail({ mint: OTHER }, {}, { delayMs: 0,
    fetchImpl: async () => res({ data: { attributes: { symbol: "X" } },
      included: [p.data[0], ...p.included] }) }), /no tracked Solana pool/);
});

test("regression: exact duplicate trade row counted once in every flow", () => {
  const row = tradeRow(W1, QUOTE, MINT, 1000, "2026-12-12T01:10:00Z");
  const trades = normalizeTrades({ data: [row, structuredClone(row),
    tradeRow(W1, MINT, QUOTE, 200, "2026-12-12T01:20:00Z")] }, MINT);
  assert.equal(trades.length, 2); // cohort flow sums these rows directly
  assert.equal(trades.reduce((sum, t) => sum + t.volumeUsd, 0), 1200);
});

test("regression: top_pools pool keeps DEX and quote labels", () => {
  const p = poolPayload();
  p.included = [p.data[0]]; // no token/dex rows, as live top_pools returns
  p.data = { attributes: { symbol: "TIDE" } };
  const pool = normalizePools(p, "t")[0];
  assert.equal(pool.dexName, "PumpSwap");
  assert.equal(pool.base.symbol, "TIDE");
  assert.equal(pool.quote.symbol, "SOL");
});
