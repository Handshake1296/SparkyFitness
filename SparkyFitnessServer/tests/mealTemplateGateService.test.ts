import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  dispatchAiRequest,
  getGateSetting,
  getBackendSetting,
  getTopMeals,
  getRecentMeals,
  getMealById,
} = vi.hoisted(() => ({
  dispatchAiRequest: vi.fn(),
  getGateSetting: vi.fn(),
  getBackendSetting: vi.fn(),
  getTopMeals: vi.fn(),
  getRecentMeals: vi.fn(),
  getMealById: vi.fn(),
}));

vi.mock('../ai/providerDispatch.js', () => ({ dispatchAiRequest }));
vi.mock('../models/chatRepository.js', () => ({
  default: {
    getGateAiServiceSetting: getGateSetting,
    getAiServiceSettingForBackend: getBackendSetting,
  },
}));
vi.mock('../models/mealRepository.js', () => ({
  default: {
    getTopMeals,
    getRecentMeals,
    getMealById,
  },
}));
vi.mock('../utils/outboundUrlPolicy.js', () => ({
  resolveAiNetworkPolicy: vi.fn().mockResolvedValue({}),
}));
vi.mock('../config/logging.js', () => ({ log: vi.fn() }));

import { estimateFromMealTemplate } from '../services/mealTemplateGateService.js';

const mealId = '11111111-1111-4111-8111-111111111111';
const candidateMeal = {
  id: mealId,
  user_id: 'profile-1',
  name: 'Chicken and rice',
  description: '',
  tags: [],
  serving_size: 1,
  serving_unit: 'serving',
  total_servings: 1,
  foods: [
    {
      food_name: 'Rice',
      quantity: 100,
      unit: 'g',
      serving_size: 100,
      serving_unit: 'g',
      calories: 130,
      protein: 2.7,
      carbs: 28,
      fat: 0.3,
      dietary_fiber: 0.4,
      sugars: 0.1,
    },
  ],
};
const input = {
  images: [{ base64: 'aW1hZ2U=', mimeType: 'image/jpeg' }],
  userId: 'profile-1',
  actorUserId: 'actor-1',
  actorIsAdmin: false,
};

describe('estimateFromMealTemplate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getGateSetting.mockResolvedValue({ id: 'ai-setting-1' });
    getBackendSetting.mockResolvedValue({
      service_type: 'openai',
      model_name: 'vision-model',
      api_key: 'test-key',
    });
    getTopMeals.mockResolvedValue([candidateMeal]);
    getRecentMeals.mockResolvedValue([candidateMeal]);
    getMealById.mockResolvedValue(candidateMeal);
    dispatchAiRequest.mockResolvedValue({
      ok: true,
      text: '',
      json: {
        meal_id: mealId,
        confidence: 0.9,
        has_modification: false,
      },
    });
  });

  it('accepts a confident candidate, caps the gate call, and scales a weighed portion', async () => {
    const estimate = await estimateFromMealTemplate({
      ...input,
      scaleGrams: 250,
    });

    expect(dispatchAiRequest).toHaveBeenCalledWith(
      expect.objectContaining({ maxTimeoutMs: 10_000 })
    );
    expect(estimate?.route).toBe('template');
    expect(estimate?.matched_meal).toEqual({
      meal_id: mealId,
      meal_name: 'Chicken and rice',
      suggested_quantity: 2.5,
      suggested_unit: 'serving',
    });
    expect(estimate?.totals.total_grams).toBe(250);
    expect(estimate?.items[0]?.estimated_grams).toBe(250);
    expect(estimate?.items[0]?.calories_kcal).toBe(325);
  });

  it.each([
    ['below threshold', { confidence: 0.89 }],
    ['a modification', { has_modification: true }],
    [
      'an unknown candidate',
      { meal_id: '22222222-2222-4222-8222-222222222222' },
    ],
  ])('falls back for %s', async (_label, override) => {
    dispatchAiRequest.mockResolvedValue({
      ok: true,
      text: '',
      json: {
        meal_id: mealId,
        confidence: 0.9,
        has_modification: false,
        ...override,
      },
    });
    await expect(estimateFromMealTemplate(input)).resolves.toBeNull();
    expect(getMealById).not.toHaveBeenCalled();
  });

  it('does not dispatch when no gate service is selected', async () => {
    getGateSetting.mockResolvedValue(null);

    await expect(estimateFromMealTemplate(input)).resolves.toBeNull();
    expect(dispatchAiRequest).not.toHaveBeenCalled();
  });

  it('falls back if the selected candidate is no longer visible through RLS', async () => {
    getMealById.mockResolvedValue(null);

    await expect(estimateFromMealTemplate(input)).resolves.toBeNull();
  });

  it('falls back on provider errors instead of failing photo estimation', async () => {
    dispatchAiRequest.mockResolvedValue({
      ok: false,
      category: 'timeout',
      detail: 'request timed out',
    });

    await expect(estimateFromMealTemplate(input)).resolves.toBeNull();
  });
});
