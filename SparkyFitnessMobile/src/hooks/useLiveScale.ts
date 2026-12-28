import { useQuery } from '@tanstack/react-query';
import { fetchScaleReading, fetchScaleStatus } from '../services/api/scaleApi';

const SCALE_POLL_MS = 1000;
/** Readings older than this are not shown as live; the server uses the same bound. */
const STALE_READING_MS = 30_000;

const scaleStatusQueryKey = ['scale', 'status'] as const;
const scaleReadingQueryKey = ['scale', 'current'] as const;

export interface LiveScaleState {
  /** The server has a Home Assistant scale configured. */
  available: boolean;
  /** Connected and recent enough to show. */
  connected: boolean;
  grams: number | null;
  /** True once the scale has settled; null when the scale does not say. */
  stable: boolean | null;
  /** The server would use this reading for a photo right now. */
  usable: boolean;
}

/**
 * Polls the Home Assistant scale once a second while `enabled` (the photo
 * screen is focused). Polling rather than the SSE stream keeps it on the plain
 * authenticated fetch the app already uses.
 */
export function useLiveScale(enabled: boolean): LiveScaleState {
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
    select: (data) => {
      const updatedAt = Date.parse(data.updatedAt);
      const fresh =
        Number.isFinite(updatedAt) &&
        Date.now() - updatedAt <= STALE_READING_MS;
      return { ...data, fresh };
    },
  });

  const data = reading.data;
  const connected = Boolean(data?.connected && data.fresh && !reading.isError);
  const grams = connected ? (data?.grams ?? null) : null;
  const stable = connected ? (data?.stable ?? null) : null;
  return {
    available,
    connected,
    grams,
    stable,
    usable: connected && stable === true && grams !== null && grams >= 0.01,
  };
}
