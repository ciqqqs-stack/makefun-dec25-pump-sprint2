[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/ciqqqs-stack/makefun-dec25-pump-sprint2/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/ciqqqs-stack/makefun-dec25-pump-sprint2/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

# Pump Sprint Flip Bot v2 — capital first

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(agent-fun/replay/v2): 10 SOL paper bankroll, at most 5 open positions, each
order capped at 1% of a curve's real SOL reserve, ranked by net PnL after
fees. A prize needs net PnL above 0 SOL, plus the guardrail: a round trip of
at least 0.01 SOL on at least 20 coins and max drawdown of 50% or less.

## Why this shape

A round trip costs roughly 2.5% in curve fees (95 + 30 bps each way) plus two
transaction fees, and most bonding-curve coins bleed value after their
opening burst. Chasing mature momentum or holding for hours pays those fees
to ride a fade. So the bot trades rarely, small, and exits mechanically —
capital preservation first, upside from a few well-filtered flips:

1. **Launch flips** — in a coin's first 3 slots, buy only quiet launches the
   creator actually funded: real reserve 0.4–3 SOL, creator buy 0.15–2.5 SOL,
   at most 1 outside buyer, and nobody has sold yet. Stake up to 0.025 SOL
   (the 1%-of-reserve cap usually binds). Exit within 5 slots, or sooner at
   +12% / −10%, or immediately if the creator sells.
2. **Strength flips** — a coin that pulled in at least 35 SOL of real reserve
   from at least 8 distinct buyers within its first 80 slots, creator has not
   sold, and price is still within 7% of its high has real demand behind it.
   Stake 0.25 SOL, exit at +40% / −15%, after 120 slots, or if the creator
   sells.

## Risk controls and tuning vs earlier entries

- Smaller stakes (0.025 / 0.25 SOL vs 0.03 / 0.3) and a 1.5 SOL total
  exposure cap (vs 2 / 3.6): no single coin or cluster can dent the bankroll,
  keeping drawdown far from the 50% guardrail.
- At most 4 main positions, so one of the 5 harness slots always remains for
  guardrail probes; a hard cap of 64 main entries for the whole window stops
  fee bleed from overtrading.
- Buy orders carry a 25% slippage cap instead of accept-any-price, and size
  is haircut to 92% of the harness order cap so orders are not rejected or
  failed (failed transactions still cost fees). Sells accept any price:
  getting out matters more than the last basis points.
- Extra entry filters: creator must have real money in a launch, any early
  sell disqualifies a launch, and strength entries need buyer breadth
  (≥8 distinct buyers), not one whale.
- One decision per coin per channel — no averaging down, no re-entry churn.

## Guardrail pacing

A pacing probe completes cheap 0.011 SOL round trips on the most liquid
fresh curve whenever completed trips fall behind a 24-trip pace over the
first 5 hours, so the 20-coin guardrail is met early even in a quiet window
(main-leg round trips count toward the same total). The kit title says 6
hours while its resolution text describes a 24-hour final window; the pacing
satisfies the guardrail inside a 6-hour window, and main entries continue at
the same small size until 22.5 hours elapsed so a longer window is not sat
out idle.

The bot is a pure function of the batch stream — no clock reads, no
randomness, no network, no environment — so the two grading executions
produce identical action logs.

## Layout

- `main.ts` — entry point run by the grader (`node /bot/main.ts`)
- `strategy.ts` — the strategy (`createBot`, parameters in `DEFAULT_PARAMS`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte
- `.makefun/owner.json` — repository claim file
- `LICENSE` — MIT
