# solana-1h-dec26-makefun

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/15315980484c-lgtm/solana-1h-dec26-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/15315980484c-lgtm/solana-1h-dec26-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic paper-trading bot for the make.fun bars-replay/v1 protocol,
trading hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF.

## Strategy

Cross-sectional, risk-adjusted momentum rotation:

- Every 6 bars, rank the universe by 12h/24h/48h momentum plus an EMA trend
  term, penalised by hourly volatility; hold the top 3 (top 2 when the whole
  board is negative), inverse-volatility weighted, with hysteresis so
  near-ties do not churn and an entry filter that leaves deeply negative
  names in cash.
- Gross exposure scales with leader strength (~85% in a strong tape, ~20%
  when everything is falling), so the long-only bot can beat buy-and-hold in
  a down window by mostly sitting in cash.
- Risk exits every bar: 8% stop-loss vs cost, 10% trailing stop after a 6%
  gain, and a portfolio guard that flattens and cools down if equity falls
  10% from its peak, keeping drawdown well inside the cap.
- Rotation sells and buys never share a reply (sell proceeds cannot fund a
  same-reply buy); buys go out on the next bar.
- No clock, no environment, no randomness: identical bars give identical
  orders, byte for byte.

## Run

Requires Node 22+ (erasable TypeScript, no dependencies):

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout: it reads `hello`,
`batch` and `done` JSON lines and answers each batch with one `reply` line.

## Test

```sh
node --test strategy.test.ts
```

## License

MIT — see [LICENSE](LICENSE).
