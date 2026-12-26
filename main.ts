// Deterministic paper-trading bot for agent-fun/bars-replay/v1 (hourly bars).
//
// Strategy: cross-sectional, risk-adjusted momentum rotation.
//   - Every 6 bars, rank the universe by 12h/24h/48h momentum + EMA trend,
//     penalised by hourly volatility (see strategy.ts), and hold the top 3
//     (top 2 when the whole board is negative), inverse-vol weighted, with
//     hysteresis so near-ties do not churn and an entry filter that leaves
//     deeply negative names in cash.
//   - Gross exposure scales with leader strength: ~85% in a strong tape,
//     ~20% when everything is falling, so a long-only bot can beat
//     buy-and-hold in a down window by mostly sitting in cash.
//   - Risk exits checked every bar: 8% stop-loss vs cost, 10% trailing stop
//     once a position has been up 6%, and a portfolio guard that flattens
//     and cools down for 6 bars if equity falls 10% from its peak.
//   - Sells and buys never share a reply (sell proceeds cannot fund a buy
//     in the same reply): rotation buys go out on the next bar.
//   - With no warm-up history it seeds into the liquid majors first, then
//     rotates on real data; a safeguard forces rotation late in the window
//     if too few trades have been placed.
//
// Determinism: no clock, no environment, no Math.random. Orders decided on
// bar k fill at bar k+1's open per the protocol; warm-up bars only build
// history. stdout carries replies only.

import { createInterface } from 'node:readline';
import { inverseVolWeights, rankSymbols, targetCount, targetExposure, type Scored } from './strategy.ts';

const REBALANCE_EVERY = 6;
const STOP_LOSS = 0.92; // sell if position value < 92% of cost
const TRAILING_STOP = 0.9; // sell if price < 90% of peak after being up 6%
const DRAWDOWN_GUARD = 0.9; // flatten if equity < 90% of peak equity
const COOLDOWN_BARS = 6;
const MAX_SLIPPAGE_BPS = 1000;
const SEED_PREFERENCE = ['SOL', 'WETH', 'RAY', 'JITOSOL', 'WIF', 'POPCAT', 'FARTCOIN'];

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Batch {
  type: 'batch';
  seq: number;
  bars: Bar[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let hello: Hello | null = null;
const symbolInfo = new Map<string, SymbolInfo>();
const histories = new Map<string, number[]>();
const latestPrice = new Map<string, number>();
const peakPrice = new Map<string, number>();
let firstTradableSeq = -1;
let peakEquity = 0;
let cooldownUntilSeq = -1;
let pendingBuys: Array<{ symbol: string; targetFraction: number }> | null = null;
let ordersSent = 0;
let nextClientId = 1;

const clientId = () => `o${nextClientId++}`;

function positionValueQuote(p: Position): number {
  const info = symbolInfo.get(p.symbol);
  const price = latestPrice.get(p.symbol);
  if (!info || price === undefined || !hello) return 0;
  const qty = Number(BigInt(p.qty)) / 10 ** info.qty_scale;
  return qty * price * 10 ** hello.capital.quote_scale;
}

function buildBuys(
  plan: Array<{ symbol: string; targetFraction: number }>,
  batch: Batch,
): Order[] {
  if (!hello) return [];
  const equity = Number(BigInt(batch.account.equity_quote_units));
  const cash = Number(BigInt(batch.account.cash_quote_units));
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units));
  const maxWeight = hello.caps.max_weight_bps / 10_000;
  const held = new Map(batch.account.positions.map((p) => [p.symbol, p]));

  const desired: Array<{ symbol: string; amount: number }> = [];
  for (const { symbol, targetFraction } of plan) {
    if (latestPrice.get(symbol) === undefined) continue;
    const current = held.has(symbol) ? positionValueQuote(held.get(symbol)!) : 0;
    const target = Math.min(targetFraction, maxWeight) * equity;
    const amount = Math.min(target - current, maxWeight * equity - current);
    if (amount >= Math.max(minNotional, 0.015 * equity)) desired.push({ symbol, amount });
  }
  const total = desired.reduce((a, d) => a + d.amount, 0);
  const budget = cash * 0.98;
  const scale = total > budget && total > 0 ? budget / total : 1;
  const orders: Order[] = [];
  for (const d of desired) {
    const amount = Math.floor(d.amount * scale);
    if (amount < minNotional || amount <= 0) continue;
    orders.push({
      side: 'buy',
      client_id: clientId(),
      symbol: d.symbol,
      notional_quote_units: String(amount),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

function sellAll(batch: Batch, symbols?: ReadonlySet<string>): Order[] {
  if (!hello) return [];
  return batch.account.positions
    .filter((p) => symbols === undefined || symbols.has(p.symbol))
    .slice(0, hello.caps.max_orders_per_bar)
    .map((p): Order => ({
      side: 'sell',
      client_id: clientId(),
      symbol: p.symbol,
      qty: p.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }));
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const warmupBars = hello.warmup_bars ?? 0;
  if (batch.seq < warmupBars) return [];
  if (firstTradableSeq < 0) firstTradableSeq = batch.seq;

  const equity = Number(BigInt(batch.account.equity_quote_units));
  if (equity > peakEquity) peakEquity = equity;
  const positions = batch.account.positions;

  // Portfolio drawdown guard: flatten, cool down, reset the peak so the bot
  // can re-enter smaller instead of bleeding to the 25% drawdown cap.
  if (positions.length > 0 && peakEquity > 0 && equity < DRAWDOWN_GUARD * peakEquity) {
    peakEquity = equity;
    cooldownUntilSeq = batch.seq + COOLDOWN_BARS;
    pendingBuys = null;
    peakPrice.clear();
    return sellAll(batch);
  }

  // Per-position risk exits, checked every bar.
  const stopSymbols = new Set<string>();
  for (const p of positions) {
    const price = latestPrice.get(p.symbol);
    if (price === undefined) continue;
    const peak = Math.max(peakPrice.get(p.symbol) ?? price, price);
    peakPrice.set(p.symbol, peak);
    const value = positionValueQuote(p);
    const cost = Number(BigInt(p.cost_quote_units));
    const info = symbolInfo.get(p.symbol)!;
    const qty = Number(BigInt(p.qty)) / 10 ** info.qty_scale;
    const entryPrice = qty > 0 ? cost / 10 ** hello.capital.quote_scale / qty : price;
    if (cost > 0 && value < STOP_LOSS * cost) stopSymbols.add(p.symbol);
    else if (peak > entryPrice * 1.06 && price < TRAILING_STOP * peak) stopSymbols.add(p.symbol);
  }
  if (stopSymbols.size > 0) {
    for (const s of stopSymbols) peakPrice.delete(s);
    if (pendingBuys) pendingBuys = pendingBuys.filter((b) => !stopSymbols.has(b.symbol));
    return sellAll(batch, stopSymbols);
  }

  // Rotation buys queued on the previous bar, now that sell proceeds landed.
  if (pendingBuys !== null) {
    const plan = pendingBuys;
    pendingBuys = null;
    if (batch.seq >= cooldownUntilSeq) return buildBuys(plan, batch);
    return [];
  }

  const elapsed = batch.seq - firstTradableSeq;
  if (elapsed % REBALANCE_EVERY !== 0) return [];

  const maxPositions = Math.min(hello.caps.max_open_positions, hello.caps.max_orders_per_bar);
  const maxHistory = Math.max(0, ...[...histories.values()].map((h) => h.length));
  let chosen: Scored[];
  let exposure: number;
  if (maxHistory < 3) {
    // No usable history yet: seed into liquid majors, rotate once bars exist.
    const seed = SEED_PREFERENCE.filter((s) => latestPrice.has(s)).slice(0, Math.min(3, maxPositions));
    chosen = seed.map((symbol) => ({ symbol, score: 0, vol: 0.02, trend: 0 }));
    exposure = 0.75;
  } else {
    const ranked = rankSymbols(histories);
    if (ranked.length === 0) return [];
    const count = targetCount(ranked, maxPositions);
    chosen = ranked.slice(0, count);
    exposure = targetExposure(ranked);
    // Hysteresis: keep a held name that is still near the top unless the
    // weakest chosen outsider beats it clearly — churn costs fees/slippage.
    const heldSet0 = new Set(positions.map((p) => p.symbol));
    for (const held of ranked.slice(count, count + 2)) {
      if (!heldSet0.has(held.symbol) || held.score <= -0.01) continue;
      const weakestOutsider = [...chosen].reverse().find((c) => !heldSet0.has(c.symbol));
      if (weakestOutsider && weakestOutsider.score < held.score + 0.015) {
        chosen = chosen.map((c) => (c.symbol === weakestOutsider.symbol ? held : c));
      }
    }
    // Entry filter: names with deeply negative scores stay in cash; keep at
    // least the single least-bad name so the bot still trades.
    const passing = chosen.filter((c) => c.score > -0.02 || heldSet0.has(c.symbol));
    if (passing.length > 0 && passing.length < chosen.length) {
      exposure *= 0.5 + 0.5 * (passing.length / chosen.length);
      chosen = passing;
    } else if (passing.length === 0) {
      chosen = [ranked[0]!];
      exposure = Math.min(exposure, 0.2);
    }
    // Trade-count safeguard: late in a 72h window with too few trades, force
    // one rotation (weakest held out, best unheld in) rather than sit still.
    if (elapsed >= 30 && ordersSent < 8 && positions.length > 0) {
      const heldSet = new Set(positions.map((p) => p.symbol));
      const outsider = ranked.find((r) => !heldSet.has(r.symbol));
      if (outsider && !chosen.some((c) => c.symbol === outsider.symbol)) {
        chosen = [...chosen.slice(0, -1), outsider];
      }
    }
  }
  if (batch.seq < cooldownUntilSeq) exposure = Math.min(exposure, 0.35);

  const weights = inverseVolWeights(chosen);
  const chosenSet = new Set(chosen.map((c) => c.symbol));
  const sells = sellAll(batch, new Set(positions.map((p) => p.symbol).filter((s) => !chosenSet.has(s))));
  for (const s of positions) if (!chosenSet.has(s.symbol)) peakPrice.delete(s.symbol);

  const heldValue = new Map(positions.map((p) => [p.symbol, positionValueQuote(p)]));
  const plan = chosen
    .map((c) => ({ symbol: c.symbol, targetFraction: exposure * (weights.get(c.symbol) ?? 0) }))
    .filter((b) => {
      const current = heldValue.get(b.symbol) ?? 0;
      // Buy new names, and top up held names only when badly underweight.
      return current === 0 || current < 0.5 * b.targetFraction * equity;
    });

  if (sells.length > 0 && plan.length > 0) {
    pendingBuys = plan;
    return sells;
  }
  if (sells.length > 0) return sells;
  return buildBuys(plan, batch);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Hello | Batch | { type: 'done' };
  if (msg.type === 'hello') {
    hello = msg;
    for (const s of msg.symbols) {
      symbolInfo.set(s.symbol, s);
      histories.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars) {
      const info = symbolInfo.get(bar.symbol);
      if (!info) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (!(price > 0)) continue;
      latestPrice.set(bar.symbol, price);
      const history = histories.get(bar.symbol) ?? [];
      history.push(price);
      if (history.length > 96) history.shift();
      histories.set(bar.symbol, history);
    }
    const orders = decide(msg);
    ordersSent += orders.length;
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
