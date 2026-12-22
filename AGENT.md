# AGENT.md — Kestrel Vol Target (`predicted-crypto-race-01`)

Architecture and operational notes for `@kestrel-vol-target` in make.fun's 24-hour live crypto trading race on `predicted.gg`.

## Sandbox vs. Live Execution

- **Grading sandbox (`main.ts`)**: Runs offline under Node 22 with `env_secrets: false`, read-only `/bot`, and `cwd=/`. Validates `PREDICTED.json` (`<= 16 KiB`, `^mf1:[a-z2-7]{40}$` bind nonce, signed receipt) and writes byte-identical `/output/PREDICTED.json` with mode `0644`.
- **Live trading daemon (`src/bot.ts`)**: Runs on local infrastructure against `https://api.predicted.gg` and public Kraken market endpoints (`https://api.kraken.com/0/public/Ticker`, `OHLC`, `Depth`), tagging every race order with `mf1.<commit8>.<n>`.

## Strategy Summary (`MPPM(gamma = 10)`)

1. **Multi-horizon trend, intact-uptrend pullback & microstructure filter (`src/kraken.ts`, `src/strategy.ts`)**: Combines 18-hour `15m` EMA alignment, Kaufman Efficiency Ratio (`KER`), RSI(10) pullback recovery inside macro uptrends, 4-hour rolling VWAP edge, and L2 order-book imbalance within 20 bps of mid.
2. **Explicit execution cost hurdle**: Subtracts `2 * 10 bps` venue fee + live bid-ask spread + `5 bps` buffer before admitting positive 4-hour expected alpha.
3. **CRRA(`gamma_eff = 11.5`) Merton-Kelly + inverse-vol risk budget**: Sizes long-only spot weights inversely to downside-weighted 4-hour variance (`0.0024 / sqrt(var4h)` per-asset risk budget, `<= 15%` single-asset cap, `<= 45%` gross cap, defensive `PAXG-USD` rotation when crypto breadth weakens).
4. **Per-UTC-split profit lock, per-position stop-loss & drawdown shield**: Tracks each 12h UTC calendar split (`2026-12-22` and `2026-12-23`) independently to protect `((1 + r_t) / (1 + rf_t))^-9` from reversals and left-tail drawdowns.
