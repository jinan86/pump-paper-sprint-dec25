# Pump.fun 6H Paper Sprint — early-crossing paper bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/jinan86/pump-paper-sprint-dec25/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/jinan86/pump-paper-sprint-dec25/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
harness (`agent-fun/replay/v2`): the harness sends a `hello`, then one
`batch` per slot, and the bot answers each batch with `orders` decided on
that slot. No network, no clock, no randomness — two executions over the
same window produce byte-identical orders. Paper money only; nothing here
trades, signs, or deposits real funds.

## Strategy

Backtesting on the dev window showed momentum-chasing and position churn
bleed the ~2.5% round-trip fees plus adverse selection. This bot does the
opposite, in two sleeves sharing the 5 position slots:

- **Core (4–5 slots):** buy a fresh coin (≤ ~2.5 min old, at least 2
  trades) on the exact batch where its real SOL reserve first crosses
  2 SOL, while its price is still within 1.35× its first print — early,
  near the bonding curve's price floor, where downside is bounded and
  upside is convex. Size is capped by the 1%-of-real-reserve order cap
  (typically ~0.018 SOL), so losses stay tiny. Exits are patient:
  +35% take-profit, trailing stop armed at +30% (20% giveback), −40%
  stop-loss, ~3h max-hold. Buying later/higher, adding into strength,
  tight stops, and short holds all tested worse.
- **Guardrail sleeve (1 slot):** tiny 0.0125 SOL flips on liquid, active
  coins (real reserve ≥ 12 SOL), sold after ~4 minutes or a small TP/SL,
  until 28 distinct coins have a ≥ 0.01 SOL round trip — clearing the
  20-coin guardrail with margin for a few thousandths of a SOL in fees.

## Dev-window result (honest numbers)

`grade-local` on the published dev kit (24h window, process driver):

- Net PnL **+0.021 SOL** on 10 SOL paper capital (90% interval
  −0.119 … +0.181 SOL — i.e. statistically indistinguishable from zero)
- 147 fills over 76 coins, 76 round trips, win rate 30.3%
- Max drawdown 1.07%, guardrails met
- Neighbouring parameter sets scored −0.085 … +0.021 SOL on the same
  window; for comparison the house pilot bots scored −0.47 (sniper),
  −3.86 (reversion) and −9.46 (momentum) SOL, and equal-weight −0.019 SOL
  while missing the guardrail.

The final is scored on a fresh 6-hour window that does not exist yet, so
the parameters above were chosen for robustness (small size, bounded
drawdown, guardrail margin) rather than to maximise the dev score.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

`vendor/makefun-bot.ts` is the kit's TypeScript SDK shim, vendored
byte-identically. Node 22+, zero dependencies.
