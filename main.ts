// Trend core + mean-reversion scalp — btc-race-4h-20261201-1000
//
// Two layers, one idea each:
//  - CORE: a slow EMA cross (30 x 150) sets a target weight (70% long in a
//    bull cross, flat in a bear cross). The bot steps toward it by $100 per
//    bar, so regime changes become ladders of small trades. The core rides
//    trends and sits out chop.
//  - SCALP: small $100 lots bought on a dip below a fast EMA (mean
//    reversion) and sold on a take-profit or a stop, tracked as explicit
//    FIFO lots with their own entry prices. The scalp layer keeps the bot
//    trading while the core is parked at its target, which is what the
//    race window's 20-trade bar needs.
//  - A trailing equity stop flattens everything and pauses buying after a
//    sharp drawdown.
//
// Everything is a pure function of the closes seen so far: no network, no
// wall clock, no randomness, no files. Two runs on the same data produce
// the same orders.
//
// Config knobs (tuned by grade-local on the dev window):
import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const STEP = 100_000_000n; // $100 in quote units (1e6 per USDC)
const SELL_VALUE = 102_000_000n; // sell ~$102 worth so truncation never drops below the $100 minimum

const CFG = {
  emaFast: 20, // core trend: fast EMA period (bars)
  emaSlow: 100, // core trend: slow EMA period (bars)
  emaScalp: 5, // scalp dip measured against this EMA
  coreBullBps: 10000, // core target weight (bps of equity) in a bull cross
  coreBearBps: 0, // core target weight in a bear cross
  flipBps: 5, // hysteresis: flip the core regime only when the EMA gap clears this many bps (0 = flip on any cross)
  scalpDipBps: 15, // buy a scalp lot when close is this many bps below emaScalp
  scalpTpBps: 30, // sell the oldest scalp lot when close is this many bps above its entry
  scalpStopBps: 60, // sell the oldest scalp lot when close is this many bps below its entry
  scalpMaxUsd: 0n, // max scalp exposure in quote units ($300 = 3 lots); 0 disables the scalp layer
  stopPctBps: 500, // trailing equity stop: flatten when equity falls this far below its peak (0 = off)
  cooldownBars: 15, // bars with no buys after a stop triggers
  warmupBars: 100, // no trading before this bar (EMAs need history)
  maxSlippageBps: 100,
};

// ---------------------------------------------------------------- indicators

function emaUpdate(prev: number | null, price: number, period: number): number {
  if (prev === null) return price;
  const a = 2 / (period + 1);
  return prev + a * (price - prev);
}

// ---------------------------------------------------------------- state

let emaFast: number | null = null;
let emaSlow: number | null = null;
let emaScalp: number | null = null;
let peakEquity = 0n;
let cooldownUntil = -1;
let barsSeen = 0;
let bullRegime = false; // sticky core regime for the hysteresis band
// FIFO scalp lots: qty in asset units (1e-8 BTC), cost in USDC per BTC,
// id = the client_id of the buy order that opened the lot, filled = the
// fill has arrived (fills land one bar after the decision, at the next
// open, so the lot's true qty/cost come from the fill, not the decision).
let scalpLots: { qty: bigint; cost: number; id: string; filled: boolean }[] = [];
let scalpSeq = 0;

function qtyForValue(valueQuoteUnits: bigint, price: bigint): bigint {
  // qty = value * 10^(qty_scale + price_scale) / (price * 10^quote_scale)
  //     = value * 10^13 / (price * 10^6) = value * 10^7 / price
  if (price <= 0n) return 0n;
  return (valueQuoteUnits * 10_000_000n) / price;
}

function scalpQty(): bigint {
  return scalpLots.reduce((s, l) => s + l.qty, 0n);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = state.latest.get(SYM);
  if (bar === undefined) return [];

  // Fold in the fills of the previous batch's orders: a scalp lot's true
  // qty/cost come from its fill, which decides one bar after the buy.
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy' && f.client_id.startsWith('s')) {
      const lot = scalpLots.find((l) => l.id === f.client_id);
      if (lot !== undefined) {
        lot.qty = BigInt(f.qty);
        lot.cost = Number(BigInt(f.price)) / 100000;
        lot.filled = true;
      }
    }
  }

  const close = BigInt(bar.c);
  const price = Number(close) / 100000; // price_scale 5 -> USDC per BTC
  barsSeen++;

  emaFast = emaUpdate(emaFast, price, CFG.emaFast);
  emaSlow = emaUpdate(emaSlow, price, CFG.emaSlow);
  emaScalp = emaUpdate(emaScalp, price, CFG.emaScalp);

  // Track the equity peak for the trailing stop.
  if (state.equity > peakEquity) peakEquity = state.equity;

  const pos = state.positions.get(SYM);
  const totalQty = pos?.qty ?? 0n;
  const totalValue = state.value(SYM, totalQty);
  // Reconcile: core is whatever is not accounted for by scalp lots.
  let coreQty = totalQty - scalpQty();
  if (coreQty < 0n) {
    // Should not happen; drop lots until the books balance.
    while (scalpLots.length > 0 && coreQty < 0n) {
      const dropped = scalpLots.shift()!;
      coreQty += dropped.qty;
    }
    if (coreQty < 0n) coreQty = 0n;
  }

  // --- trailing stop: flatten everything, then cool down ---
  if (
    CFG.stopPctBps > 0 &&
    peakEquity > 0n &&
    state.equity < (peakEquity * BigInt(10000 - CFG.stopPctBps)) / 10000n &&
    totalQty > 0n
  ) {
    cooldownUntil = barsSeen + CFG.cooldownBars;
    scalpLots = [];
    return [{ side: 'sell', symbol: SYM, qty: totalQty.toString(), max_slippage_bps: CFG.maxSlippageBps }];
  }
  if (barsSeen <= cooldownUntil) return [];

  // --- warmup: no trading until the EMAs have history ---
  if (barsSeen < CFG.warmupBars || emaFast === null || emaSlow === null || emaScalp === null) return [];

  // --- scalp exit: oldest FILLED lot hits take-profit or stop ---
  const filledLots = scalpLots.filter((l) => l.filled);
  if (filledLots.length > 0) {
    const lot = filledLots[0];
    const up = lot.cost * (1 + CFG.scalpTpBps / 10000);
    const down = lot.cost * (1 - CFG.scalpStopBps / 10000);
    if (price >= up || price <= down) {
      scalpLots = scalpLots.filter((l) => l !== lot);
      const q = lot.qty <= totalQty ? lot.qty : totalQty;
      if (q > 0n) {
        return [{ side: 'sell', symbol: SYM, qty: q.toString(), max_slippage_bps: CFG.maxSlippageBps }];
      }
    }
  }

  // --- scalp entry: dip below the fast EMA in a bull regime, room under the scalp cap ---
  const bullNow = emaFast > emaSlow;
  if (
    bullNow &&
    price < emaScalp * (1 - CFG.scalpDipBps / 10000) &&
    state.cash >= STEP &&
    totalValue < state.equity
  ) {
    const scalpValue = state.value(SYM, scalpQty());
    if (scalpValue + STEP <= CFG.scalpMaxUsd) {
      const room = state.weightRoom(SYM);
      const amount = STEP < room ? STEP : room;
      if (amount >= STEP) {
        const id = `s${scalpSeq++}`;
        scalpLots.push({ qty: qtyForValue(amount, close), cost: price, id, filled: false });
        return [{ side: 'buy', symbol: SYM, notional_quote_units: amount.toString(), max_slippage_bps: CFG.maxSlippageBps, client_id: id }];
      }
    }
  }

  // --- core move: one $100 step toward the core target weight ---
  // Hysteresis: the regime only flips when the EMA gap clears flipBps,
  // so chop (small gap) holds the current regime instead of whipsawing.
  if (CFG.flipBps > 0) {
    if (emaFast > emaSlow * (1 + CFG.flipBps / 10000)) bullRegime = true;
    else if (emaFast < emaSlow * (1 - CFG.flipBps / 10000)) bullRegime = false;
  } else {
    bullRegime = emaFast > emaSlow;
  }
  const targetBps = bullRegime ? CFG.coreBullBps : CFG.coreBearBps;
  const targetValue = (state.equity * BigInt(targetBps)) / 10000n;
  const coreValue = state.value(SYM, coreQty);
  const diff = targetValue - coreValue;
  if (diff >= STEP && state.cash >= STEP) {
    const room = state.weightRoom(SYM);
    let amount = STEP;
    if (amount > state.cash) amount = state.cash;
    if (amount > room) amount = room;
    if (amount >= STEP) {
      return [{ side: 'buy', symbol: SYM, notional_quote_units: amount.toString(), max_slippage_bps: CFG.maxSlippageBps }];
    }
    return [];
  }
  if (diff <= -STEP && coreQty > 0n) {
    const sellValue = -diff >= SELL_VALUE ? SELL_VALUE : -diff;
    if (sellValue >= STEP) {
      if (sellValue >= coreValue) {
        // Selling the whole core; scalp lots (if any) stay accounted.
        return [{ side: 'sell', symbol: SYM, qty: coreQty.toString(), max_slippage_bps: CFG.maxSlippageBps }];
      }
      const q = qtyForValue(sellValue, close);
      if (q > 0n && q < coreQty) {
        return [{ side: 'sell', symbol: SYM, qty: q.toString(), max_slippage_bps: CFG.maxSlippageBps }];
      }
    }
    return [];
  }
  return [];
}

await runBars({ onBatch });
