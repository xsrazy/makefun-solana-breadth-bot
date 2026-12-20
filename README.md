# Solana Breadth Bot

[![make.fun bounty](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/xsrazy/makefun-solana-breadth-bot/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/xsrazy/makefun-solana-breadth-bot/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly paper-trading bot for the make.fun bounty
[u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/bounties/u-vinzsenzo-hourly-solana-trading-5475075b):
$10,000 of paper money across seven Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF)
on hourly bars under the `agent-fun/bars-replay/v1` harness (1-bar latency, 10bps fee + 5bps
slippage, max 25% weight per asset, long only, no leverage). Ranking is net PnL over a 3-day
forward window; a prize requires beating buy-and-hold, at least 8 trades, and max drawdown
at or under 25%.

## Strategy: Adaptive Breadth Momentum

Chosen by backtesting several candidate strategies on the dev kit (136 hourly bars) across nine
cold-start windows (full window, both halves, and rolling 72h windows matching the final):
it beat buy-and-hold in 8 of 9 windows with max drawdown under 4% and at least 18 trades in
every 72h window, while the as-proposed alternatives either churned or, in dead windows,
never traded at all and would have failed the minimum-trades guardrail.

- **Starter basket (bar 0):** 50% of equity split equally over the universe, so an uptrend
  from the first bar is not missed while indicators have no history yet.
- **Breadth gate (every 12 bars):** count assets closing above their EMA24; trade only when
  at least 4 of 7 do. Rank assets with positive 12h return above EMA24 by volatility-adjusted
  momentum (12h return / ATR%). Breadth 6-7: hold the top 4 at 100% exposure; breadth 4-5:
  top 3 at 85%. Inverse-ATR sizing, capped at 25% per asset.
- **Hysteresis:** held assets with positive 12h return can stay in the pick list; if the gate
  closes but breadth is still at least 2, held assets down less than 2% over 12h are kept
  rather than sold into a dip. Otherwise the bot goes to cash.
- **Trailing exit (hourly):** sell when close falls 2.5 x ATR14 below the highest close
  since entry.
- **Drawdown guard:** halve exposure at 8% drawdown from peak equity; go to cash at 15%.
- **Trade floor:** if flat at a rebalance at bar 42 or later, buy the top-2 by 12h return at
  15% each, so the minimum-trades guardrail cannot fail in a dead window.

The bot is deterministic (decisions only from bars received; no network, no randomness, no
secrets), so two executions produce identical action logs. Sell proceeds fund buys one bar
later, as the harness requires.

## Run / grade locally

The entry is a single Node 22 TypeScript file speaking the bars-replay line protocol on
stdin/stdout, using the vendored SDK in `vendor/makefun-bars.ts`:

```sh
node main.ts   # reads hello/batch lines on stdin, writes reply lines on stdout
```

With the competition kit, grade it exactly as the server grades the dev phase:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## License

MIT. See [LICENSE](LICENSE).
