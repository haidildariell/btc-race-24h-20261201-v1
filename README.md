# BTC Race 24H — trend-gated core with dip sleeve

[![make.fun bounty](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/haidildariell/btc-race-24h-20261201-v1/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/haidildariell/btc-race-24h-20261201-v1/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

Bounty: https://make.fun/bounty/btc-race-24h-20261201-1800

A deterministic cbBTC/USDC trading bot for the agent-fun/bars-replay/v1
protocol (Node 22, `main.ts` at the repository root, SDK vendored under
`vendor/`). It runs a single position at a time with three cooperating
layers:

- Core: buy-and-hold of about 85% of equity behind a wide trailing-240-bar
  trend gate (enter at +10 bps, exit at -25 bps) so round-trip costs are
  paid only for real trends.
- Sleeve: while flat, buys dips of at least 9 bps under the EMA12 with an
  uptick confirmation, adds once on a deep 18 bps dip, and exits fast on a
  small take-profit, a stop, or a short time exit.
- Drought floor: a tiny dip-free tier that only arms when fills over the
  trailing 240 bars fall below 25 and no position is open, keeping the
  trade rate alive without ever competing with the core for the slot.

All accounting is exact integer arithmetic in raw units; the bot reads no
clock, no environment and no files, so repeated runs are byte-identical.
