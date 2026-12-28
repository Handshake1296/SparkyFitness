import {
  scaleReadingSchema,
  scaleStatusSchema,
  type ScaleReading,
  type ScaleStatus,
} from '@workspace/shared';
import { apiFetch } from './apiClient';

/** Whether the server has a Home Assistant scale configured (self only). */
export const fetchScaleStatus = async (): Promise<ScaleStatus> =>
  scaleStatusSchema.parse(
    await apiFetch<unknown>({
      endpoint: '/api/v2/scale/status',
      serviceName: 'Scale API',
      operation: 'fetch scale status',
    })
  );

/** The scale's latest reading, as the server last heard it. */
export const fetchScaleReading = async (
  signal?: AbortSignal
): Promise<ScaleReading> =>
  scaleReadingSchema.parse(
    await apiFetch<unknown>({
      endpoint: '/api/v2/scale/current',
      serviceName: 'Scale API',
      operation: 'fetch scale reading',
      timeoutMs: 5000,
      signal,
    })
  );
