// BTC race bot: Donchian breakout (120-bar high) + 1% trailing stop, long only.
//
// The harness speaks agent-fun/bars-replay/v1: it sends hello once (the universe,
// capital, caps, fees, phase seed), then one batch per minute — each batch carries
// the bar that just closed plus the fills of the orders we sent on the previous
// batch and our account — and we answer every batch with exactly one reply echoing
// its seq, carrying our orders for the next bar. An order decided on the batch of
// the bar closing at minute t fills at the open of the next bar.
//
// Strategy (validated on the frozen dev window with a faithful local replica of the
// harness fill model, which reproduced the kit baselines to the cent):
//   - Enter: the close breaks above the highest high of the previous 120 bars.
//     Full cash, one position, long only.
//   - Exit: the whole position when its value at the close falls 1% below the
//     highest value it reached since entry (trailing stop). Re-entry is allowed
//     on a fresh breakout.
//   - Otherwise hold cash. No trading in the first 120 bars (no history yet).
// No wall clock, no network, no randomness: every decision is a pure function of
// the bars seen so far, so two executions on the same data give the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Lookback for the breakout: the highest high of the previous N bars. */
const LOOKBACK_BARS = 120;
/** Trailing stop: exit when the position value falls this far below its peak. */
const TRAIL_BPS = 100;
/** Max slippage per order, in bps from the latest close (as in the baselines). */
const MAX_SLIPPAGE_BPS = 100;

const SYMBOL = 'CBBTC';

/** Highs of the bars seen so far, oldest first; only the last LOOKBACK_BARS matter. */
const highs: bigint[] = [];

/** Highest value the open position reached at a close since entry; null when flat. */
let peakValue: bigint | null = null;

/** Highest high of the previous LOOKBACK_BARS bars (excluding the current bar). */
function prevHigh(): bigint | null {
  if (highs.length < LOOKBACK_BARS) return null;
  let m = highs[0]!;
  for (const h of highs) if (h > m) m = h;
  return m;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // The breakout compares this bar's close with the highest high of the
    // previous 120 bars only: the current bar's own high is always >= its close,
    // so it must not be in the window yet. Compute the window first, then record
    // this batch's bar. Orders decided here fill at the next bar's open; while
    // warming up the replay rejects them.
    const hi = prevHigh();
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      highs.push(BigInt(bar.h));
      if (highs.length > LOOKBACK_BARS) highs.shift();
    }
    if (state.warmingUp) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];

    const held = state.positions.get(SYMBOL);
    if (held === undefined) {
      // Entry: the close breaks above the highest high of the previous 120 bars.
      if (hi !== null && close > hi && state.cash > 0n) {
        peakValue = null;
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
      return [];
    }

    // Holding: trailing stop. Track the highest value the position reached at a
    // close since entry; sell everything when its value at this close falls 1%
    // (100 bps) below that peak. Integer math only, so the run is deterministic.
    const value = state.value(SYMBOL, held.qty);
    if (peakValue === null || value > peakValue) peakValue = value;
    if (peakValue !== null && value * 10_000n <= peakValue * (10_000n - BigInt(TRAIL_BPS))) {
      peakValue = null;
      const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [sell];
    }
    return [];
  },
});
