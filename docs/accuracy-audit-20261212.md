# SolTide accuracy audit + real-mint backtest — 12 Dec 2026

**What "accuracy" means here:** displayed numbers match the inputs and the
stated formulas, and app data matches the CoinGecko/GeckoTerminal source and
the Solana RPC mint account at the stated timestamps. It does **not** mean the
provider data is true, and nothing predicts price or profit.

## 1. Independent recomputation (`scripts/accuracy-audit.mjs`)

The reference calculations are written from the documented methodology and
never call `lib/analytics.mjs` helpers for an expected value.

- **1,200 distinct seeded scenarios** (seed 20261212; 171 quote-token, 968
  with a wallet cohort, 244 qualified wallets), each checked as scanner +
  detail + wallet PnL: Alpha 30/25/25/10/10 components and total, early
  accumulation, volume/momentum (OHLCV median baseline with the current
  candle excluded, scanner proxy with the last hour excluded, multi-window,
  turnover), buy/sell direction and net flow, holder growth, smart-money
  qualification (all 7 gates incl. realised PnL ≥ $1,000, bot/trade-count,
  token win rate) and cohort flow, Risk components/gates/level, Data
  Confidence, holder concentration, bounds, no NaN/Infinity, missing data =
  0 and never "safe", quote-token orientation. Every displayed total also
  equals the sum of its displayed components.
- **22 directed known-answer cases** (4x anomaly by hand, net flow, +25%
  holders, every wallet gate at/just past its boundary, adapter trade
  direction from from/to mints, UI formatters).
- **240 UI sort/filter combinations** running the real `public/app.js` in a
  VM with DOM stubs, compared with an independent filter/sort.
- Existing suite and fuzzers re-run: **68/68 tests**, `fuzz-analytics` 1,600
  scenarios / 290,891 invariant checks, `fuzz-backend` 854 scenarios, 0
  failures.
- Totals: 940,537 synthetic checks; **961,988** including the live scanner
  and the first 7 real details; 0 mismatches after the fixes below.

## 2. Live scanner (one fetch, 2026-12-12, snapshot 03:15:24Z, Analyst)

All **60 pools** recomputed from their raw fields: every early/momentum/
risk/alpha/confidence component, gate, buy pressure, volume proxy, extension
and pool age matched. Raw pools byte-identical to `data/snapshot.json`. All
10 UI sorts matched the independent order. Liquidity filter ≥ $500,000 →
**12 pools** (UOF, RAY, ZEC, PONKE, WETH, ANTFUN, MPLX, SPCX, UOF, KMNO, CASH,
OKKZ in Alpha order), hand-counted the same. Response 720,501 bytes JSON,
46,044 bytes gzipped, 0.80s.

## 3. Real mints (live app, spaced calls, no 429 anywhere)

Source cross-check: GeckoTerminal public API token+top_pools fetched seconds
before each app call (same-pool diffs below), plus CoinGecko token info vs
Solana RPC mint account inside the detail. Tolerances used: name/symbol/pool
exact, price/reserve/volume ≤1% (seconds of market movement), top-10 rows
sum = reported top-10, authorities/decimals exact.

| Mint | Type | Latency / calls | Panels | Same-pool diff vs GeckoTerminal | Holders | Authorities CG vs RPC | Alpha/Risk/Conf |
|---|---|---|---|---|---|---|---|
| KMNO `KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS` | liquid, Orca KMNO/USDC $1,159,539 | 11.8s cold / 23 (7.2s after latency fix) | all ok, liquidity unsupported (Orca) | price 0.000%, reserve 0.000%, vol24 0.000% | 55,763 = chart; top10 52.3903% = row sum | no/no = null/null, dec 6/6 | 28.11 / 19.63 low / 87.8 |
| RAY `4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R` | liquid, Raydium RAY/USDC $5,203,191 (fresh pool, not snapshot RAY/SOL) | 2.3s / 11 (PnL cache) | all ok, liquidity unsupported; selected top_traders 404, noted | price +0.071%, reserve +0.012%, vol24 +0.080% | 214,345 vs chart 214,355; top10 82.8883% = rows | no/no = null/null, 6/6 | 41.55 / 24.5 **high, top10 gate** / 90.3 |
| PONKE `5z3EqYQo9HiCEs3R84RCDMu2n7anpDMxRhdK8PSWmrRC` | meme liquid, Raydium $924,034 | 5.8s / 14 | all ok, liquidity unsupported | 0.000% / 0.000% / 0.000% | 68,094 vs 68,044; top10 51.5927% = rows | CG yes/no; RPC mint authority `11111111111111111111111111111111`, freeze null, 9/9 | 36.13 / 19.24 low / 91.1 |
| Punch `NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump` | meme PumpSwap $376,183 | 9.1s / 20 | all ok incl. liquidity (3 events) | price +0.066%, reserve +0.477%, vol24 +0.007% | 32,431 vs 32,603; top10 16.3662% = rows | no/no = null/null, 6/6 | 35.21 / 4.85 low / 96.8 |
| CATE `Ai66LHZG9MCzg1WKdawwqduVAXpNDUuV8M3uyq5ppump` | meme, **not in scan**, PumpSwap $1,234,738 | 8.0s / 16 | all ok, 50 liquidity events | price 0.000%, reserve −0.021%, vol24 +0.005% | 143,119 vs 143,143; top10 17.092% = rows | no/no = null/null, 6/6 | 30.69 / 3.56 low / 92.8 |
| Spacecat `7pJduxuJwUtrv4wiC837s9ozhqs8woiKJgVjfHvy3DzP` | young/small (pool 03:14Z same day), $36,568, 4 candles | 9.2s / 22 (5.3s retest) | holder rows initially empty (see fix 5); retest 2,092 holders, 40 rows | price −0.211%, reserve 0.000%, vol24 0.000% | initially null/0, concentration unknown — not invented | no/no = null/null, 6/6 | 28.49 / 27.5 low / 68.25 |
| GEKKO `2rA7wLGp7EqXZdpGx268ZojNNKWovkUWRKEa96VBpump` | thin PumpSwap $4,605 | 11.3s / 22 | all ok, 0 liquidity events observed | 0.000% / 0.000% / 0.000% | 198 vs chart 175; top10 62.6774% = rows | no/no = null/null, 6/6 | 47.49 / 36.16 **high, thin-reserve gate** / 94.4 |
| `not-a-real-mint!!` | invalid | 0.46s / 0 upstream | — | HTTP 400 "mint must be a Solana base58 address" | — | — | — |

Timestamps: GeckoTerminal 03:45:59Z–03:50:26Z, app `fetchedAt`
03:46:18Z–03:50:44Z on 2026-12-12, calls spaced 30s+; retests 03:54:47Z and
03:55:22Z. Name, symbol, pool address and pool creation time matched the
source exactly for all 7. Holder-count vs chart-latest differences (≤0.5%,
GEKKO 198 vs 175) are the provider's own Beta series lag, shown as returned.

**UI check (method, honestly):** the real `renderDetail()` from
`public/app.js` run in a VM with DOM stubs (not a visual browser check).
For every detail above, price/liquidity/FDV/volume metrics, the three score
rings and all 20 Alpha+Risk+Confidence component rows in the rendered HTML
matched the API numbers (display rounding only), with no NaN/Infinity.

**Smart-money reality check:** cohort built for all 7 (12 wallets checked;
qualified 0–6), but qualified flow was $0 in every fetched 300-trade window.
Matching itself works (Spacecat: 12/12 cohort wallets in the trades, none
qualified); liquid tokens' 300 trades cover only minutes, and shortlist
wallets crowded out the selected token's traders (fix 4). Alpha's 25
smart-money points therefore usually score 0 — honest, but a real limit.

## 4. Bugs and weaknesses found and fixed

1. **Unsupported liquidity scored as a clean measured 0** (`d0fbbb5`):
   adapter turned unsupported/unavailable into `[]`, which analytics reads
   as an observed "0 events" — every Orca/Raydium pool got a measured 0 risk
   component and inflated Data Confidence. Now `null` = unknown/missing.
   Regression test added.
2. **Exact duplicate trade rows double-counted cohort flow** (`d0fbbb5`):
   analytics deduped its own flow, the adapter cohort sum did not. Deduped
   in `normalizeTrades`. Regression test added.
3. **Stale snapshot pool re-dated as fresh detail** (`3718ea8`): past 15
   minutes the detail refetches the pool/top pools (one extra call). Live
   proof: RAY resolved to the real $5.2M RAY/USDC pool, not the cached
   $1.1M RAY/SOL row.
4. **Selected token's traders crowded out** (`00a8081`): within a bot
   bucket, the selected token's top traders get PnL calls before shortlist
   meme wallets.
5. **Empty holder panels said "ok"** (`00a8081`): zero-row holders chart /
   top holders are now unavailable.
6. **Pool labels** (`00a8081`): top_pools details showed dex `orca` and no
   quote; now `Orca`, `USDC` (labels only, mints from relationships).
7. **Latency/loading** (`d0fbbb5`, `00a8081`): scanner body memoized +
   gzip (720KB → 46KB); wallet PnL calls overlap 4-at-a-time behind a paced
   start gate (same start spacing, 429 stops later starts). Cold KMNO
   11.8s → 7.2s, Spacecat 9.2s → 5.3s on retest.

## 5. Limits

- One provider family (CoinGecko/GeckoTerminal) + Solana RPC; no second
  market-data vendor to triangulate price. GeckoTerminal public vs Analyst
  seconds apart is a consistency check, not ground truth.
- Trades = most recent 300 (minutes on liquid tokens); OHLCV current candle
  may be incomplete; holders/top-traders are Beta; wallet PnL capped at 12
  candidates and 300 token rows; cohort flow is often zero (above).
- PONKE's mint authority is the system-program address
  `11111111111111111111111111111111`; the app conservatively scores it
  active (+7 risk) as CoinGecko reports "yes".
- Scanner Alpha is capped by design (detail panels missing = 0); a low Risk
  with unknown components is not a safety finding.
