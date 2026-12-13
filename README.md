# Pump.fun Paper Sprint: Sharpest 6h Trader Wins — second-wave dip bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/lxgy1024/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-lxgy1024/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/lxgy1024/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-lxgy1024/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A conservative paper-trading bot for the make.fun pump.fun replay
(`agent-fun/replay/v2`), run by the grader as `node main.ts`. It trades
paper SOL only; nothing here touches a real wallet.

## Strategy: buy the second wave, not the launch

Most pump.fun coins spike and die within minutes. This bot ignores the
launch entirely and only buys a coin that has already survived a
pullback and is being bought again by many different wallets:

- 250–9000 slots old, still ≥40% above its create price;
- pulled back 12–35% from its peak (never buying the top);
- ≥35 SOL real reserve, ≥2.5 SOL lifetime net inflow, ≥10 distinct
  non-creator buyers, creator has never sold;
- sell flow ≤35% of gross flow, and fresh net buying from ≥3 buyers in
  the last 60 slots.

Stakes are small — 0.08 SOL (0.16 SOL on curves with ≥80 SOL real
reserve), at most 3 main positions, one shot per coin, capped by the
harness's per-order reserve limit and by free cash. Exits are mechanical:
+22% take-profit, −9% stop-loss, a trailing stop armed at +10% that
exits 12% below the best liquidation value, creator selling, heavy
recent outflow, 500 slots of staleness, or a 1600-slot time cap.

The guardrail minimum bar (a ≥0.01 SOL round trip on ≥20 coins) is
covered by tiny 0.015 SOL probe round trips on deep, calm curves, one at
a time, paced by elapsed slots toward 24 distinct coins and sold as soon
as the buy lands.

Deterministic: no clock, no randomness, no network, no secrets — only
the vendored SDK shim in `vendor/makefun-bot.ts` (byte-identical copy of
the kit's `sdk/ts/makefun-bot.ts`).

## Layout

- `main.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit SDK shim (vendored, unmodified).
- `LICENSE` — MIT.
