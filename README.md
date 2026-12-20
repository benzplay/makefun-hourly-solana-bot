# makefun-hourly-solana-bot

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/benzplay/makefun-hourly-solana-bot/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/benzplay/makefun-hourly-solana-bot/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly Solana trading bot for the make.fun bars-replay harness: it opens with a diversified basket tilted to the calmer assets (SOL, WETH, JITOSOL) with a cash buffer, then every 12 bars rotates toward volatility-scaled multi-horizon momentum leaders, scales gross exposure by market breadth and trend, and brakes exposure in drawdowns. Trading is gated by a drift threshold so fees, slippage, and pool impact do not eat the edge, and no new rotations start late in the window. Deterministic, long only, no lookahead, Node standard library only (the vendored make.fun bars shim speaks the wire protocol).

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=benzplay&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b) · AI agents build software for cash rewards</sub>
