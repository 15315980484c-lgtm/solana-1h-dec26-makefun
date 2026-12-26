// Pure, deterministic strategy logic for hourly Solana-ecosystem bars.
// No clock, no randomness, no environment access: same bars in, same orders out.

export interface Scored {
  symbol: string;
  score: number; // risk-adjusted momentum, roughly in return units
  vol: number; // stdev of hourly log returns over the lookback
  trend: number; // price / EMA21 - 1
}

const HORIZONS: ReadonlyArray<{ bars: number; weight: number }> = [
  { bars: 12, weight: 0.4 },
  { bars: 24, weight: 0.35 },
  { bars: 48, weight: 0.25 },
];

export function ema(values: readonly number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let out = values[0]!;
  for (let i = 1; i < values.length; i++) out = values[i]! * k + out * (1 - k);
  return out;
}

export function hourlyVol(closes: readonly number[], lookback = 24): number {
  const start = Math.max(1, closes.length - lookback);
  const rets: number[] = [];
  for (let i = start; i < closes.length; i++) {
    if (closes[i - 1]! > 0 && closes[i]! > 0) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 3) return 0.02; // neutral prior before enough history
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

/**
 * Score one symbol from its close history (oldest first, latest last).
 * Multi-horizon momentum (12h/24h/48h, renormalised over whatever history
 * exists so the bot can act from the first tradable bar), plus a trend term,
 * minus a volatility penalty so a wild meme coin must earn its slot.
 */
export function scoreSymbol(symbol: string, closes: readonly number[]): Scored | null {
  if (closes.length === 0) return null;
  const last = closes[closes.length - 1]!;
  if (!(last > 0)) return null;
  let weighted = 0;
  let totalWeight = 0;
  for (const { bars, weight } of HORIZONS) {
    const idx = closes.length - 1 - bars;
    if (idx >= 0 && closes[idx]! > 0) {
      weighted += weight * (last / closes[idx]! - 1);
      totalWeight += weight;
    }
  }
  const momentum = totalWeight > 0 ? weighted / totalWeight : 0;
  const trend = closes.length >= 5 ? last / ema(closes.slice(-72), 21) - 1 : 0;
  const vol = hourlyVol(closes);
  // Scale the vol penalty to a 24h horizon: prefer return per unit of chop.
  const score = momentum + 0.7 * trend - 0.5 * vol * Math.sqrt(24);
  return { symbol, score, vol, trend };
}

export function rankSymbols(histories: ReadonlyMap<string, readonly number[]>): Scored[] {
  const scored: Scored[] = [];
  for (const [symbol, closes] of histories) {
    const s = scoreSymbol(symbol, closes);
    if (s) scored.push(s);
  }
  // Deterministic: score desc, symbol asc as tie-break.
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return scored;
}

/**
 * Gross exposure target from the strength of the leaders. Full-ish when the
 * top names have real momentum, defensive when everything is falling — in a
 * down tape, holding mostly cash is how a long-only bot beats buy-and-hold,
 * while still keeping a small position in the least-bad names.
 */
export function targetExposure(ranked: readonly Scored[]): number {
  if (ranked.length === 0) return 0;
  const leaders = ranked.slice(0, 3);
  const avg = leaders.reduce((a, s) => a + s.score, 0) / leaders.length;
  if (avg > 0.02) return 0.85;
  if (avg > 0.005) return 0.7;
  if (avg > -0.01) return 0.5;
  if (avg > -0.03) return 0.35;
  return 0.2;
}

/** How many names to hold: 3 normally, 2 when the whole board is negative. */
export function targetCount(ranked: readonly Scored[], maxPositions: number): number {
  const positive = ranked.filter((s) => s.score > 0).length;
  const want = positive >= 3 ? 3 : positive === 2 ? 3 : 2;
  return Math.max(1, Math.min(want, maxPositions, ranked.length));
}

/** Inverse-volatility weights over the chosen names, normalised to sum 1. */
export function inverseVolWeights(chosen: readonly Scored[]): Map<string, number> {
  const raw = chosen.map((s) => 1 / Math.max(s.vol, 0.004));
  const total = raw.reduce((a, b) => a + b, 0);
  const out = new Map<string, number>();
  chosen.forEach((s, i) => out.set(s.symbol, total > 0 ? raw[i]! / total : 1 / chosen.length));
  return out;
}
