import { z } from 'zod';

export const scaleReadingSchema = z.object({
  grams: z.number().finite().nullable(),
  volumeMl: z.number().finite().nullable(),
  unit: z.string().nullable(),
  stable: z.boolean().nullable(),
  connected: z.boolean(),
  updatedAt: z.string().datetime(),
});

export const scaleStatusSchema = z.object({
  available: z.boolean(),
});

export type ScaleReading = z.infer<typeof scaleReadingSchema>;
export type ScaleStatus = z.infer<typeof scaleStatusSchema>;
