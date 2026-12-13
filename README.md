# Pump.fun 6h Paper Replay — Conservative Momentum Bot (Akun 2)

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/tryaomembe-source/pump6h-akun2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/tryaomembe-source/pump6h-akun2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL on 10 SOL paper capital).
Entrypoint: `main.ts` (Node 22+, TypeScript run as-is), SDK shim vendored in
`vendor/makefun-bot.ts`.

## Strategy in one paragraph

Never snipe creates. Only buy coins that already proved demand — real SOL
reserve in a liquid band, enough trades and distinct buyers, net buy flow,
price rising but not vertical, no whale-dominated flow, creator not dumping —
size small, and leave fast (take-profit, stop-loss, trailing stop, time stop,
reserve-collapse and flow-flip exits). Cycle positions so the guardrail
(round trips ≥ 0.01 SOL on ≥ 20 coins, max drawdown ≤ 50%) is met without
betting the account on any single coin.

## Entry filters (all must pass)

- Real SOL reserve between 8 and 220 SOL (liquid enough for the 1%-of-reserve
  order cap to allow a meaningful size, not so mature the move is over).
- Coin age ≥ 50 slots and ≥ 14 trades; last trade within 45 slots.
- Last ~300 slots: ≥ 6 distinct buyers, ≥ 8 buys, buy volume ≥ 1.35× sell
  volume, top buyer ≤ 42% of buy volume.
- Price change over ~300 slots between +4% and +85% (momentum, not a chase).
- Creator net flow (decayed) not below −1.5 SOL (creator not dumping).
- Per-mint cooldown of 600 slots after an exit; max 3 new entries per batch,
  max 5 open positions (harness cap).

## Sizing

`min(0.28 SOL, 0.9% of real reserve, 3.5% of equity)`, clipped to 95% of the
harness order cap; skipped below ~0.0167 SOL where round-trip tx fees
(~0.00021 SOL) plus ~2.5% curve fees would eat the trade. Buy slippage
tolerance 350 bps.

## Exits (checked every batch, sell slippage 600 bps — exit certainty first)

- +45% gain: sell all. +20%: sell half, trail the rest.
- −12% stop loss. Trailing stop: −10% from peak once peak ≥ +10%.
- Time stop after ~1100 slots. Reserve collapse below 62% of entry reserve.
- Flow flip: sell volume > 1.8× buy volume (≥ 4 sells, last 150 slots) while
  gain < +5%.

## Risk / guardrail handling

- Equity marked every batch; new entries stop if drawdown from peak > 16%
  or equity < 8.6 SOL, protecting the ≤ 50% max-drawdown guardrail.
- Distinct-coin counter tracks buys ≥ 0.01 SOL. If fewer than 22 coins are
  traded and the remaining window gets tight, small 0.0125 SOL filler round
  trips on the most liquid active coins top the count up; fillers exit after
  ~140 slots unless already down more than 4%.
- No new entries in the last ~500 slots of the estimated 6h window.
- Fully deterministic: no randomness, no network, no clock reads — decisions
  depend only on harness batches, so the two grading executions match.

## Files

- `main.ts` — the bot. `vendor/makefun-bot.ts` — make.fun replay SDK shim.
- `NOTES.md` — design notes and constraint analysis.
