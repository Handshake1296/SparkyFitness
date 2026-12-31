import type { ScaleReading } from '../schemas/api/Scale.api.zod.ts';

/** A weight that last changed longer ago than this is not used for a photo. */
export const LIVE_SCALE_MAX_AGE_MS = 60_000;
/** Without a stability sensor, a weight counts as settled once it has held this long. */
export const LIVE_SCALE_SETTLE_MS = 2_000;
/** Below this the scale is treated as empty. */
export const LIVE_SCALE_MIN_GRAMS = 1;

export const LIVE_SCALE_STATES = [
  'ready',
  'settling',
  'no_weight',
  'not_connected',
] as const;
export type LiveScaleState = (typeof LIVE_SCALE_STATES)[number];

type ScaleReadingForState = Pick<
  ScaleReading,
  'grams' | 'stable' | 'connected' | 'updatedAt'
>;

/** A negative weight is something taken off a tared scale, so its size counts. */
export function liveScaleGrams(
  reading: Pick<ScaleReading, 'grams'> | null | undefined
): number {
  return Math.abs(reading?.grams ?? 0);
}

/**
 * The one rule for whether a kitchen-scale reading is used for a food photo.
 * The server decides with it and the apps show the same answer.
 */
export function liveScaleState(
  reading: ScaleReadingForState | null | undefined,
  nowMs: number
): LiveScaleState {
  if (!reading?.connected) return 'not_connected';
  const updatedAt = Date.parse(reading.updatedAt);
  if (!Number.isFinite(updatedAt)) return 'no_weight';
  // A clock that runs ahead of this one must not make a reading look old.
  const ageMs = Math.max(0, nowMs - updatedAt);
  if (ageMs > LIVE_SCALE_MAX_AGE_MS) return 'no_weight';
  if (liveScaleGrams(reading) < LIVE_SCALE_MIN_GRAMS) return 'no_weight';
  if (reading.stable === false) return 'settling';
  if (reading.stable === null && ageMs < LIVE_SCALE_SETTLE_MS) {
    return 'settling';
  }
  return 'ready';
}
