import { beforeEach, describe, expect, it, vi } from 'vitest';

const { lookupBarcode } = vi.hoisted(() => ({
  lookupBarcode: vi.fn(),
}));

vi.mock('../services/foodCoreService.js', () => ({ lookupBarcode }));

import { estimateFoodPhotoByBarcode } from '../services/foodPhotoBarcodeService.js';

const savedFood = {
  id: '11111111-1111-4111-8111-111111111111',
  user_id: 'profile-1',
  name: 'Oats',
  brand: null,
  default_variant: {
    id: '22222222-2222-4222-8222-222222222222',
    serving_size: 100,
    serving_unit: 'g',
    calories: 380,
    protein: 13,
    carbs: 68,
    fat: 7,
    dietary_fiber: 10,
    sugars: 1,
  },
};

describe('estimateFoodPhotoByBarcode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses the saved barcode food and its standard gram serving', async () => {
    lookupBarcode.mockResolvedValue({ source: 'local', food: savedFood });

    const estimate = await estimateFoodPhotoByBarcode({
      barcode: '0123456789012',
      userId: 'profile-1',
      actorUserId: 'actor-1',
    });

    expect(lookupBarcode).toHaveBeenCalledWith(
      '0123456789012',
      'profile-1',
      undefined,
      'actor-1'
    );
    expect(estimate?.route).toBe('barcode');
    expect(estimate?.items[0]?.estimated_grams).toBe(100);
    expect(estimate?.items[0]?.preselect_match).toBe(true);
    expect(estimate?.totals.calories_kcal).toBe(380);
  });

  it('scales verified barcode nutrition to an explicit scale weight', async () => {
    lookupBarcode.mockResolvedValue({ source: 'local', food: savedFood });

    const estimate = await estimateFoodPhotoByBarcode({
      barcode: '0123456789012',
      userId: 'profile-1',
      actorUserId: 'actor-1',
      scaleGrams: 250,
    });

    expect(estimate?.items[0]?.estimated_grams).toBe(250);
    expect(estimate?.items[0]?.calories_kcal).toBe(950);
    expect(estimate?.totals.total_grams).toBe(250);
  });

  it('falls through when the food is missing or its serving cannot convert to grams', async () => {
    lookupBarcode.mockResolvedValueOnce({ source: 'not_found', food: null });
    expect(
      await estimateFoodPhotoByBarcode({
        barcode: '0123456789012',
        userId: 'profile-1',
        actorUserId: 'actor-1',
      })
    ).toBeNull();

    lookupBarcode.mockResolvedValueOnce({
      source: 'local',
      food: {
        ...savedFood,
        default_variant: {
          ...savedFood.default_variant,
          serving_size: 1,
          serving_unit: 'portion',
        },
      },
    });
    expect(
      await estimateFoodPhotoByBarcode({
        barcode: '0123456789012',
        userId: 'profile-1',
        actorUserId: 'actor-1',
      })
    ).toBeNull();
  });
});
