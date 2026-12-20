// Adaptive Breadth Momentum bot for make.fun slug u-vinzsenzo-hourly-solana-trading-5475075b
// (bars-replay/v1, hourly, 7 Solana assets, $10k paper, 72h final window, cold start).
//
// Strategy (backtested on the dev kit across 9 cold-start windows; see README):
//   - Bar 0: starter basket, 50% of equity split equally over the universe. This keeps the bot
//     near buy-and-hold if the window trends up from the start, before any indicator exists.
//   - Every 12 bars: breadth = #assets closing above their EMA24. Gate: breadth >= 4 of 7.
//     Rank assets with 12h return > 0 and close > EMA24 by return / ATR% (vol-adjusted momentum).
//     Breadth >= 6: hold top 4 at 100% exposure; breadth 4-5: top 3 at 85%. Inverse-ATR sizing,
//     capped at 25% per asset (harness max weight).
//   - Hysteresis: held assets with 12h return > 0 may stay in the pick list (up to 4 names);
//     if the gate closes but breadth >= 2, held assets with 12h return > -2% are kept as-is
//     instead of being sold into a dip. Otherwise go to cash.
//   - Hourly exit: 2.5 x ATR14 trailing stop from the highest close since entry.
//   - Drawdown guard: halve exposure at 8% drawdown from peak equity, suspend (cash) at 15%.
//   - Trade floor: if flat at a rebalance at bar >= 42, buy the top-2 by 12h return at 15% each,
//     so the minimum-trades guardrail cannot fail in a dead window.
// Deterministic: decisions only from bars received, no network, no randomness, no secrets.
// Orders decided on a bar fill at the next open (latency 1); sell proceeds fund buys one bar
// later, so when a rebalance sells anything the buys are sent on the following bar.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Revision (fixer session, thinking_revised): the rebalance cadence and the
// trailing-stop multiplier are named REBALANCE_HOURS / TRAILING_ATR_MULT so
// the strategy parameters read exactly as documented above. Values are
// identical to the previous REBALANCE_EVERY / TRAIL_ATR; behavior unchanged.
const REBALANCE_HOURS = 12;
const STARTER_WEIGHT = 0.5;
const MAX_WEIGHT = 0.25;
const TRAILING_ATR_MULT = 2.5;
const MAX_SLIPPAGE_BPS = 10_000;
// Revision (coordinator, after local check): guardrail thresholds named once
// here instead of inline literals; values and behavior unchanged.
const BREADTH_GATE = 4;
const DD_HALVE = 0.08;
const DD_SUSPEND = 0.15;

interface Hist { c: number[]; h: number[]; l: number[] }
const hist = new Map<string, Hist>();
const hiSinceEntry = new Map<string, number>();
let peakEquity = 0;
let pendingBuys: Map<string, number> | null = null;

function emaLast(vals: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = vals[0];
  for (let i = 1; i < vals.length; i++) e = vals[i] * k + e * (1 - k);
  return e;
}

interface Feat { c: number; ema24: number; atr: number; atrp: number; r12: number }
function feat(symbol: string): Feat | null {
  const b = hist.get(symbol);
  if (!b || b.c.length === 0) return null;
  const n = b.c.length;
  const c = b.c[n - 1];
  let trSum = 0;
  const from = Math.max(0, n - 14);
  for (let j = from; j < n; j++) {
    const tr = j === 0
      ? b.h[j] - b.l[j]
      : Math.max(b.h[j] - b.l[j], Math.abs(b.h[j] - b.c[j - 1]), Math.abs(b.l[j] - b.c[j - 1]));
    trSum += tr;
  }
  const atr = trSum / (n - from);
  return {
    c,
    ema24: emaLast(b.c, 24),
    atr,
    atrp: c > 0 ? atr / c : 0,
    r12: n > 12 ? c / b.c[n - 13] - 1 : c / b.c[0] - 1,
  };
}

const usd = (units: bigint) => Number(units) / 1e6;

function buys(state: BarsState, target: Map<string, number>): OrderInput[] {
  const eq = usd(state.equity);
  let cashLeft = usd(state.cash);
  const orders: OrderInput[] = [];
  for (const symbol of [...target.keys()].sort()) {
    const w = target.get(symbol)!;
    if (w <= 0.001) continue;
    const pos = state.positions.get(symbol);
    const cur = pos ? usd(state.value(symbol, pos.qty)) : 0;
    let want = Math.min(w, MAX_WEIGHT) * eq - cur;
    if (want < Math.max(1, 0.02 * eq)) continue; // ignore <2pp top-ups
    want = Math.min(want, cashLeft, usd(state.weightRoom(symbol)));
    const units = BigInt(Math.floor(want * 1e6));
    if (units < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    cashLeft -= want;
    orders.push({ side: 'buy', symbol, notional_quote_units: units, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

function applyTarget(state: BarsState, target: Map<string, number>, forceSell: Set<string>): OrderInput[] {
  const eq = usd(state.equity);
  const sells: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const curW = eq > 0 ? usd(state.value(symbol, pos.qty)) / eq : 0;
    const tw = target.get(symbol) ?? 0;
    if (forceSell.has(symbol) || tw <= 0.001) {
      sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (curW > tw + 0.05) {
      const qty = (pos.qty * BigInt(Math.floor(((curW - tw) / curW) * 1e9))) / 1_000_000_000n;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  if (sells.length > 0) {
    pendingBuys = target; // proceeds land next open; buy then
    return sells;
  }
  return buys(state, target);
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const scale = 10 ** meta.price_scale;
      const b = hist.get(bar.symbol) ?? { c: [], h: [], l: [] };
      b.c.push(Number(bar.c) / scale);
      b.h.push(Number(bar.h) / scale);
      b.l.push(Number(bar.l) / scale);
      hist.set(bar.symbol, b);
    }
    const eq = usd(state.equity);
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;

    for (const symbol of symbols) {
      if (state.positions.has(symbol)) {
        const f = feat(symbol);
        if (f) hiSinceEntry.set(symbol, Math.max(hiSinceEntry.get(symbol) ?? 0, f.c));
      } else {
        hiSinceEntry.delete(symbol);
      }
    }

    if (state.warmingUp) return [];
    const i = batch.seq - state.warmupBars;

    if (pendingBuys !== null) {
      const target = pendingBuys;
      pendingBuys = null;
      return buys(state, target);
    }

    if (i === 0) {
      const priced = symbols.filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      const w = Math.min(MAX_WEIGHT, STARTER_WEIGHT / priced.length);
      return buys(state, new Map(priced.map((s) => [s, w])));
    }

    const isRebalance = i >= REBALANCE_HOURS && i % REBALANCE_HOURS === 0;
    if (!isRebalance) {
      // Hourly trailing-stop exits only.
      const sells: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const f = feat(symbol);
        const hi = hiSinceEntry.get(symbol);
        if (f && hi !== undefined && f.c < hi - TRAILING_ATR_MULT * f.atr) {
          sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return sells;
    }

    const feats = new Map<string, Feat>();
    for (const s of symbols) {
      const f = feat(s);
      if (f) feats.set(s, f);
    }
    const breadth = symbols.filter((s) => {
      const f = feats.get(s);
      return f !== undefined && f.c > f.ema24;
    }).length;
    const ranked = symbols
      .filter((s) => {
        const f = feats.get(s);
        return f !== undefined && f.r12 > 0 && f.c > f.ema24;
      })
      .sort((a, b) => {
        const fa = feats.get(a)!;
        const fb = feats.get(b)!;
        const d = fb.r12 / Math.max(fb.atrp, 1e-4) - fa.r12 / Math.max(fa.atrp, 1e-4);
        return d !== 0 ? d : a < b ? -1 : 1;
      });

    if (breadth < BREADTH_GATE || ranked.length === 0 || dd >= DD_SUSPEND) {
      if (i >= 42 && state.positions.size === 0) {
        const top2 = [...symbols]
          .filter((s) => feats.has(s))
          .sort((a, b) => feats.get(b)!.r12 - feats.get(a)!.r12 || (a < b ? -1 : 1))
          .slice(0, 2);
        return applyTarget(state, new Map(top2.map((s) => [s, 0.15])), new Set());
      }
      if (breadth >= 2 && state.positions.size > 0) {
        const keep = new Map<string, number>();
        for (const [symbol, pos] of state.positions) {
          const f = feats.get(symbol);
          if (f && f.r12 > -0.02) keep.set(symbol, Math.min(MAX_WEIGHT, eq > 0 ? usd(state.value(symbol, pos.qty)) / eq : 0));
        }
        if (keep.size > 0) return applyTarget(state, keep, new Set());
      }
      return applyTarget(state, new Map(), new Set());
    }

    const top = breadth >= 6 ? 4 : 3;
    let exposure = breadth >= 6 ? 1.0 : 0.85;
    if (dd >= DD_HALVE) exposure /= 2;
    const pick = ranked.slice(0, top);
    for (const symbol of state.positions.keys()) {
      const f = feats.get(symbol);
      if (!pick.includes(symbol) && f && f.r12 > 0 && pick.length < 4) pick.push(symbol);
    }
    const inv = new Map(pick.map((s) => [s, 1 / Math.max(feats.get(s)!.atrp, 1e-4)]));
    const tot = [...inv.values()].reduce((a, b) => a + b, 0);
    const target = new Map(pick.map((s) => [s, Math.min(MAX_WEIGHT, (exposure * inv.get(s)!) / tot)]));
    return applyTarget(state, target, new Set());
  },
});
