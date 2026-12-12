# SolTide

**See the money flow before the price wave.**

SolTide is Solana trading intelligence built around one question: is a token's
activity changing before its price has already run? It scans Solana DEX pools,
looks for observed early accumulation, checks whether a tracked cohort of
historically profitable wallets is moving, separates volume anomalies from
thin-liquidity noise, and puts token risk next to every opportunity score.

It does not predict prices, promise profit, connect a wallet, or execute swaps.
Every score shows its components, missing data, sources, and timestamps.

## Five priorities

1. **Early Accumulation Detection** — volume against a prior-candle median
   baseline, buy pressure and buyer breadth, observed net trade flow, holder
   growth when available, and whether price is already extended.
2. **Smart Money Tracking** — a tracked profitable-wallet cohort discovered
   from CoinGecko top traders and screened by realised PnL, token win rate,
   sold-token count, zero-cost/transfer-in profit, concentration, and bot-like
   activity. It is not all smart money on Solana.
3. **Volume & Momentum Analysis** — OHLCV anomalies with the current window
   excluded from the baseline, multi-window momentum, buy pressure, turnover,
   large-trade and wallet-dominance indicators.
4. **Token Risk Detection** — holder concentration, developer share,
   mint/freeze authority, thin liquidity, pool age, suspicious activity,
   supported liquidity removals, and hard gates with evidence and thresholds.
5. **Alpha Score** — transparent 30/25/25/10/10 evidence score, with Risk
   Score and Data Confidence kept separate.

Supporting features are a pool scanner and filters, token page or pasted mint,
price/volume chart, deterministic evidence report, and a local watchlist with
in-app alerts checked when the app loads or refreshes.

SolTide is a new project built during the hackathon window (from 1 December
2026), entered in one track only: **Trading**.

**Live demo:** https://soltide-production.up.railway.app — Analyst mode,
deployed on Railway (the app also runs locally in one command, below).

**Demo video:** `docs/video/soltide-demo-real.mp4` — 2m31s real screen
recording of the live app with English voiceover and captions: scanner
filtering, then CATE and KMNO mints typed in and analysed live, loading
shown untrimmed.

## Screenshots

The deployed app in Analyst mode, captured 12 December 2026: a 60-pool
megafilter scan and a live KMNO evidence report (liquidity events honestly
shown as unsupported for Orca).

![SolTide overview and Analyst data status](docs/screenshots/soltide-live-01-overview.png)
![Scanner with filters and provisional Alpha shortlist](docs/screenshots/soltide-live-02-scanner.png)
![Token evidence report: Alpha, Risk and Data Confidence kept separate](docs/screenshots/soltide-live-03-token-report.png)
![Early accumulation evidence and tracked profitable-wallet cohort](docs/screenshots/soltide-live-04-smart-money-risk.png)

## Run it

Requires Node.js 20 or newer. There are no dependencies and no build step.

```bash
git clone <this repository> && cd soltide   # or unzip the source
node server.mjs                            # no npm install needed
```

Open `http://localhost:4174` (or set `PORT`). The bundled real, dated snapshot
lets the scanner open immediately. Without a key, refresh and token detail use
the official keyless CoinGecko/GeckoTerminal APIs within conservative pacing,
caching, and cooldown guards; Analyst-only panels remain honestly unavailable.

For Analyst mode, copy `.env.example` to `.env` locally or set environment
variables in your host dashboard:

```bash
COINGECKO_API_KEY=
PORT=4174
REFRESH_COOLDOWN_SECONDS=300
```

`.env.example` in this repo lists every optional variable (detail cache and
spacing, `SOLANA_RPC=off`, custom RPC URL) with no real keys.

Never commit `.env` or put the key in browser code. The key is read only by the
server and sent only in the `x-cg-pro-api-key` header.

Tests:

```bash
npm test
```

Refresh the bundled scanner snapshot from the command line:

```bash
npm run snapshot
```

## How CoinGecko API is used

CoinGecko data drives the product, not just its labels.

- **Scanner:** Analyst onchain pool megafilter for Solana trending and newly
  created pools; keyless mode uses GeckoTerminal Solana trending pools. One
  batched CoinGecko `/coins/markets` call adds SOL context and verified market
  data for mapped base tokens. Unverified market cap stays null and FDV is
  labelled FDV.
- **Token detail:** pool OHLCV and trades. Trade direction is re-oriented to
  the selected mint from the from/to token addresses, because a provider
  pool-base `kind` can otherwise invert cohort flow.
- **Analyst panels:** token info, holder history, top holders, top traders,
  wallet PnL, and liquidity events where the DEX is supported (PumpSwap and
  Meteora DAMM v2; other DEXes are shown as unsupported, not zero removals).
- **Smart-money cohort:** top traders for the selected token plus a small
  scanner shortlist, capped wallet-PnL checks, transparent qualification, and
  flow only from qualified wallets in the trade sample actually fetched.
- **Rate safety:** server-side cache, detail spacing, refresh cooldown counted
  from the attempt, timeouts, and HTTP 429 stops that host for the operation
  instead of retrying aggressively.

Data powered by CoinGecko; on-chain data provided by GeckoTerminal. Official
logos and attribution appear next to the data in the app. SolTide is not
affiliated with or endorsed by CoinGecko.

## How Solana is used

SolTide works on Solana onchain data end to end: Solana DEX pools, SPL token
mints, pool addresses, reserves, trades, holders, wallets, pool age, and
mint and pool addresses shown in full for verification. An optional, sparing Solana JSON-RPC `getAccountInfo`
check can verify the mint account, supply, decimals, and mint/freeze
authority; it can be disabled with `SOLANA_RPC=off`, and an RPC failure is
shown rather than replaced with invented data.

No wallet connection or signature is required to inspect public data.

## Methodology

### Alpha Score (0–100)

- 30 early accumulation
- 25 tracked profitable-wallet cohort
- 25 volume and momentum
- 10 liquidity quality (log scale)
- 10 price-extension discipline

Missing or insufficient components score **0**. Weights are never renormalised
to make incomplete data look complete. Scanner Alpha is therefore provisional
and usually much lower than a fully analysed token. Alpha is an evidence
score, not a probability of profit or a recommendation.

### Early accumulation and momentum

OHLCV anomaly compares the current candle/window with the median of prior
candles only. Too few prior candles or a zero median means *insufficient
history*, not a giant multiple. Holder growth combines percentage and absolute
growth so 4 to 6 holders is not treated as a surge. Suspicious patterns such
as wallet dominance or repeated sizes are indicators, never proof of wash
trading.

### Smart money

Token win rate is:

```text
sold tokens with realised PnL > 0 / all sold tokens
```

It is not per-trade win rate. Qualification requires enough sold tokens,
at least $1,000 realised PnL, minimum token win rate, limited profit from tokens sold
without recorded buys, limited single-token profit concentration, and activity
below bot-like caps. Checks that cannot be verified do not pass.

CoinGecko PnL can treat transferred-in tokens as zero cost, and cohort
discovery from scanned tokens is biased toward wallets visible in popular
tokens. The UI states this coverage.

### Risk and confidence

Risk is 0–100, higher is worse, and is never averaged into Alpha. Hard gates
include active freeze authority, very thin reserve, extreme top-10 or
developer concentration, and large supported liquidity removal. A low risk
score with many unknown components does **not** mean safe.

Data Confidence measures completeness, freshness, and sample size. It is not
the probability that price will rise.

## Limitations

- This is a capped scanner and on-demand token analysis, not continuous
  monitoring of every Solana token or wallet.
- Analyst Beta endpoints can change; partial panel failure does not
  fabricate substitutes. Verified live with the deployed Analyst key on
  12 December 2026: megafilter scanner (60 pools), and token details where
  OHLCV, trades, token info, holders chart, top holders, PumpSwap liquidity
  events, top traders, wallet PnL and the Solana mint check all returned
  real data (22/22 provider calls HTTP 200 on the first detail). The live
  test also caught two real flaws, both fixed and regression-tested:
  bot-shaped MEV wallets eating the capped PnL calls, and wallets with a
  few dollars of realised PnL qualifying as a track record. Cohort flow is
  often zero in the fetched 300-trade window, and is shown as zero.
- Early buyers are not automatically snipers or insiders. Relationship/funding
  graph depth and free-form AI chat are deliberately outside this version.
- Liquidity events are only supported for some DEXes. Pool reserve is not a
  guaranteed exit amount.
- Alerts are local and checked while the app is open; there is no 24-hour
  email, Telegram, or push monitoring.
- No backtested profit claim is made.

## Project structure

```text
server.mjs              zero-dependency server and API
lib/coingecko.mjs       CoinGecko/GeckoTerminal/Solana RPC adapter
lib/analytics.mjs       pure scoring and evidence engine
public/                 English UI and official brand assets
data/snapshot.json      real dated scanner snapshot
test/                   unit and stubbed-adapter tests
```

Built during the Superteam × CoinGecko Long Tail hackathon for the Trading
track. Not financial advice.
