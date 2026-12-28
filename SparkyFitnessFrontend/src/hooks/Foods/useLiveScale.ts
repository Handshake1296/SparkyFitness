import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  getConversionFactor,
  scaleReadingSchema,
  scaleStatusSchema,
  type ScaleReading,
  type ScaleStatus,
} from '@workspace/shared';
import { apiCall } from '@/api/api';
import { useAuth } from '@/hooks/useAuth';

const scaleStatusKey = (userId: string | null) => [
  'live-scale',
  'status',
  userId,
];

interface LiveScaleState {
  streamKey: string | null;
  reading: ScaleReading | null;
  dirty: boolean;
}

function quantityForReading(
  reading: ScaleReading | null,
  displayUnit: string
): number | null {
  if (!reading?.connected) return null;
  const normalizedUnit = displayUnit.trim().toLowerCase();
  if (normalizedUnit === 'ml' && reading.volumeMl !== null) {
    return reading.volumeMl;
  }
  if (reading.grams === null) return null;
  const factor = getConversionFactor('g', displayUnit);
  return factor && Number.isFinite(factor) && factor > 0
    ? Math.abs(reading.grams / factor)
    : null;
}

export function useLiveScale(
  enabled: boolean,
  displayUnit: string,
  onScaleQuantity?: (quantity: number | null, reading: ScaleReading) => void
) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const isOwnAccount = Boolean(user && user.id === user.activeUserId);
  const statusQuery = useQuery({
    queryKey: scaleStatusKey(userId),
    queryFn: async (): Promise<ScaleStatus> =>
      scaleStatusSchema.parse(
        await apiCall<unknown>('/v2/scale/status', {
          method: 'GET',
          suppress404Toast: true,
        })
      ),
    enabled: enabled && Boolean(userId) && isOwnAccount,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  const available = statusQuery.data?.available === true;
  const streamKey =
    enabled && available && userId && isOwnAccount ? userId : null;
  const [state, setState] = useState<LiveScaleState>({
    streamKey: null,
    reading: null,
    dirty: false,
  });
  const dirtyRef = useRef(false);
  const onScaleQuantityRef = useRef(onScaleQuantity);
  useEffect(() => {
    onScaleQuantityRef.current = onScaleQuantity;
  }, [onScaleQuantity]);

  if (state.streamKey !== streamKey) {
    setState({ streamKey, reading: null, dirty: false });
  }

  useEffect(() => {
    dirtyRef.current = false;
  }, [streamKey]);

  useEffect(() => {
    if (!streamKey) return;

    let active = true;
    const source = new EventSource('/api/v2/scale/stream', {
      withCredentials: true,
    });
    source.onmessage = (event) => {
      if (!active) return;
      try {
        const reading = scaleReadingSchema.parse(JSON.parse(event.data));
        if (!dirtyRef.current && reading.connected) {
          onScaleQuantityRef.current?.(
            quantityForReading(reading, displayUnit),
            reading
          );
        }
        setState((current) =>
          current.streamKey === streamKey ? { ...current, reading } : current
        );
      } catch (error) {
        console.error('Invalid live-scale stream event:', error);
      }
    };
    source.onerror = () => {
      if (!active) return;
      setState((current) =>
        current.streamKey === streamKey
          ? {
              ...current,
              reading: current.reading
                ? { ...current.reading, connected: false }
                : null,
            }
          : current
      );
    };
    return () => {
      active = false;
      source.close();
    };
  }, [displayUnit, streamKey]);

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    setState((current) =>
      current.streamKey === streamKey ? { ...current, dirty: true } : current
    );
  }, [streamKey]);
  const keep = useCallback(() => {
    dirtyRef.current = true;
    setState((current) =>
      current.streamKey === streamKey ? { ...current, dirty: true } : current
    );
  }, [streamKey]);
  const reset = useCallback(() => {
    dirtyRef.current = false;
    setState((current) =>
      current.streamKey === streamKey ? { ...current, dirty: false } : current
    );
  }, [streamKey]);

  const reading = state.streamKey === streamKey ? state.reading : null;
  const dirty = state.streamKey === streamKey && state.dirty;
  const quantity = useMemo(
    () => quantityForReading(reading, displayUnit),
    [displayUnit, reading]
  );

  return {
    available,
    grams: reading?.grams ?? null,
    volumeMl: reading?.volumeMl ?? null,
    unit: reading?.unit ?? null,
    connected: reading?.connected ?? false,
    stable: reading?.stable ?? null,
    isRemoval: (reading?.grams ?? 0) < 0,
    isDirty: dirty,
    quantity,
    keep,
    reset,
    markDirty,
  };
}
