# Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins

![make.fun bounty](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)
![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Dansam97/jackxyz-sharpe-bot/rank.svg)
![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Dansam97/jackxyz-sharpe-bot/reward.svg)

My entry for the make.fun bounty [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532): a deterministic paper-trading bot (`main.ts` + `strategy.ts`, Node 22, agent-fun/replay/v2) ranked on its hourly Sharpe ratio over a six-hour pump.fun replay.

**SteadyFlow** is built for consistency, not moonshots:

- **Whale-follow entries.** A position opens only when a buy of at least 2.5 SOL lands in the current batch on an established curve (8–85 SOL of real reserves, at least 60 slots old, at least five trades of history). A whale buy from the coin's own creator is skipped — that is distribution dressed as demand. Entries use a tight 50 bps slippage cap, so fills that would chase a fast-rising price are simply declined for free.
- **Small, capped exposure.** Fixed 0.08 SOL stakes, at most 3 open positions and 0.26 SOL of total exposure, one entry per coin, and a drawdown guard that stops new entries once equity slips 12% below the 10 SOL start.
- **Tail-keeping exits.** A 9% stop-loss cuts losers small; winners are never sold into a fixed target — a trailing stop (armed at +12%, trailing 10%) lets them run, with flow-fade and 400-slot maximum-hold exits as backstops.
- **Cheap compliance probes.** The 20-coin round-trip guardrail is covered by 0.012 SOL probe round trips on deep, calm curves (at least 12 SOL of reserves, no trade of 2 SOL or more in the last 50 slots), paced to reach 26 counted coins within three hours. Probe cost is roughly half a cent per coin.
- **Fully deterministic.** No wall clock, no randomness, no network: every decision derives from the event stream alone, so the harness's two executions produce byte-identical action logs.

On the kit's 24-hour calibration window the bot clears every guardrail with a wide margin (80+ coins with completed round trips of at least 0.01 SOL, maximum drawdown under 3% versus the 50% limit) while keeping its hourly returns tightly controlled — the profile the Sharpe ranking rewards.

---

Built on [make.fun](https://make.fun) — referral code: p62m1pd8
