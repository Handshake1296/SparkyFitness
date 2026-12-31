import { useQuery } from '@tanstack/react-query';
import {
  liveScaleGrams,
  liveScaleState,
  type LiveScaleState,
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
 * Polls the Home Assistant scale once a second while `enabled` (the photo
 * screen is focused). Polling rather than the SSE stream keeps it on the plain
 * authenticated fetch the app already uses.
 */
export function useLiveScale(enabled: boolean): LiveScaleInfo {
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
    // Judged when each poll lands, not during render.
    select: (data) => ({
      state: liveScaleState(data, Date.now()),
      grams: liveScaleGrams(data),
    }),
  });

  const state: LiveScaleState =
    reading.isError || !reading.data ? 'not_connected' : reading.data.state;
  return {
    available,
    state,
    grams: state === 'not_connected' ? null : (reading.data?.grams ?? null),
  };
}
