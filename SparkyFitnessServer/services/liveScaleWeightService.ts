import {
  LIVE_SCALE_SETTLE_MS,
  liveScaleGrams,
  liveScaleState,
  type FoodPhotoEstimateResponse,
  type FoodPhotoLiveScaleStatus,
} from '@workspace/shared';
import { log } from '../config/logging.js';
import { annotateSpan, withSpan } from '../config/telemetry.js';
import {
  getCurrentScaleReading,
  isHaScaleAvailable,
} from './haScaleService.js';

/** A photo must not wait long for a scale that is not answering. */
const LIVE_SCALE_TIMEOUT_MS = 2_500;
/**
 * How long a weight that was just put down may take to settle. The estimate
 * that follows takes far longer, and is much worse without the weight.
 */
const SETTLE_WAIT_MS = LIVE_SCALE_SETTLE_MS + 500;
const SETTLE_POLL_MS = 200;

export interface LiveScaleWeight {
  status: FoodPhotoLiveScaleStatus;
  /** Set only when `status` is `used`. */
  grams?: number;
}

/**
 * The kitchen scale's weight for a food photo. Null when no scale is set up,
 * or when it is limited to administrators and the caller is not one.
 */
export async function readLiveScaleWeight(
  isAdmin: () => Promise<boolean>
): Promise<LiveScaleWeight | null> {
  return withSpan('scale.read', {}, async (span) => {
    const weight = await readScale(isAdmin);
    span.setAttributes({
      'scale.status': weight?.status ?? 'not_available',
      ...(weight?.grams !== undefined ? { 'scale.grams': weight.grams } : {}),
    });
    // Nothing to say on a server without a scale.
    if (weight) {
      log(
        'info',
        `[Food photo] Kitchen scale: ${weight.status}${
          weight.grams !== undefined ? ` (${weight.grams} g)` : ''
        }.`
      );
    }
    return weight;
  });
}

async function readScale(
  isAdmin: () => Promise<boolean>
): Promise<LiveScaleWeight | null> {
  try {
    if (!isHaScaleAvailable()) return null;
    if (
      process.env.SPARKY_FITNESS_HA_SCALE_ADMIN_ONLY === 'true' &&
      !(await isAdmin())
    ) {
      return null;
    }
  } catch (error) {
    log('warn', '[Food photo] The scale settings could not be read.', error);
    return null;
  }
  try {
    let reading = await getCurrentScaleReading(LIVE_SCALE_TIMEOUT_MS);
    const startedAt = Date.now();
    let now = startedAt;
    let state = liveScaleState(reading, now);
    while (state === 'settling' && now - startedAt < SETTLE_WAIT_MS) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
      reading = await getCurrentScaleReading(LIVE_SCALE_TIMEOUT_MS);
      now = Date.now();
      state = liveScaleState(reading, now);
    }
    const changedAt = Date.parse(reading.updatedAt);
    // What the decision rested on: a weight that has not changed for too
    // long, or has not settled, is not used.
    annotateSpan({
      'scale.connected': reading.connected,
      'scale.waited_ms': now - startedAt,
      'scale.raw_grams': liveScaleGrams(reading),
      ...(reading.stable !== null ? { 'scale.stable': reading.stable } : {}),
      ...(Number.isFinite(changedAt)
        ? { 'scale.age_ms': Math.max(0, now - changedAt) }
        : {}),
    });
    return state === 'ready'
      ? { status: 'used', grams: Math.round(liveScaleGrams(reading) * 10) / 10 }
      : { status: state };
  } catch (error) {
    log(
      'warn',
      '[Food photo] Live scale reading unavailable; continuing without it.',
      error
    );
    return { status: 'not_connected' };
  }
}

/** Says on the estimate which weight it rests on and what the scale did. */
export function withWeightSource(
  estimate: FoodPhotoEstimateResponse,
  weight: {
    grams?: number;
    source: 'entered' | 'live_scale';
    liveScale?: LiveScaleWeight | null;
  }
): FoodPhotoEstimateResponse {
  return {
    ...estimate,
    ...(weight.grams !== undefined && weight.grams > 0
      ? {
          measured_weight: {
            grams: Math.round(weight.grams * 10) / 10,
            source: weight.source,
          },
        }
      : {}),
    ...(weight.liveScale ? { live_scale_status: weight.liveScale.status } : {}),
  };
}
