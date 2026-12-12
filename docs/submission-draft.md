# SolTide — Superteam submission draft (Trading track)

Updated 12 Dec 2026. **Local draft only — nothing has been submitted and no
video has been uploaded.** Submission closes 15 Dec 2026 23:59 UTC
(16 Dec 2026 06:59 WIB), per the hackathon research in
`../../research-rules.md`.

## Requirements verified from the public listing (12 Dec 2026)

Listing: https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data/

The public "What to submit" section requires:

- a link to the live app or demo (repo link only if there is no UI);
- a public GitHub repo;
- a demo video of up to 3 minutes on **YouTube, Loom or X**, viewable by
  anyone with the link — so a hosted video URL is required, not a local file;
- a README with setup steps and an `.env.example` (no real keys), a short
  "How Coingecko API is used" section, a "How Solana is used" section,
  **two to four screenshots or GIFs**, and — for an existing project — what
  was built from 1 Dec onwards (SolTide is new, built during the window);
- CoinGecko API data attributed wherever it is shown, following the
  attribution guide. Anything else (docs/deck) goes in the repo.

The exact logged-in Superteam Earn form fields, field names, character
limits and any extra questions are **not visible on the public page** and were
not verified (no sign-in was done for this draft). The text below is therefore
prepared as paste-ready blocks. Check the form and Superteam Earn terms in the
logged-in UI before submitting.

---

## Paste-ready submission text

**Project name:** SolTide

**Track:** Long Tail — Trading & Financial Markets with CoinGecko Data
(one project, one track)

**One-liner:** SolTide — see the money flow before the price wave: early
accumulation detection, tracked profitable-wallet screening, volume/momentum
anomalies and token risk for Solana pools, combined into a transparent Alpha
Score with Risk and Data Confidence kept separate.

**Live demo:** https://soltide-production.up.railway.app

**Public GitHub repo:** https://github.com/seven-dev-prog/soltide

**Demo video (up to 3 minutes, YouTube/Loom/X, anyone with the link):**
{{VIDEO_URL — hosted URL not available yet; nothing uploaded for this draft}}

**Screenshots:** {{FINAL_SCREENSHOTS — 2–4 to be retaken from the live
Analyst-mode deploy and placed in the README; the current README images are
from the earlier keyless version}}

**Problem and user:** By the time a Solana token is trending, the move has
often already happened — and the loudest signals (raw volume, price change)
are exactly the ones thin liquidity and a few dominant wallets can fake.
SolTide is for the trader who wants the earlier, quieter evidence first: is
buying broadening before price extends, do any historically profitable
wallets pass strict screening, is the volume anomaly real against its own
baseline, and what could make the token dangerous regardless of momentum?

**What it does — five priorities:**

1. Early Accumulation Detection — volume against a prior-candle median
   baseline, buy pressure and buyer breadth, observed net trade flow, holder
   growth when available, and whether price is already extended.
2. Smart Money Tracking — a tracked cohort screened from CoinGecko top
   traders by realised PnL, token win rate, sold-token count,
   zero-cost/transfer-in profit, concentration and bot-like activity. Flow is
   reported only from wallets that qualify, in the trade sample actually
   fetched. It is a tracked cohort, not all smart money on Solana, and the UI
   says so.
3. Volume & Momentum Analysis — OHLCV anomalies with the current window
   excluded from the baseline, multi-window momentum, buy pressure, turnover,
   large-trade and wallet-dominance indicators.
4. Token Risk Detection — holder concentration, developer share, mint/freeze
   authority, thin liquidity, pool age, suspicious activity, supported
   liquidity removals, and hard gates with evidence and thresholds.
5. Alpha Score — transparent 30/25/25/10/10 evidence score. Missing or
   insufficient components score 0 and weights are never renormalised; Risk
   Score and Data Confidence are shown separately, never averaged into Alpha.

Supporting: pool scanner with filters, token page or pasted mint,
price/volume chart, deterministic evidence report, and a local watchlist with
in-app alerts checked when the app loads or refreshes.

**Verified live, 12 Dec 2026:** The Railway deploy runs in Analyst mode with
a 60-pool Solana megafilter scan. In one live token-detail check (CATE), all 22
Analyst calls returned 200, returning 96 OHLCV candles, 300 trades, 143,114
holders, 27 holder-history points, 40 top holders and 50 liquidity events.
These are dated observations from that check, not permanent figures; the app
shows its own sources and timestamps. That first check caught a real flaw:
ranking candidates by visibility and PnL selected only MEV/market-maker
wallets with millions of trades, so 0 of 12 qualified. Candidate selection
now spends the capped PnL calls on plausible trade counts first, and
qualification requires at least $1,000 realised PnL (a second live report
showed $12 records passing). Re-verified live the same day: 4 of 12 qualified
for CATE and 1 of 12 for KMNO, with cohort flow honestly zero in the fetched
300-trade windows — shown as zero, never renormalised.

**How CoinGecko API is used:** CoinGecko data drives the product, not just its
labels. Scanner: Analyst onchain pool megafilter for Solana trending and
newly created pools (keyless mode uses GeckoTerminal trending pools), plus one
batched `/coins/markets` call for SOL context and verified market data —
unverified market cap stays null and FDV is labelled FDV. Token detail: pool
OHLCV and trades, with trade direction re-oriented to the selected mint so
cohort flow cannot be inverted by a provider pool-base convention. Analyst
panels: token info, holder history, top holders, top traders, wallet PnL and
liquidity events where the DEX is supported (unsupported DEXes are shown as
unsupported, not zero removals). The key lives only in a server environment
variable and is sent only in the `x-cg-pro-api-key` header; caching, spacing,
a refresh cooldown and HTTP 429 stop-guards protect rate limits.

**How Solana is used:** Solana onchain data end to end — DEX pools, SPL token
mints, pool addresses, reserves, trades, holders, wallets and pool age — with
full mint and pool addresses shown for verification, plus an optional sparing
Solana JSON-RPC `getAccountInfo` check for mint supply/decimals and
mint/freeze authority (disable with `SOLANA_RPC=off`; an RPC failure is shown,
not replaced with invented data). No wallet connection or signature is
required to inspect public data.

**Methodology and limitations, honestly:** Alpha is an evidence score, not a
probability of profit or a recommendation, and no backtested profit claim is
made. Too few prior candles or a zero median means "insufficient history",
not a giant multiple. Token win rate is sold tokens with realised PnL > 0
over all sold tokens — not per-trade win rate — and checks that cannot be
verified do not pass. CoinGecko PnL can treat transferred-in tokens as zero
cost, and cohort discovery from scanned tokens is biased toward wallets
visible in popular tokens; candidate selection is capped, so a token can
legitimately show zero qualified wallets. This is a capped scanner and
on-demand analysis, not continuous monitoring of every Solana token or
wallet; liquidity events are supported for only some DEXes; alerts are local
and checked while the app is open; a low risk score with many unknown
components does not mean safe. Not financial advice.

**Execution:** Zero dependencies, Node >= 20, no build step and no
`npm install`: `node server.mjs` and it runs, opening on a real dated bundled
snapshot; `npm test` runs the suite (66/66 passing, after
1,600 + 854 fuzz scenarios found and fixed real bugs). New project built
during the hackathon window (from 1 Dec 2026), one track only: Trading. Data
powered by CoinGecko; on-chain data provided by GeckoTerminal. Not affiliated
with or endorsed by CoinGecko.

---

## Demo video outline (target 90–150 seconds, max 3 minutes)

Record from the live Analyst-mode deploy, real screen only. If the token shown
has zero qualified wallets, say so plainly and show why candidates were
rejected — never present stubbed or unqualified flow as smart-money flow.

- 0:00–0:15 — Hook + scanner: "SolTide: see the money flow before the price
  wave." Scanner, data timestamp, provisional Alpha shortlist.
- 0:15–0:40 — One token: Alpha, Risk and Data Confidence side by side;
  separate scores, missing data scores 0.
- 0:40–1:05 — Early accumulation + volume/momentum: baseline multiple, buy
  pressure, buyer breadth, price-extension check.
- 1:05–1:30 — Smart Money panel: qualification rules and the actual result
  for that token, with the coverage limit in one sentence.
- 1:30–1:50 — Risk panel: one hard gate or concentration warning with its
  evidence and threshold.
- 1:50–2:10 — Paste a mint, watchlist/alert, methodology; close with repo +
  live URL and "evidence score, not a prediction."

## Pre-submit checklist / blockers

- [x] Live Railway URL in Analyst mode, 60-pool megafilter (verified 12 Dec 2026)
- [x] Public repo: https://github.com/seven-dev-prog/soltide
- [x] Live Analyst details: CATE 22/22 calls 200; candidate-selection and
      material-PnL fixes shipped and re-verified (CATE 4/12, KMNO 1/12
      qualified, flow zero in fetched windows)
- [x] README live URL + Analyst evidence updated and pushed
- [x] Final 4 screenshots from the live Analyst deploy in README
- [x] Demo video made locally: docs/video/soltide-demo-real.mp4, 151.4s real
      screen recording of the live app (scanner filter, CATE and KMNO mints
      typed and analysed live, untrimmed loading), English voiceover and
      burned captions. Supersedes the earlier slideshow.
- [ ] Video hosted on YouTube, Loom or X, viewable by anyone with the link
      (needs Seven's account/approval); fill {{VIDEO_URL}}
- [ ] Re-check every number in this text against the deploy at submit time
- [ ] CoinGecko/GeckoTerminal attribution visible wherever data is shown
- [ ] Read the exact logged-in form fields and Superteam Earn terms, then
      submit on the Trading listing before 16 Dec 2026 06:59 WIB
