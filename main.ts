// Crimson Surge — a two-mode cbBTC scalp bot for bars-replay/v1.
//
// What the dev window's own tape says (1,440 one-minute bars,
// 2026-11-30 10:01 UTC to 2026-12-01 10:00 UTC, $59,207 -> $60,926,
// +2.90% net): the window falls ~2% for its first 10 hours, then
// rallies ~4.7% over the next 7 hours. One-minute moves are quiet
// (stdev ~7.5 bps, largest ~52 bps) and the pool is ~$0.7-1.0M deep,
// so a full-size ($1,000) round trip costs ~40 bps (4 fee + 2 slip +
// ~14 impact per side) while a $250 round trip costs only ~20 bps.
// Pullback buying and EMA-crossing both lose on this tape (the v3
// "Amber Pullback" bot scores -$25.78 here; ema-cross -$74.32),
// while plain buy-and-hold makes +$25.32. The edge that survives is
// short-horizon momentum with a trailing exit, plus one conviction
// ride when the hourly trend turns hard:
//
//   * Mode SCALP (25% of cash): when the close is >=18 bps above
//     the close 5 bars ago, buy a quarter of the cash. The 5-bar
//     jump has a little persistence on this tape; the small size
//     keeps the round-trip cost near ~20 bps. Sell half at +50 bps
//     of gain against cost, and sell the rest when the gain gives
//     back 40 bps from its peak, on a -25 bps stop, or after 60
//     bars. Gains are measured against the harness's cost basis
//     (fees included), so a +50 bps trigger is roughly a +60 bps
//     move in price on a small fill.
//   * Mode SWING (all cash): when the close is >=100 bps above the
//     close 60 bars ago and above its 60-bar average, buy
//     everything. This is the conviction trade: it buys the start
//     of a real hourly run (the dev window's +4.7% rally) and rides
//     it — exit all at +150 bps of gain, on a 100 bps giveback
//     from the peak gain, on a -120 bps stop, or after 480 bars.
//   * Entries only when flat; exits latch (a rejected sell is
//     re-sent every batch until it fills), so a fill refused on
//     slippage never strands the bot in a position it meant to
//     close.
//   * Deterministic: float64 math only for prices, integer math
//     for gains, no clock, no environment, no randomness. Every
//     order caps slippage at 150 bps from the latest close (the
//     largest 1-minute move in the dev window is ~52 bps, plus
//     impact at most ~15 bps, so the cap never binds in practice).

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Scalp: 5-bar momentum trigger, quarter-size entries.
const MOM_LOOKBACK = 5;
const MOM_BPS = 18;
const SIZE_SCALP_NUM = 25n;
const SIZE_SCALP_DEN = 100n;
const TP1_BPS = 50;
const TRAIL_SCALP_BPS = 40;
const STOP_SCALP_BPS = 25;
const MAX_HOLD_SCALP = 60;
// Swing: 60-bar momentum trigger above the 60-bar average, full size.
// A swing also needs the 5-bar return to be no worse than -25 bps:
// the 60-bar run is only a conviction ride while the tape is not
// already reversing — buying full size into a sharp 5-bar dip means
// buying the top of a run that is turning over, and on this tape a
// -25 bps 5-bar move is a ~3-sigma dip (1-minute stdev ~7.5 bps),
// a real reversal signal rather than noise. (A flat 0 bps floor was
// tried first and cost $1.77 on the dev window by delaying one swing
// entry; -25 bps keeps the guard while leaving the dev tape untouched.)
const SWING_LOOKBACK = 60;
const SWING_RET_BPS = 100;
const SWING_MIN_RET5_BPS = -25;
const SWING_AVG_N = 60;
const TP_SWING_BPS = 150;
const TRAIL_SWING_BPS = 100;
const STOP_SWING_BPS = 120;
const MAX_HOLD_SWING = 480;
const MAX_SLIPPAGE_BPS = 150;
const MIN_HISTORY = 121;

const closes: number[] = [];
let mode: 'scalp' | 'swing' | null = null;
let halfSold = false;
let barsHeld = 0;
let peakGainBps = 0;
let sellLatch: 'half' | 'all' | null = null;
let lastQty = 0n;

function meanLast(n: number): number {
  const w = closes.slice(-n);
  let s = 0;
  for (const x of w) s += x;
  return s / w.length;
}

await runBars({
  onBatch(state: BarsState) {
    if (state.warmingUp) return [];
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const symbolInfo = state.symbols.get(SYMBOL);
    const priceScale = symbolInfo === undefined ? 5 : symbolInfo.price_scale;
    closes.push(Number(bar.c) / 10 ** priceScale);

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    // A sell latch clears once the position shrinks (the sell filled).
    if (sellLatch !== null && qty < lastQty) sellLatch = null;
    if (qty === 0n) {
      mode = null;
      halfSold = false;
      barsHeld = 0;
      peakGainBps = 0;
      sellLatch = null;
    }
    lastQty = qty;

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const close = closes[closes.length - 1]!;
    const orders: (BuyInput | SellInput)[] = [];

    if (qty === 0n) {
      if (closes.length < MIN_HISTORY) return [];
      const sma60 = meanLast(SWING_AVG_N);
      const ret60Bps = ((close - closes[closes.length - 1 - SWING_LOOKBACK]!) / closes[closes.length - 1 - SWING_LOOKBACK]!) * 10000;
      const ret5Bps = ((close - closes[closes.length - 1 - MOM_LOOKBACK]!) / closes[closes.length - 1 - MOM_LOOKBACK]!) * 10000;
      if (ret60Bps >= SWING_RET_BPS && close > sma60 && ret5Bps >= SWING_MIN_RET5_BPS) {
        const spend = state.cash;
        if (spend >= minNotional) {
          mode = 'swing';
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else if (ret5Bps >= MOM_BPS) {
        const spend = (state.cash * SIZE_SCALP_NUM) / SIZE_SCALP_DEN;
        if (spend >= minNotional) {
          mode = 'scalp';
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }

    // Holding a position: work out the exit.
    barsHeld += 1;
    const value = state.value(SYMBOL, qty);
    const cost = held!.cost;
    // Gain against cost in basis points, integer math on quote units.
    const gainBps = cost > 0n ? Number(((value - cost) * 10000n) / cost) : 0;
    if (gainBps > peakGainBps) peakGainBps = gainBps;
    const givebackBps = peakGainBps - gainBps;

    if (mode === 'swing') {
      if (sellLatch === null && (gainBps >= TP_SWING_BPS || givebackBps >= TRAIL_SWING_BPS || gainBps <= -STOP_SWING_BPS || barsHeld >= MAX_HOLD_SWING)) {
        sellLatch = 'all';
      }
    } else {
      // mode 'scalp' (or an untracked hold: treat it as a scalp hold).
      if (sellLatch === null) {
        if (!halfSold) {
          if (gainBps >= TP1_BPS) sellLatch = 'half';
          else if (givebackBps >= TRAIL_SCALP_BPS || gainBps <= -STOP_SCALP_BPS || barsHeld >= MAX_HOLD_SCALP) sellLatch = 'all';
        } else if (givebackBps >= TRAIL_SCALP_BPS || gainBps <= -STOP_SCALP_BPS || barsHeld >= MAX_HOLD_SCALP) {
          sellLatch = 'all';
        }
      }
    }

    if (sellLatch === 'half') {
      const halfQty = qty / 2n;
      if (halfQty > 0n && state.value(SYMBOL, halfQty) >= minNotional) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: halfQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        halfSold = true;
      } else {
        sellLatch = 'all';
      }
    }
    if (sellLatch === 'all') {
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    return orders;
  },
});
