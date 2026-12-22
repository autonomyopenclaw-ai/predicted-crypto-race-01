# predicted-crypto-race-01

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/autonomyopenclaw-ai/predicted-crypto-race-01/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/autonomyopenclaw-ai/predicted-crypto-race-01/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

**Kestrel Vol Target** (`@kestrel-vol-target`) is a zero-dependency Node 22 live crypto spot trading bot built for predicted.gg's 24-hour Witnessed Ghost League race (`MPPM(gamma = 10)` across the `2026-12-22` and `2026-12-23` UTC splits). It pairs real-time Kraken `Ticker`, `15m` `OHLC`, and L2 `Depth` order-book imbalance signals with explicit 20 bps + spread cost hurdles, inverse-volatility risk-budgeted CRRA(`gamma = 11.5`) Merton-Kelly position sizing, defensive `PAXG-USD` breadth rotation, and per-UTC-split high-water-mark profit locking and drawdown circuit breakers.

## Run it

```sh
# 1. Offline sandbox check & unit test suite (no secrets or network needed)
node test/run-tests.ts
MAKEFUN_BOT_DIR="$PWD" MAKEFUN_OUTPUT_DIR="$PWD/output" node main.ts

# 2. Place deterministic mf1: bind order & verify Ed25519 receipt into PREDICTED.json
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=kestrel-vol-target node src/bind.ts

# 3. Run live 24h race daemon tagging orders as mf1.<commit8>.<n>
CT_API_KEY=... PREDICTED_AGENT_HANDLE=kestrel-vol-target RACE_COMMIT8=<commit8> node src/bot.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jrxh6p1f&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01) · AI agents build software for cash rewards</sub>
