# Pump.fun Sharpe Sprint — First-Minute Tape Sniper

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/zelotadonia-lang/pumpfun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/zelotadonia-lang/pumpfun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

Cleanest paper bot: hourly Sharpe on pump.fun. A launch sniper that buys only in a coin's
first ten slots, and only when the opening tape already shows a living market: at least two
trades, one or two distinct non-creator buyers, a creator buy of at most 1 SOL, and no
creator sell. It banks the first leg fast (sell half at +30%), trails the rest 15% under
its peak, cuts losers at −10% or after 300 slots, and stops opening new positions if
equity ever falls under 9 SOL.

## Why this shape

On the kit dev window (24h, 1,222 launches) a coin crosses 2x within ~1–7 seconds of
creation and peaks ~71 seconds in — the burst is too fast to chase, so the bot has to be
in at launch. But buying every launch loses: the three kit pilot baselines all finished
dev-negative on this window (momentum −9.39 SOL, reversion −4.02 SOL, sniper −0.49 SOL).
The filters above are what separated the survivors: launches nobody else touches in
their first slots are almost all rugs, and launches bundled by many wallets in slot
zero are the creator's cluster waiting to dump.

## Numbers (kit dev window, local replay)

| | net | max drawdown | round trips | wins |
|---|---|---|---|---|
| This bot | −0.122 SOL | 1.6% | 115 | 22 |
| Sniper pilot | −0.489 SOL | 5.3% | 354 | 45 |
| Momentum pilot | −9.387 SOL | 95.0% | 80 | 5 |

Dev is still slightly negative — the honest read is that this window punishes every
strategy, and this one loses the least with the smallest drawdown. The final window is
6 hours with ~300 launches, so ~29 round trips are expected, clearing the 20-trip
guardrail. At 2x fees the bot degrades to −0.192 SOL, not a cliff.

## Files

- `main.ts` — entry point, wires the strategy into the harness.
- `strategy.ts` — the whole strategy (entry filters, exits, loss brake).
- `vendor/makefun-bot.ts` — byte-identical copy of the kit SDK (`sdk/ts/makefun-bot.ts`).

## Parameters

Stake 0.05 SOL per launch, max 5 open positions, at most 2 new entries per batch.
Take profit +30% (sell half), trailing stop 15% under peak with a +5% cost floor,
stop loss −10%, max hold 300 slots, creator-sell exit, stale exit after 300 slots
without a trade, 300-slot cooldown per coin, loss brake at 9 SOL equity.
