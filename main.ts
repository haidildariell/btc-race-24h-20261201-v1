// BTC Race 24H bot: trend-gated core holding plus a dip sleeve and a
// drought floor, all sharing a single position slot.
//
// Design notes (all decisions are causal: only bars already seen are used,
// the batch sequence number is the only clock, and every comparison is done
// with integer cross-multiplication on raw prices so two runs agree exactly):
//
// - CORE: the main engine. When flat and the trailing 240-bar return is at
//   least +10 bps, buy with about 85% of equity and simply hold. Exit the
//   whole position only when the trailing 240-bar return falls to -25 bps
//   or worse. The wide entry/exit band is deliberate: narrow bands and short
//   lookbacks churn against a round-trip cost of roughly 26 bps.
// - SLEEVE: while the core is flat, buy a dip: the latest close at least
//   9 bps under its EMA12 with an uptick versus the previous close. A deeper
//   dip (18 bps or more under the EMA, again with an uptick) adds once.
//   Sleeve exits are fast: a small take-profit, a stop, or a short time exit.
// - DROUGHT FLOOR: if fewer than 25 fills happened in the trailing 240 bars
//   and no position is open, place a small dip-free buy so the trade rate
//   never starves. It exits at +12 bps, -16 bps, or after 6 bars.
// - One position only: sleeve and drought may open solely while the core is
//   flat, and while any position is open no new opening order is sent except
//   the single sleeve deep add-on.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLIPPAGE_BPS = 250;

// Core gate (trailing 240 bars, wide hysteresis).
const CORE_LOOKBACK = 240;
const CORE_ENTER_BPS = 10n;
const CORE_EXIT_BPS = -25n;
const CORE_EQUITY_BPS = 8500n; // ~85% of equity per core entry

// Sleeve (dip buyer, active only while flat).
const EMA_SPAN = 12;
const SLEEVE_DIP_BPS = 9n;
const SLEEVE_DEEP_BPS = 18n;
const SLEEVE_EQUITY_BPS = 3000n; // medium sleeve size
const SLEEVE_ADD_BPS = 1500n; // deep add-on size
const SLEEVE_TAKE_PROFIT_BPS = 34n;
const SLEEVE_STOP_BPS = -42n;
const SLEEVE_MAX_BARS = 36;
// Regime guard: no dip-buying into a strong trailing downtrend, where the
// sleeve only catches falling knives and bleeds fees.
const SLEEVE_REGIME_FLOOR_BPS = -50n;

// Drought floor (tiny dip-free tier, armed only when fills are scarce).
const DROUGHT_WINDOW = 240;
const DROUGHT_MIN_FILLS = 25;
const DROUGHT_EQUITY_BPS = 250n; // small tier: fill-rate insurance, sized to bleed as little as possible per round trip
const DROUGHT_TAKE_PROFIT_BPS = 12n;
const DROUGHT_STOP_BPS = -16n;
const DROUGHT_MAX_BARS = 6;

// Position bookkeeping. Quantities stay as raw integer units end to end.
type LegKind = 'core' | 'sleeve' | 'drought';
interface OpenLeg {
  kind: LegKind;
  entryPrice: bigint; // raw close of the bar that decided the first buy
  entrySeq: number;
  added: boolean; // sleeve deep add-on already used
}

const closes: bigint[] = []; // raw close per batch seq that carried a bar
const fillSeqs: number[] = []; // batch seq of every filled fill reported
let leg: OpenLeg | null = null;
let pending: { kind: LegKind; price: bigint; seq: number } | null = null;

// Signed return in bps of `now` versus `then`, compared without division:
// returns true when (now - then) / then * 10000 >= thresholdBps.
function returnAtLeast(now: bigint, then: bigint, thresholdBps: bigint): boolean {
  if (then <= 0n) return false;
  return (now - then) * 10000n >= thresholdBps * then;
}
function returnAtMost(now: bigint, then: bigint, thresholdBps: bigint): boolean {
  if (then <= 0n) return false;
  return (now - then) * 10000n <= thresholdBps * then;
}

// EMA12 kept as an exact fraction emaNum / emaDen with alpha = 2 / (12 + 1):
// ema' = ema + (2/13)(close - ema) = (11 * emaNum + 2 * close * emaDen) / (13 * emaDen).
// Seeded with the first close.
let emaNum = 0n;
let emaDen = 1n;
let emaSeeded = false;
function emaUpdate(close: bigint): void {
  if (!emaSeeded) {
    emaNum = close;
    emaDen = 1n;
    emaSeeded = true;
    return;
  }
  emaNum = 11n * emaNum + 2n * close * emaDen;
  emaDen = 13n * emaDen;
  // Normalise occasionally to keep the integers small.
  if (emaDen > 10n ** 30n) {
    const cut = 13n ** 10n;
    emaNum = emaNum / cut;
    emaDen = emaDen / cut;
  }
}
// Dip of close under the EMA in bps, as an exact comparison helper:
// true when (ema - close) / ema * 10000 >= dipBps.
function dipAtLeast(close: bigint, dipBps: bigint): boolean {
  if (emaDen === 0n) return false;
  const emaScaled = emaNum; // ema = emaNum / emaDen
  const lhs = (emaScaled - close * emaDen) * 10000n;
  const rhs = dipBps * emaScaled;
  return lhs >= rhs;
}

function fillsInWindow(seq: number, window: number): number {
  let n = 0;
  for (const s of fillSeqs) if (s > seq - window && s <= seq) n++;
  return n;
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];

    // Learn from the fills this batch reports before deciding anything.
    for (const f of batch.fills) {
      if (f.status === 'filled') fillSeqs.push(batch.seq);
    }

    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return orders;
    const close = BigInt(bar.c);
    const prevClose = closes.length > 0 ? closes[closes.length - 1]! : null;
    closes.push(close);
    emaUpdate(close);

    if (state.warmingUp) return orders;

    const pos = state.positions.get(SYMBOL);
    const heldQty = pos === undefined ? 0n : pos.qty;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Reconcile the leg tracker with the account the harness reports.
    if (heldQty === 0n) {
      leg = null;
    } else if (leg === null && pending !== null) {
      leg = { kind: pending.kind, entryPrice: pending.price, entrySeq: pending.seq, added: false };
      pending = null;
    } else if (leg === null) {
      // A position we did not tag (should not happen): treat as core so the
      // wide exit gate governs it.
      leg = { kind: 'core', entryPrice: close, entrySeq: state.seq, added: true };
    }
    if (heldQty > 0n && pending !== null && leg !== null) pending = null;

    const seq = state.seq;
    const haveLookback = closes.length > CORE_LOOKBACK;
    const pastClose = haveLookback ? closes[closes.length - 1 - CORE_LOOKBACK]! : null;

    // ---- exits and the sleeve add-on, while a position is open ----
    if (heldQty > 0n && leg !== null) {
      let exit = false;
      if (leg.kind === 'core') {
        if (pastClose !== null && returnAtMost(close, pastClose, CORE_EXIT_BPS)) exit = true;
      } else if (leg.kind === 'sleeve') {
        if (returnAtLeast(close, leg.entryPrice, SLEEVE_TAKE_PROFIT_BPS)) exit = true;
        else if (returnAtMost(close, leg.entryPrice, SLEEVE_STOP_BPS)) exit = true;
        else if (seq - leg.entrySeq >= SLEEVE_MAX_BARS) exit = true;
      } else {
        if (returnAtLeast(close, leg.entryPrice, DROUGHT_TAKE_PROFIT_BPS)) exit = true;
        else if (returnAtMost(close, leg.entryPrice, DROUGHT_STOP_BPS)) exit = true;
        else if (seq - leg.entrySeq >= DROUGHT_MAX_BARS) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: SLIPPAGE_BPS });
        leg = null;
        return orders;
      }
      // Sleeve deep add-on: the only opening order allowed while holding.
      if (leg.kind === 'sleeve' && !leg.added && prevClose !== null && close > prevClose && dipAtLeast(close, SLEEVE_DEEP_BPS)) {
        const addNotional = (state.equity * SLEEVE_ADD_BPS) / 10000n;
        const spend = addNotional < state.cash ? addNotional : state.cash;
        if (spend >= minNotional) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
          leg.added = true;
        }
      }
      return orders;
    }

    // ---- entries, only while completely flat (anti-contention) ----
    if (pending !== null) return orders; // an entry order is already in flight

    // 1) Core trend entry.
    if (pastClose !== null && returnAtLeast(close, pastClose, CORE_ENTER_BPS)) {
      const target = (state.equity * CORE_EQUITY_BPS) / 10000n;
      const spend = target < state.cash ? target : state.cash;
      if (spend >= minNotional) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
        pending = { kind: 'core', price: close, seq };
      }
      return orders;
    }

    // 2) Sleeve dip entry: dip under EMA12 plus an uptick confirmation, and
    // the trailing 240-bar regime must not be a strong downtrend.
    const regimeOk = pastClose === null || !returnAtMost(close, pastClose, SLEEVE_REGIME_FLOOR_BPS);
    if (regimeOk && prevClose !== null && close > prevClose && closes.length >= EMA_SPAN && dipAtLeast(close, SLEEVE_DIP_BPS)) {
      const target = (state.equity * SLEEVE_EQUITY_BPS) / 10000n;
      const spend = target < state.cash ? target : state.cash;
      if (spend >= minNotional) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
        pending = { kind: 'sleeve', price: close, seq };
      }
      return orders;
    }

    // 3) Drought floor: tiny dip-free buy when the fill rate starves.
    if (fillsInWindow(seq, DROUGHT_WINDOW) < DROUGHT_MIN_FILLS) {
      let target = (state.equity * DROUGHT_EQUITY_BPS) / 10000n;
      const floorTier = (minNotional * 105n) / 100n + 1n; // >= 105% of min notional
      if (target < floorTier) target = floorTier;
      const spend = target < state.cash ? target : state.cash;
      if (spend >= minNotional) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
        pending = { kind: 'drought', price: close, seq };
      }
      return orders;
    }

    return orders;
  },
});
