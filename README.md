# u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/raraaeth/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/raraaeth/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A deterministic dip-buying bot for the pump.fun Sharpe sprint, built for steady hourly returns rather than one lucky moonshot. It only buys established, genuinely active curves (at least ~750 slots old, 300+ lifetime trades, at least 5 SOL of real reserves) after a fast, deep dip of 5-20% within about 60 slots, when newer-half net buy flow has already turned positive and is accelerating, the signal holds for two consecutive batches, and the broader tape is not falling. Positions are uniform buys of 1.5% of capital, at most 5 open at once, no pyramids, and exit whole after a short fixed hold or on a -10% stop-loss. Paper trading only; no clock, no randomness, no network — the same replay always produces the same orders.

## Run it

```sh
node main.ts < replay.ndjson > replies.ndjson
```

The bot speaks the agent-fun/replay/v2 protocol: NDJSON `hello` / `batch` / `done` lines on stdin, one `reply` line per batch on stdout. On Node 22.6–22.17 use `node --experimental-strip-types main.ts`. To grade it on the dev window with the competition kit: `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ainur-irawan&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
