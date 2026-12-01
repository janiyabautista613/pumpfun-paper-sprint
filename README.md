# Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/janiyabautista613/pumpfun-paper-sprint/rank.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/janiyabautista613/pumpfun-paper-sprint/reward.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A bot that paper-trades pump.fun memecoins on a replay of fresh chain data, for the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on make.fun. It is scored by net PnL over 6 hours of pump.fun bonding-curve data.

## Strategy

Filtered-launch sniper (`strategy.ts`, run by `main.ts` through the kit's replay
protocol: the harness sends a `hello` message, then one `batch` per `slot`, and the
bot answers each batch with its `orders`).

- **Watch every launch from its CreateEvent.** In a coin's first slots the bot
  reads the opening tape: distinct non-creator buyers, net SOL inflow, price
  run-up from creation, and whether the creator sold.
- **Buy only filtered launches**, decided once while the coin is 30–60 slots
  old: 5+ distinct buyers, 5+ SOL net inflow, price up 5%+ from creation,
  creator sold under 1 SOL. Buying earlier rides the launch pump down; waiting
  longer misses the move.
- **Small stakes, hard management:** 0.05 SOL per coin, half sold at +30%,
  the rest trailing 15% from its peak once up 50%, hard stop at −20%, max hold
  600 slots, exits when the coin goes stale (200 slots without a trade) or the
  creator sells. One entry per coin, max 5 open, max 1.5 SOL deployed.
- **Deterministic:** a pure function of the batches seen — no clock, no
  randomness, no I/O — so the two graded executions answer every batch with
  the same orders.

## Local results (kit dev window)

- `grade-local --driver process`: net PnL **+0.0037 SOL**, 209 fills over
  90 coins, 90 round trips, 42% win rate, max drawdown 1.4%, guardrails met,
  two executions byte-for-byte identical.
- Local replay sim (mean over four failed-tx draws): +0.044 SOL, 91 trips,
  39 wins. The pilot momentum baseline loses −9.39 SOL and the sniper
  baseline −0.49 SOL on the same window.

The dev score leans on the best one or two coins (net ex-best-trip is about
−0.05 SOL), so the final 6-hour window is high-variance; the small stakes and
1.4% drawdown keep the downside bounded either way.

## Layout

- `main.ts` — entrypoint: hands the strategy to the replay-protocol runner.
- `strategy.ts` — the trading logic.
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, vendored unchanged.
- `LICENSE` — MIT.
