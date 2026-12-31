import { describe, expect, it } from 'vitest';
import { liveScaleState } from '@workspace/shared';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const reading = (ageMs: number, overrides: Record<string, unknown> = {}) => ({
  grams: 312,
  stable: true as boolean | null,
  connected: true,
  updatedAt: new Date(NOW - ageMs).toISOString(),
  ...overrides,
});

describe('liveScaleState', () => {
  it.each([
    ['a steady weight inside the minute', reading(59_000), 'ready'],
    ['a weight older than a minute', reading(61_000), 'no_weight'],
    ['a weight taken off a tared scale', reading(0, { grams: -80 }), 'ready'],
    ['a reading from a clock running ahead', reading(-5_000), 'ready'],
    [
      'no stability sensor, weight just changed',
      reading(500, { stable: null }),
      'settling',
    ],
    [
      'no stability sensor, weight held two seconds',
      reading(2_000, { stable: null }),
      'ready',
    ],
    ['no reading at all', null, 'not_connected'],
  ] as const)('%s is %s', (_label, value, state) => {
    expect(liveScaleState(value, NOW)).toBe(state);
  });
});
