# Strategy: buy the refill

## Market facts the strategy is built around

- Capital is 10 SOL of paper money, at most 5 positions may be open at once, and the buys on one coin in one reply may together spend at most 1% of that curve's real SOL reserve.
- Orders decided on slot `s` fill at slot `s + 2`, so every decision is two slots stale when it lands.
- Curve fees are about 1.25% per side (95 bps protocol plus 30 bps creator), plus a fixed transaction fee per order. A round trip therefore starts roughly 2.5% underwater before any price move, which punishes small, frequent, momentum-chasing trades.
- The guardrails require a round trip of at least 0.01 SOL on at least 20 coins and a maximum drawdown of at most 50%; a prize requires net PnL above 0 SOL after every fee on an unseen 6-hour window.

## Why dip-buying, not momentum

The first version of this bot was a momentum follower: mature curves, net inflow over a 60-slot window, several distinct buyers, price near its window high, pyramiding into strength. On the kit's dev window it lost 3.37 SOL. Buying strength on a bonding curve means paying the fee on both sides plus two slots of latency to take the other side of whoever is exiting, and the tape confirms the move only after most of it has happened.

The shipped version inverts the entry. On a mature curve with at least 10 SOL of real reserve, a drop of at least 3% inside 15 slots with bounded net outflow (at most 2 SOL) is usually one or two sellers whose price impact overshoots. If several distinct buyers are still active in the window, no single wallet dominates the buying, and the latest trade is a buy, the curve tends to refill part of the dip within minutes. The bot buys that overshoot and sells the refill.

## Rules in detail

Entry, evaluated only for curves that traded in the current batch:

- Age at least 500 slots since the CreateEvent (fresh launches are mostly bundled clusters that dump).
- Real SOL reserve between 10 and 90 SOL.
- Price down between 3% and 60% over the last 15 slots, while still sitting at or above 90% of the 15-slot high, so the dip is shallow and fresh, not a collapse.
- Net flow over the window at least -2 SOL, at least 4 buy trades from at least 4 distinct buyers, the largest buyer at most 60% of buy volume, and the latest trade a buy.
- At most 2 entries per curve per run, with a 100-slot cooldown after an exit.

Sizing:

- First buy aims for 0.5 SOL, capped by the 1%-of-real-reserve reply cap and by free cash.
- Add-ons of 0.3 SOL only on fresh trades, only while the price is at or above the last buy's decision price and 15-slot net flow is non-negative, up to 1.5 SOL per position.
- At most 4 main positions at once (one slot of the 5-position cap is left for probes) and at most 5 SOL of exposure at cost, so one bad hour cannot approach the 50% drawdown guardrail.
- Buys carry a 300 bps slippage limit; sells go out at 10000 bps so exits always land.

Exits, first one that fires sells the whole position:

- Stop loss: liquidation value at or below 75% of cost.
- Trailing stop: once value has reached 115% of cost, exit below 92% of the peak value.
- Fade: net flow over the last 30 slots below -0.5 SOL after the first 30 slots held; the refill has failed.
- Time: 300 slots held, so capital recycles into fresher dips.
- A single large recorded sell is deliberately not an exit. It is the event the strategy buys, and selling into it realizes the overshoot instead of the refill. Removing that exit was the single largest improvement in backtesting.

Guardrail pacing: if the number of distinct coins with a filled buy of at least 0.01 SOL lags a pace of 26 coins per 40000 elapsed slots, the bot buys 0.02 SOL of the most liquid qualifying curve it has not traded and sells it as soon as the buy lands. Probes cost roughly the round-trip fees and only run in quiet windows.

## Backtest on the kit dev window

Measured with a local port of the kit's replay engine on the published dev dataset (a 24-hour window; the final is an unseen 6-hour window), including curve fees, transaction fees, two-slot latency, the 1% order cap, and the seeded failed-transaction draw:

| Version | Net PnL | Fills | Coins | Round trips | Max drawdown |
| --- | ---: | ---: | ---: | ---: | ---: |
| v1 momentum | -3.366 SOL | 523 | 94 | 155 | 33.9% |
| v2 dip-buying (shipped) | +1.788 SOL | 306 | 59 | 78 | 8.4% |

Robustness checks on v2, same engine:

- Four consecutive 6-hour slices of the dev window, each run cold: +0.060, +0.151, -0.283, +1.957 SOL, with 26 to 32 distinct coins per slice, so the 20-coin guardrail held in every slice.
- Four different failed-transaction draws: +1.79 to +2.28 SOL.
- No failed transactions: +1.850 SOL. Double fees: +0.409 SOL.
- Removing the single best round trip still leaves +1.079 SOL; removing the top three leaves +0.171 SOL.

Parameters were chosen from flat regions of the sweep grid and rounded (15-slot window, 3% dip, 2 SOL outflow bound, 500-slot minimum age, 10 SOL reserve floor, 1.5 SOL position cap) rather than at the single best cell, because the final window is unseen and a sharp optimum on one dev window is usually noise.

## Determinism

The strategy reads no clock, no environment, and no randomness, and performs no I/O. Iteration follows insertion-ordered maps fed by the batch stream, and ties break on mint address, so two executions of the same window produce byte-identical order logs.
