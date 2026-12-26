import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hourlyVol,
  inverseVolWeights,
  rankSymbols,
  scoreSymbol,
  targetCount,
  targetExposure,
} from './strategy.ts';

const ramp = (start: number, step: number, n: number) =>
  Array.from({ length: n }, (_, i) => start * (1 + step) ** i);

test('uptrend scores above downtrend and flat', () => {
  const histories = new Map([
    ['UP', ramp(100, 0.01, 30)],
    ['DOWN', ramp(100, -0.01, 30)],
    ['FLAT', ramp(100, 0, 30)],
  ]);
  const ranked = rankSymbols(histories);
  assert.equal(ranked[0]!.symbol, 'UP');
  assert.equal(ranked[ranked.length - 1]!.symbol, 'DOWN');
});

test('scoring works with very short history and is deterministic', () => {
  assert.equal(scoreSymbol('X', []), null);
  const a = scoreSymbol('X', [10, 10.5]);
  const b = scoreSymbol('X', [10, 10.5]);
  assert.deepEqual(a, b);
});

test('volatility is higher for a choppy series', () => {
  const calm = ramp(100, 0.001, 30);
  const choppy = Array.from({ length: 30 }, (_, i) => 100 * (i % 2 === 0 ? 1.05 : 0.95));
  assert.ok(hourlyVol(choppy) > hourlyVol(calm));
});

test('exposure drops when leaders are negative', () => {
  const strong = rankSymbols(new Map([['A', ramp(100, 0.01, 30)], ['B', ramp(50, 0.008, 30)]]));
  const weak = rankSymbols(new Map([['A', ramp(100, -0.01, 30)], ['B', ramp(50, -0.008, 30)]]));
  assert.ok(targetExposure(strong) > targetExposure(weak));
  assert.ok(targetExposure(weak) <= 0.45);
});

test('target count and inverse-vol weights are sane', () => {
  const ranked = rankSymbols(
    new Map([
      ['A', ramp(100, 0.01, 30)],
      ['B', ramp(100, 0.005, 30)],
      ['C', ramp(100, -0.005, 30)],
      ['D', ramp(100, -0.01, 30)],
    ]),
  );
  assert.ok(targetCount(ranked, 10) >= 2 && targetCount(ranked, 10) <= 3);
  const weights = inverseVolWeights(ranked.slice(0, 3));
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
});
