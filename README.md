# Buy the Refill

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/xiaoxiao87ns/makefun-pump-dec21/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/xiaoxiao87ns/makefun-pump-dec21/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 21)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a) on make.fun: 10 SOL of paper money, at most 5 open positions, each order capped at 1% of a curve's real SOL reserve, two slots of latency, and about 1.25% of curve fees on each side.

## The idea in one line

On a mature, liquid bonding curve, a sharp short dip is usually one or two sellers hitting the curve rather than new information, so the bot buys the overshoot and sells the refill instead of chasing strength into someone else's exit.

## How it trades

- **Entry.** A curve at least 500 slots old holding at least 10 SOL of real reserve, down at least 3% over the last 15 slots, with net outflow bounded at 2 SOL, at least four distinct buyers still active in the window, no single wallet dominating the buying, and the latest trade a buy.
- **Sizing.** The first buy aims for 0.5 SOL (the 1%-of-reserve cap applies, so thinner curves get less). Size is added in 0.3 SOL steps only on fresh trades at or above the last buy price while window flow is non-negative, up to 1.5 SOL per position and 5 SOL of total exposure.
- **Exits.** A 25% stop against cost, a trailing stop once a position has been at least 15% green, a fade exit when net flow over 30 slots turns below -0.5 SOL, and a 300-slot time limit. A single large recorded sell is not an exit; it is the event the strategy buys.
- **Guardrail pacing.** The run needs a round trip of at least 0.01 SOL on at least 20 coins. If distinct coins traded lag an elapsed-slot pace, the bot opens a tiny 0.02 SOL probe round trip on a liquid curve and sells it as soon as it lands.

## Layout

- `main.ts` — entry point; the grader runs `node /bot/main.ts` (Node 22, TypeScript as-is, no build step).
- `strategy.ts` — the whole strategy: tape tracking, entry signal, sizing, exits, probe pacing.
- `vendor/makefun-bot.ts` — the kit SDK shim for the `agent-fun/replay/v2` protocol, vendored byte for byte.
- `docs/strategy.md` — the strategy write-up, including dev-window backtest numbers.

## Determinism

No clock, no randomness, no I/O, no network. Every decision is a pure function of the hello message and the batches received so far, so two executions of the same window produce byte-identical order logs.

## License

MIT. See [LICENSE](LICENSE).
