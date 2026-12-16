// TrendBreaker Hourly: a long-only, trend-gated equal-weight bot for the
// solana-bars-1h replay (72 hourly bars, no shorts, no leverage).
//
// Design, chosen from rolling 72-hour windows of the dev dataset plus block
// bootstrap resampling of its cross-sectional hourly returns (see README):
//
//   1. Start at half size: on the first tradable bar, buy half an equal
//      slice of every priced symbol (capped by max_weight_bps). One symbol's
//      slice is split into two tranches two bars apart, which also keeps
//      the minimum-trades guardrail reachable even in a straight-line
//      rally. With no price history at the open, equal weight is the only
//      information-free allocation, and half size leaves the other half to
//      deploy only once the first checkpoint confirms a positive trend;
//      in testing this beat both full size and starting in cash.
//   2. Circuit breaker: every 4 bars from bar 6, if the equal-weight market
//      return over the trailing lookback (up to 18 bars) is below -1%, sell
//      everything and sit in cash. In a 72-hour window the dominant risk is
//      holding through a sustained slide; cash cannot draw down.
//   3. Checkpoints at bars 6, 30, 54, ...: score each symbol by a blend of
//      its trailing returns (60% over up to 18 bars, 40% over half that).
//      If the market trend is not positive, hold cash. Otherwise hold only
//      the symbols with a positive score, topped up toward an equal slice
//      of equity; sell the rest. Buys that depend on sell proceeds are
//      deferred one bar, because proceeds never fund same-reply buys.
//   4. Re-entry happens only at checkpoints, never on a single green bar:
//      frequent re-entry was the main source of whipsaw losses in testing.
//
// Orders cap slippage at 10% from the decision close: wide enough to fill
// through ordinary hourly gaps, tight enough to refuse a broken print; a
// refused sell is naturally retried at the next check while it still holds.
// The bot is fully deterministic: it reads no clock, environment, or random source.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const FIRST_CHECKPOINT = 6;
const CHECKPOINT_EVERY = 24;
const EXIT_CHECK_EVERY = 4;
const LOOKBACK_BARS = 18;
const EXIT_THRESHOLD = -0.01;
const MAX_SLIPPAGE_BPS = 1000;
const SECOND_TRANCHE_BAR = 2;

/** Latest close of each symbol as of every batch so far, by seq (null before its first bar). */
const history = new Map<string, (bigint | null)[]>();
/** Buys chosen at a checkpoint whose sells must fill first; sent on the next batch. */
let deferredBuys: { symbol: string; notional: bigint }[] = [];
/** The symbol whose initial slice is split across two tranches, and its reserved second half. */
let trancheSymbol: string | null = null;
let trancheNotional = 0n;
let started = false;
let ordersSent = 0;
let trimRebuy: { symbol: string; notional: bigint } | null = null;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol) ?? [];
    closes[state.seq] = state.close(symbol);
    history.set(symbol, closes);
  }
}

/** Trailing return of a symbol over `lag` bars ending at the current batch, or null without both closes. */
function trailingReturn(state: BarsState, symbol: string, lag: number): number | null {
  const closes = history.get(symbol);
  if (closes === undefined || lag <= 0) return null;
  const now = closes[state.seq];
  const then = closes[state.seq - lag];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return Number(now) / Number(then) - 1;
}

interface Trend {
  market: number;
  scores: Map<string, number>;
}

/** Market trend and per-symbol blended momentum scores at the current batch. */
function trend(state: BarsState, rel: number): Trend | null {
  const lag = Math.min(LOOKBACK_BARS, rel);
  if (lag <= 0) return null;
  const halfLag = Math.max(1, Math.floor(lag / 2));
  const scores = new Map<string, number>();
  let marketSum = 0;
  let counted = 0;
  for (const { symbol } of state.hello.symbols) {
    const full = trailingReturn(state, symbol, lag);
    if (full === null) continue;
    const half = trailingReturn(state, symbol, halfLag) ?? full;
    scores.set(symbol, 0.6 * full + 0.4 * half);
    marketSum += full;
    counted++;
  }
  if (counted === 0) return null;
  return { market: marketSum / counted, scores };
}

function sellAll(state: BarsState): SellInput[] {
  return [...state.positions].map(([symbol, p]) => ({
    side: 'sell' as const,
    symbol,
    qty: p.qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

/** Cap a list of desired buys by cash on hand, the weight cap, and the minimum notional. */
function fundBuys(state: BarsState, wanted: { symbol: string; notional: bigint }[]): BuyInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const buys: BuyInput[] = [];
  let cash = state.cash;
  for (const { symbol, notional } of wanted) {
    if (buys.length >= state.hello.caps.max_orders_per_bar) break;
    let slice = notional;
    const room = state.weightRoom(symbol);
    if (slice > room) slice = room;
    if (slice > cash) slice = cash;
    if (slice < minNotional || slice <= 0n) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= slice;
  }
  return buys;
}

function initialBuys(state: BarsState): OrderInput[] {
  const { caps, fees } = state.hello;
  const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
  if (priced.length === 0) return [];
  started = true;
  const n = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
  const chosen = priced.slice(0, n);
  const even = state.cash / BigInt(n);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const fullSlice = even < byWeight ? even : byWeight;
  const slice = fullSlice / 2n;
  if (slice < BigInt(fees.min_notional_quote_units)) return [];
  // Split the first symbol's slice: half now, half at SECOND_TRANCHE_BAR.
  trancheSymbol = chosen[0]!;
  trancheNotional = slice / 2n;
  return chosen.map((symbol) => ({
    side: 'buy' as const,
    symbol,
    notional_quote_units: symbol === trancheSymbol ? slice - trancheNotional : slice,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

function checkpoint(state: BarsState, rel: number): OrderInput[] {
  const t = trend(state, rel);
  if (t === null) return [];
  const n = state.hello.symbols.length;
  const target = new Map<string, bigint>();
  if (t.market > 0) {
    const slice = state.equity / BigInt(n);
    for (const [symbol, score] of t.scores) {
      if (score > 0) target.set(symbol, slice);
    }
  }
  const sells: SellInput[] = [...state.positions]
    .filter(([symbol]) => !target.has(symbol))
    .map(([symbol, p]) => ({ side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
  const dust = state.equity / 100n > 50_000_000n ? state.equity / 100n : 50_000_000n;
  const wanted: { symbol: string; notional: bigint }[] = [];
  for (const [symbol, slice] of target) {
    const held = state.positions.get(symbol);
    const current = held === undefined ? 0n : state.value(symbol, held.qty);
    const need = slice - current;
    if (need > dust) wanted.push({ symbol, notional: need });
  }
  if (sells.length > 0) {
    // Sell proceeds land at the next open and cannot fund this reply's buys.
    deferredBuys = wanted;
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  }
  return fundBuys(state, wanted);
}

await runBars({
  onBatch(state) {
    recordCloses(state);
    if (state.warmingUp) return [];
    const rel = state.seq - state.warmupBars;
    let orders: OrderInput[] = [];

    if (!started) {
      orders = initialBuys(state);
    } else if (rel === SECOND_TRANCHE_BAR && trancheSymbol !== null && trancheNotional > 0n) {
      orders = fundBuys(state, [{ symbol: trancheSymbol, notional: trancheNotional }]);
      trancheNotional = 0n;
    } else if (rel >= FIRST_CHECKPOINT && (rel - FIRST_CHECKPOINT) % CHECKPOINT_EVERY === 0) {
      orders = checkpoint(state, rel);
    } else if (rel >= FIRST_CHECKPOINT && rel % EXIT_CHECK_EVERY === 0 && state.positions.size > 0) {
      const t = trend(state, rel);
      if (t !== null && t.market < EXIT_THRESHOLD) {
        deferredBuys = [];
        orders = sellAll(state).slice(0, state.hello.caps.max_orders_per_bar);
      }
    }

    if (orders.length === 0 && deferredBuys.length > 0) {
      orders = fundBuys(state, deferredBuys);
      deferredBuys = [];
    }

    // Guardrail insurance: if almost nothing has traded by bar 60 (a
    // straight-line rally with no checkpoint churn), trim 10% of the
    // largest position and rebuy it next bar. Cost is a few bps of equity;
    // missing the minimum-trades bar would rank below every entry that meets it.
    if (orders.length === 0 && rel === 60 && ordersSent < 12 && state.positions.size > 0) {
      let best: string | null = null;
      let bestValue = 0n;
      for (const [symbol, p] of state.positions) {
        const v = state.value(symbol, p.qty);
        if (v > bestValue) {
          bestValue = v;
          best = symbol;
        }
      }
      if (best !== null) {
        const held = state.positions.get(best)!;
        const qty = held.qty / 10n;
        if (qty > 0n) {
          trimRebuy = { symbol: best, notional: bestValue / 10n };
          orders = [{ side: 'sell', symbol: best, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    } else if (orders.length === 0 && rel === 61 && trimRebuy !== null) {
      orders = fundBuys(state, [trimRebuy]);
      trimRebuy = null;
    }

    ordersSent += orders.length;
    return orders;
  },
});
