// BTC scalp race bot — btc-race-4h-20261201-1000
//
// Self-contained: speaks agent-fun/bars-replay/v1 over NDJSON on stdin /
// stdout with node:readline only (standard library, no vendored code).
// The wire loop below is written from the kit's protocol.schema.json:
// hello once, one batch per minute, done at the end; exactly one reply
// per batch, echoing its seq.
//
// Strategy: "minimal-round-trip long-biased" (designed from scratch for
// THIS dev window; see BUILD_NOTES.md for the numbers).
//   1. TWAP entry: buy 1 x $100 slice per bar from scored bar 5 until 10
//      slices ($1,000) are held. Fully invested early to capture drift.
//   2. Swing round trips (at most 7): sell ~$101 of BTC when the close is
//      +40 bps above the last buy's close, rebuy with ALL the cash when
//      the close is -15 bps below the sell or 30 bars have passed (or
//      from scored bar 206). Only $101 is out of the market at a time;
//      the other ~$900 stays invested throughout.
//   3. Forced completion: from scored bar 200, if fewer than 7 round
//      trips are done, sell anyway so the 20-trade guardrail is met with
//      margin (24 trades: 10 TWAP + 7 x 2). No new round trip after
//      scored bar 225, no decisions at/after scored bar 238.
//   4. No stop-loss, no regime exit: measured on 12 x 240-bar windows +
//      synthetic GBM/crash-recovery, exits whipsaw and lose money.
//   5. No grid scalping: on this window every ladder variant gives up
//      ~$3/block vs buy-and-hold and forfeits drift in recoveries.
//
// Fill-model notes (from the kit RULES, applied here):
//   - A sell must be worth >= $100 at the LATEST CLOSE, so the sell is
//     sized $101 at the latest close (a $100 sell nets ~$99.9 after the
//     4 bps fee + 2 bps slippage + impact, which would strand the
//     rebuy forever: cash $99.9 < the $100 minimum buy).
//   - The rebuy spends ALL the cash (the ~$100.9 proceeds), so no cash
//     is left idle and the position is fully rebuilt.
//   - max_slippage_bps is 300 on every order, matching the harness cap.
//
// Determinism: pure integer (bigint) arithmetic on closes and the batch
// sequence only. No wall clock, no environment, no randomness, no
// network, no files. Two runs on the same data produce identical orders.
// If the harness rejects an order (max slippage / cash / notional), the
// state change that decision made is reverted from the next batch's
// fills, so the machine never runs on an assumed fill.

import { createInterface } from 'node:readline';

const SYM = 'CBBTC';
const HUNDRED = 100_000_000n; // $100 in micro-USDC
const SELL_VALUE = 101_000_000n; // $101 at the latest close
const MAX_SLIP_BPS = 300;
const TWAP_N = 10;
const TWAP_START = 5; // scored bar index
const SELL_BPS = 40n; // sell when close >= ref * (1 + 40 bps)
const REBUY_BPS = 15n; // rebuy when close <= sell price * (1 - 15 bps)
const REBUY_MAX_BARS = 30; // or this many bars after the sell
const TRIPS_TARGET = 7;
const FORCE_FROM = 200; // scored bar: force remaining round trips
const LAST_TRIP_BAR = 225; // scored bar: no new round trip after this
const NO_TRADE_FROM = 238; // safety: no decisions at/after this
const FORCE_REBUY_FROM = FORCE_FROM + 6; // 206: rebuy at the latest

type Phase = 'twap' | 'long' | 'sold';

interface Snap {
  phase: Phase;
  twapDone: number;
  tripsDone: number;
  ref: bigint;
  sellBar: number;
  sellPx: bigint;
  sellForced: boolean;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// --- harness state (from hello + each batch) ---
let warmupBars = 0;
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let cash = 0n;
let held = 0n;
let latestClose: bigint | null = null;

// --- strategy state ---
let phase: Phase = 'twap';
let twapDone = 0;
let tripsDone = 0;
let ref = 0n; // close (price units) of the last buy decision
let sellBar = -1; // scored bar index of the sell decision
let sellPx = 0n; // close at the sell decision
let sellForced = false;
let pending: { id: string; snap: Snap } | null = null;

function snapshot(): Snap {
  return {
    phase,
    twapDone,
    tripsDone,
    ref,
    sellBar,
    sellPx,
    sellForced,
  };
}

function restore(s: Snap): void {
  phase = s.phase;
  twapDone = s.twapDone;
  tripsDone = s.tripsDone;
  ref = s.ref;
  sellBar = s.sellBar;
  sellPx = s.sellPx;
  sellForced = s.sellForced;
}

/** Value of qty at price, in micro-USDC (quote units). */
function valueAt(qty: bigint, price: bigint): bigint {
  return (
    (qty * price * 10n ** BigInt(quoteScale)) /
    10n ** BigInt(qtyScale + priceScale)
  );
}

/** Qty worth `amount` micro-USDC at `price`, rounded up. */
function qtyFor(amount: bigint, price: bigint): bigint {
  const num = amount * 10n ** BigInt(qtyScale + priceScale);
  const den = price * 10n ** BigInt(quoteScale);
  return (num + den - 1n) / den;
}

function decide(seq: number, fills: Array<{ client_id: string; status: string }>): Order[] {
  // 1. Reconcile the previous decision with what the harness reports.
  //    A rejected order reverts the state change its decision made.
  if (pending !== null) {
    const fill = fills.find((f) => f.client_id === pending!.id);
    if (fill !== undefined && fill.status === 'rejected') {
      restore(pending.snap);
    }
    pending = null;
  }

  if (warmupBars > 0 && seq < warmupBars) return [];
  const idx = seq - warmupBars; // scored bar index
  if (idx < 0 || idx >= NO_TRADE_FROM) return [];
  if (latestClose === null) return [];
  const close = latestClose;
  const id = `c${idx}`;

  // 2. TWAP entry: one $100 slice per bar from scored bar 5.
  if (phase === 'twap') {
    if (twapDone < TWAP_N && idx >= TWAP_START && cash >= HUNDRED) {
      const snap = snapshot();
      twapDone += 1;
      ref = close;
      if (twapDone === TWAP_N) phase = 'long';
      pending = { id, snap };
      return [
        {
          side: 'buy',
          client_id: id,
          symbol: SYM,
          notional_quote_units: HUNDRED.toString(),
          max_slippage_bps: MAX_SLIP_BPS,
        },
      ];
    }
    return [];
  }

  // 3. Long: look for a swing sell (or force one from bar 200).
  if (phase === 'long') {
    const up = close * 10_000n >= ref * (10_000n + SELL_BPS);
    const forced = idx >= FORCE_FROM;
    if (
      tripsDone < TRIPS_TARGET &&
      idx <= LAST_TRIP_BAR &&
      valueAt(held, close) >= HUNDRED &&
      (up || forced)
    ) {
      let qty = qtyFor(SELL_VALUE, close);
      if (qty > held) qty = held;
      if (valueAt(qty, close) >= HUNDRED || qty === held) {
        const snap = snapshot();
        phase = 'sold';
        sellBar = idx;
        sellPx = close;
        sellForced = forced && !up;
        pending = { id, snap };
        return [
          {
            side: 'sell',
            client_id: id,
            symbol: SYM,
            qty: qty.toString(),
            max_slippage_bps: MAX_SLIP_BPS,
          },
        ];
      }
    }
    return [];
  }

  // 4. Sold: wait for a dip rebuy, a timeout, or the forced window.
  if (cash >= HUNDRED) {
    const dip = close * 10_000n <= sellPx * (10_000n - REBUY_BPS);
    const timedOut = idx - sellBar >= REBUY_MAX_BARS;
    const forcedWindow = idx >= FORCE_REBUY_FROM;
    if (dip || timedOut || forcedWindow) {
      const snap = snapshot();
      phase = 'long';
      tripsDone += 1;
      ref = close;
      pending = { id, snap };
      return [
        {
          side: 'buy',
          client_id: id,
          symbol: SYM,
          notional_quote_units: cash.toString(), // spend it all: rebuild fully
          max_slippage_bps: MAX_SLIP_BPS,
        },
      ];
    }
    return [];
  }

  // 5. Top-up fallback: the sell's proceeds landed under $100 (a gap
  //    down between the close and the next open). Sell one more slice so
  //    the rebuy can proceed; stay in 'sold'.
  if (idx - sellBar >= REBUY_MAX_BARS && valueAt(held, close) >= HUNDRED) {
    let qty = qtyFor(SELL_VALUE, close);
    if (qty > held) qty = held;
    if (valueAt(qty, close) >= HUNDRED || qty === held) {
      const snap = snapshot();
      pending = { id, snap };
      return [
        {
          side: 'sell',
          client_id: id,
          symbol: SYM,
          qty: qty.toString(),
          max_slippage_bps: MAX_SLIP_BPS,
        },
      ];
    }
  }
  return [];
}

function writeReply(seq: number, orders: Order[]): Promise<void> {
  const line = JSON.stringify({ type: 'reply', seq, orders }) + '\n';
  return new Promise<void>((resolve) => {
    if (process.stdout.write(line)) resolve();
    else process.stdout.once('drain', () => resolve());
  });
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as {
      type: string;
      seq?: number;
      symbols?: Array<{ symbol: string; price_scale: number; qty_scale: number }>;
      capital?: { quote_scale: number; quote_units: string };
      warmup_bars?: number;
      bars?: Array<{ symbol: string; c: string }>;
      fills?: Array<{ client_id: string; status: string }>;
      account?: {
        cash_quote_units: string;
        positions: Array<{ symbol: string; qty: string }>;
      };
    };
    if (msg.type === 'hello') {
      warmupBars = msg.warmup_bars ?? 0;
      quoteScale = msg.capital?.quote_scale ?? 6;
      cash = BigInt(msg.capital?.quote_units ?? '0');
      const sym = msg.symbols?.find((s) => s.symbol === SYM);
      if (sym !== undefined) {
        priceScale = sym.price_scale;
        qtyScale = sym.qty_scale;
      }
    } else if (msg.type === 'batch') {
      const seq = msg.seq ?? 0;
      for (const b of msg.bars ?? []) {
        if (b.symbol === SYM) latestClose = BigInt(b.c);
      }
      if (msg.account !== undefined) {
        cash = BigInt(msg.account.cash_quote_units);
        held = 0n;
        for (const p of msg.account.positions ?? []) {
          if (p.symbol === SYM) held = BigInt(p.qty);
        }
      }
      const orders = decide(seq, msg.fills ?? []);
      await writeReply(seq, orders);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
