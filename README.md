[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/oy-builds/pump-flow-sprint-20261215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/oy-builds/pump-flow-sprint-20261215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Pump Flow Sprint

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`, ranked by `net_pnl`). Paper money only; no real funds,
no network, no clock, no randomness — two executions emit identical order logs.

## Strategy

Most fresh pump.fun curves die and every trade pays roughly 2.5% in round-trip
curve fees, so the bot trades rarely and small. It waits for a young curve with
real SOL behind it and a short tape of broad buy flow — several distinct buyers,
net inflow over a 250-slot window, price rising toward its window high, and no
single wallet dominating the buys — then places one small convex bet (0.08 SOL),
never averaging into a pump, never re-entering a mint, and at most 22 real
entries in the window, with an equity floor that stops new entries after a
marked drawdown. Local grading showed larger, later, pyramided entries bleed
several SOL to fees and exit liquidity; small early bets lose slowly and let
the rare runner pay for the losers.

Exits are mechanical: take-profit, a trailing stop once a position has been
meaningfully green, a hard stop against cost, a flow-reversal exit when the tape
flips to net selling, and time/staleness limits so a position slot is never
parked in a dead curve.

The guardrail (round trips of at least 0.01 SOL on at least 20 coins) is covered
by real entries first; if the distinct-coin pace falls behind schedule, tiny
0.015 SOL probe round trips on liquid, non-crashing curves close the gap at
negligible fee cost.

## Layout

- `main.ts` — the whole strategy; run by the grader as `node /bot/main.ts`.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
