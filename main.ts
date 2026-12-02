// Conservative trend-following bot for a one-asset universe (CBBTC), long only.
//
// Why it trades rarely: a round trip at full size costs roughly 26-40 bps (4 bps fees + 2 bps
// slippage + constant-product price impact on each fill), so any strategy that churns is bled dry by
// costs. This bot only opens on a clear, confirmed uptrend (slow EMA with a hysteresis band) and only
// closes on an outright trend flip or a real drawdown (trailing or hard stop). Between those events it
// does nothing, so the moves it catches have to clear the round-trip cost with room to spare.
//
// Deterministic: no clock, no randomness, no environment, no file reads. Same bars -> same orders.

import { runBars } from './vendor/makefun-bars.ts';

// EMA spans, in bars of the traded symbol. Fast/slow are seeded with the first close and then updated
// once per bar: ema += (2 / (span + 1)) * (close - ema).
const FAST_SPAN = 60;
const SLOW_SPAN = 180;

// Entry needs the fast EMA already meaningful (>= 60 bars) plus the hysteresis band: the fast EMA must
// lead the slow one by 0.10%, so a merely flat market does not count as a trend.
const MIN_BARS = 60;
const ENTRY_BAND = 1.0010;

// Exit thresholds. A 0.8% trailing stop from the highest close since entry, a 0.6% hard stop from the
// close the buy was decided on, and a 0.10% trend-flip margin on the slow EMA (hysteresis: the entry
// and exit bands do not touch, so a noisy cross cannot round-trip in one or two bars).
const TRAIL_STOP = 0.992;
const HARD_STOP = 0.994;
const FLIP_BAND = 0.9990;

// Slippage caps: a buy may pay up to 0.60% past the close it was decided on, a sell up to 0.80%.
const SLIPPAGE_BUY = 60;
const SLIPPAGE_SELL = 80;

// Per-symbol state: the two EMAs over that symbol's closes, and how many bars it has seen.
interface EmaState {
  fast: number;
  slow: number;
  barsSeen: number;
}

// Module-level strategy state, so each reply is a pure function of the bars seen so far.
const ema = new Map<string, EmaState>();

// Trade bookkeeping for the single traded symbol.
let entryClose: number | null = null;
let peakClose: number | null = null;
let cooldownUntilSeq = 0;

function updateEma(symbol: string, close: number): EmaState {
  let e = ema.get(symbol);
  if (e === undefined) {
    // Seed both EMAs with the first close: they are defined from the first bar on.
    e = { fast: close, slow: close, barsSeen: 0 };
    ema.set(symbol, e);
    return e;
  }
  e.fast += (2 / (FAST_SPAN + 1)) * (close - e.fast);
  e.slow += (2 / (SLOW_SPAN + 1)) * (close - e.slow);
  return e;
}

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0]?.symbol;
    if (symbol === undefined) return [];

    // Ignore batches that carry no bar for the traded symbol: nothing new to decide on.
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];

    const close = Number(bar.c);
    const e = updateEma(symbol, close);
    e.barsSeen += 1;

    const held = state.positions.get(symbol);

    if (held !== undefined && held.qty > 0n) {
      // EXIT: hold the whole position until a clear reason to leave. Track the highest close since
      // entry for the trailing stop, then check trailing stop, hard stop, then trend flip.
      peakClose = peakClose === null ? close : Math.max(peakClose, close);
      const trailingHit = close < peakClose * TRAIL_STOP;
      const hardHit = entryClose !== null && close < entryClose * HARD_STOP;
      const flipHit = e.fast < e.slow * FLIP_BAND;
      if (trailingHit || hardHit || flipHit) {
        cooldownUntilSeq = batch.seq + 120;
        entryClose = null;
        peakClose = null;
        return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_SELL }];
      }
      return [];
    }

    // ENTRY: flat, cash available, a confirmed uptrend, off cooldown, and before the end-of-window
    // cutoff so the position has time to work.
    const trendUp = e.barsSeen >= MIN_BARS && e.fast > e.slow * ENTRY_BAND;
    if (trendUp && state.cash > 0n && batch.seq >= cooldownUntilSeq && batch.seq < 1400) {
      const ninety = (state.cash * 9n) / 10n;
      const room = state.weightRoom(symbol);
      const notional = ninety < room ? ninety : room;
      if (notional > 0n && notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
        entryClose = close;
        peakClose = close;
        return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BUY }];
      }
    }

    return [];
  },
});
