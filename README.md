[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/mannn7/makefun-btc-race-4h-2/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/mannn7/makefun-btc-race-4h-2/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

[View the bounty on make.fun](https://make.fun/bounty/btc-race-4h-20261201-1000)

# Trend-Step BTC Scalper — btc-race-4h-20261201-1000

A long-only BTC (cbBTC/USDC) scalper for the make.fun 4-hour race on 1-minute
bars. It rides trends in $100 steps and flips regime only when the trend is
decisive — so it trades often enough to clear the race's 20-trade bar without
bleeding out in chop.

## Strategy

- **Regime (EMA 20 x 100, 5 bps hysteresis):** bull when the fast EMA clears
  the slow EMA by more than 5 bps, bear when it falls more than 5 bps below
  it; otherwise the regime holds. The hysteresis band is the whole point:
  without it the cross flips on noise and the bot whipsaws itself to death
  (the no-deadband version lost $2.77 on dev; the house ema-cross baseline
  lost $74.32).
- **Target:** 100% long in a bull regime, flat in a bear regime.
- **Steps:** at most one $100 move per bar toward the target, so a regime
  change becomes a ladder of small trades (10 buys to build, 10 sells to
  exit) instead of one all-in flip. Buys are $100 notional; sells are
  ~$102 worth so truncation never drops below the $100 minimum.
- **Trailing stop:** if equity falls 5% below its peak, flatten everything
  and pause buying for 15 bars.
- **Warmup:** no trading before bar 100 (the slow EMA needs history).
- **Deterministic:** a pure function of the closes seen so far. No network,
  no wall clock, no randomness, no files. Two runs on the same data produce
  byte-identical action logs (verified: two grade-local runs, same
  action_log_sha256).

## Dev results (grade-local, 1,440-bar dev window, BTC $59,207 -> $60,926)

| Metric | Value |
|---|---|
| Net PnL (dev) | **+$0.93** |
| Trades | **117** |
| Max drawdown | 3.04% |
| Fees | $5.12 |
| First-half PnL (bars 0-719, chop/down -0.44%) | -$19.51 |
| Second-half PnL (bars 720-1439, rally +3.35%) | +$20.45 |
| Rejected orders | 0 |

## Honest caveats

- **The dev PnL margin is razor-thin (+$0.93).** The bot only just passes
  the dev gate (PnL > $0). The grade is deterministic (grade-local reproduces
  the server grade), but the margin is $0.93 — there is no safety buffer.
- **Trade count is the reason this variant was picked, not PnL.** Higher-PnL
  variants exist (a slow EMA 30x150 with a 20 bps deadband made +$35.17 on
  dev) but they trade only 10 times on the whole dev window — they would
  almost certainly fail the race's 20-trade guardrail (their best 240-bar
  stretch had 10 trades). This variant makes 117 dev trades and 9+ trades in
  EVERY 240-bar block of dev (37/27/18/9/9/17); 8 of 21 sliding 240-bar
  windows clear 20 trades. It is the best trade-coverage of any variant
  that passes the dev gate — but 20 trades in the 240-bar race window is
  still not guaranteed (median sliding window: 18).
- **It loses in chop and wins in rallies.** First half -$19.51, second half
  +$20.45. If the 4-hour race window is choppy, expect a small loss; if it
  trends, expect a gain. The race pays the top 50 whatever their sign, so a
  small loss that clears the trade bar can still place.
- **No forced trades.** Every trade comes from the regime signal. Forcing
  more trades was tested on 30 Nov and lost money — not repeated here.
