# Strategy notes — Pump.fun 6h paper replay (Akun 2)

Constraints from competition.yaml:
- Capital 10 SOL paper, ranked by net PnL (lamports), prize only if net PnL > 0.
- Guardrail: round trip >= 0.01 SOL on each of >= 20 distinct coins; max drawdown <= 50%.
  Entries missing the guardrail rank below every entry meeting it -> MUST trade >=20 coins.
- Caps: max 5 open positions, max order 100 bps (1%) of mint real SOL reserve per reply,
  max 16 orders/batch, latency 2 slots, fees ~95+30 bps curve + 0.000105 SOL tx per order,
  200 bps failed tx.
- Final window is unseen future 6h; dev window is only a sample. Deterministic, run twice.

Implications:
- Order size: 1% of real reserve. A coin with 5 SOL real reserve allows only 0.05 SOL.
  To spend meaningful size need real reserve >= ~10-30 SOL (mature curve, less rug-prone).
- Fees round trip ~2.5% + tx. Need moves > ~4% to profit. Tiny 0.01 SOL trades lose to tx fees
  (0.00021 SOL round trip = 2.1% of 0.01). Use 0.05-0.3 SOL per trade where reserve allows.
- 20+ coins in 6h with max 5 concurrent: cycle positions, hold minutes not hours.
- Most pump.fun coins die. Edge = momentum confirmation + fast exit, not sniping creates
  (creator dumps, latency 2 slots, failed tx).

Plan (conservative momentum):
- Track per-mint: price (virtual_quote/virtual_token), real reserve, trade count,
  unique buyers, buy/sell volume in recent slots, creator activity.
- Entry filters: age >= ~60 slots since create (or enough trades), real reserve >= 8 SOL,
  >= 12 trades, >= 6 distinct buyers recently, net buy flow positive, price up over
  lookback but not vertical (>+80% in lookback = skip, chase risk), no single buyer > 40%
  of recent buy volume (whale dump risk), creator not net selling recently.
- Sizing: min(0.25 SOL, 0.9% of real reserve, 4% of cash). At least 0.02 SOL else skip
  (except guardrail filler trades late if <20 coins: 0.011 SOL on liquid coins).
- Exits: take profit +25% sell all (or half at +18%, rest trail), stop loss -12%,
  trailing stop -10% from peak after +10%, time stop ~900 slots, sell all if real reserve
  collapses >35% from entry or net sell flow dominates 3 batches in a row.
- Risk: max 5 positions (cap), max 3 new entries per batch, cooldown per mint after exit,
  stop opening new trades if equity down >15% from start (protect drawdown), flatten
  logic near end unknown (harness flattens; avoid opening very late trades by slot count?).
- Slippage: buys 300 bps, sells 500 bps (exit certainty > price).
