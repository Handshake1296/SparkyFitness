import { useQuery } from '@tanstack/react-query';
import {
  liveScaleGrams,
  liveScaleState,
  type LiveScaleState,
  type ScaleReading,
} from '@workspace/shared';
import { fetchScaleReading, fetchScaleStatus } from '../services/api/scaleApi';

const SCALE_POLL_MS = 1000;

const scaleStatusQueryKey = ['scale', 'status'] as const;
const scaleReadingQueryKey = ['scale', 'current'] as const;

export interface LiveScaleInfo {
  /** The server has a Home Assistant scale configured. */
  available: boolean;
  /** What the server would do with the scale's weight for a photo right now. */
  state: LiveScaleState;
  /** The weight on the scale; null while it is not connected. */
  grams: number | null;
}

/**
 * Polls while the relevant screen is focused. Polling keeps it on the plain
 * authenticated fetch the app already uses.
 */
export function useScaleReading(enabled: boolean): {
  available: boolean;
  reading: ScaleReading | null;
  observedAt: number;
} {
  const status = useQuery({
    queryKey: scaleStatusQueryKey,
    queryFn: fetchScaleStatus,
    enabled,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  const available = status.data?.available === true;
  const reading = useQuery({
    queryKey: scaleReadingQueryKey,
    queryFn: ({ signal }) => fetchScaleReading(signal),
    enabled: enabled && available,
    refetchInterval: enabled && available ? SCALE_POLL_MS : false,
    refetchIntervalInBackground: false,
    retry: false,
    gcTime: 0,
  });

  return {
    available,
    reading: reading.isError ? null : (reading.data ?? null),
    observedAt: reading.dataUpdatedAt,
  };
}

export function useLiveScale(enabled: boolean): LiveScaleInfo {
  const { available, reading, observedAt } = useScaleReading(enabled);
  const state: LiveScaleState = !reading
    ? 'not_connected'
    : liveScaleState(reading, observedAt);
  return {
    available,
    state,
    grams: state === 'not_connected' ? null : liveScaleGrams(reading),
  };
}
