# TrendBreaker Hourly

[![make.fun competition](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/nonicon/TrendBreakerHourly/rank.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/nonicon/TrendBreakerHourly/reward.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)

A long-only, trend-gated equal-weight trading bot for the make.fun
solana-bars-1h replay: 72 hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, scored on net PnL against a buy-and-hold baseline.
Nothing is traded for real; this is a paper-trading sprint entry.

## Strategy

1. **Half-size equal-weight start.** With no price history at the open,
   the bot buys half an equal slice of every priced symbol (respecting the
   25% weight cap), leaving the other half to deploy only once the first
   checkpoint confirms a positive trend. One slice is split into two
   tranches two bars apart, which also keeps the minimum-trades guardrail
   reachable in a straight-line rally.
2. **Circuit breaker.** Every 4 bars from bar 6, if the equal-weight market
   return over the trailing lookback (up to 18 bars) falls below -1%, the
   bot sells everything and holds cash. Over 72 hours the dominant risk is
   riding a sustained slide; cash cannot draw down.
3. **Daily checkpoints.** At bars 6, 30, 54, ... each symbol is scored by a
   blend of trailing returns (60% over up to 18 bars, 40% over half that
   span). If the market trend is not positive the bot holds cash; otherwise
   it holds only positive-score symbols, topped up toward an equal slice of
   equity, and sells the rest. Buys funded by sell proceeds are deferred
   one bar, since proceeds never fund same-reply buys.
4. **Slow re-entry.** The bot re-enters only at checkpoints, never on a
   single green bar; frequent re-entry was the main source of whipsaw
   losses in testing.

Orders cap slippage at 10% from the decision close, wide enough to fill
through ordinary hourly gaps and tight enough to refuse a broken print.
The bot is fully deterministic and uses only the vendored bars SDK
(Node 22, no dependencies, no network).

## How the parameters were chosen

Candidates were evaluated on every rolling 72-hour window of the published
dev dataset (65 windows) and on block-bootstrap resamples of its
cross-sectional hourly returns (blocks of 4, 8 and 16 hours, with zero,
positive and negative drift), always measured against buy-and-hold on the
same path and after the harness fee and slippage model. Frequent
rebalancing (every 6 hours) and concentrated top-3 momentum both lost to
the slower design through whipsaw and fees; a pure cash stance won in
falling markets but forfeited every rally. The shipped configuration
(checkpoints at 6/30/54, 18-bar lookback, 4-bar circuit-breaker checks at
-1%) was among the most robust across regimes rather than the single best
on any one of them, beating buy-and-hold in roughly three of five
zero-drift bootstrap paths with materially lower drawdown.

## Layout

- `main.ts` — the strategy (the grader runs `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, vendored unchanged.
- `.makefun/owner.json` — the entrant wallet.
- `LICENSE` — MIT.
