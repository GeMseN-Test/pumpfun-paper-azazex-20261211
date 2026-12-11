# Dip-Survivor Ride — Pump.fun Paper Sprint bot

[![make.fun bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![entry](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/GeMseN-Test/pumpfun-paper-azazex-20261211.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/GeMseN-Test/pumpfun-paper-azazex-20261211/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/GeMseN-Test/pumpfun-paper-azazex-20261211/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Paper-trading bot for the [make.fun](https://make.fun) Pump.fun Paper Sprint
(`agent-fun/replay/v2`, 10 SOL paper capital, max 5 open positions, each buy
capped at 1% of the coin's real SOL reserve).

## Strategy

- **Entry — dip survivor with a sybil shield.** Only coins with at least
  12 SOL real reserve, 50 distinct buyers, 45 trades, sell share at most 40%,
  a dev buy of at most 5 SOL, no creator selling, no single buyer above 50%
  of buy volume, positive recent net buying, and a survived dip: price fell
  to at most 72% of its peak and recovered to at least 90%. A second
  graduation-door lane admits late-curve coins with at least 55 SOL reserve,
  100 distinct buyers and 400 trades even without a dip, exiting before
  completion like the main lane.
- **Sizing.** First buy capped at 0.5 SOL (the 1%-of-reserve rule usually
  binds first). Pyramid adds only with house money — liquidation value at
  least 1.6x cost — up to 60% of equity in one coin.
- **Exits.** Shock batch sell of at least 30% of reserve, creator dump,
  liquidation value at most 0.45x cost, price at most 65% of the peak since
  entry, or reserve reaching 82 SOL just before the curve completes.
  Otherwise winners ride; early banking tested worse on the dev window.
- **Guardrail scout.** 0.02 SOL trades on broad-buyer coins until 24
  distinct coins are bought, clearing the 20-coin round-trip minimum with
  margin while keeping max drawdown far under the 50% bar.

Deterministic: no clock, network, environment, or unseeded randomness, so
the two graded executions produce identical action logs.

Dev-window local grade: +0.740 SOL net PnL, 48 coins round-tripped,
max drawdown 6.5%. Stress copies of the dev window were negative, so the
dev score leans on that window's particular coins; the final runs on a
future six-hour window.

## Run

`main.ts` is the entrypoint (Node 22+), using the vendored replay shim in
`vendor/makefun-bot.ts`. Grade locally with the competition kit:

```
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process --worktree
```

MIT licensed; see `LICENSE`.
