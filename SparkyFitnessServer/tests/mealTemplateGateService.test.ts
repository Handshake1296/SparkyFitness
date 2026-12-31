import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  dispatchAiRequest,
  dispatchOpenRouterDecision,
  getGateSetting,
  getBackendSetting,
  getTopMeals,
  getRecentMeals,
  getMealById,
} = vi.hoisted(() => ({
  dispatchAiRequest: vi.fn(),
  dispatchOpenRouterDecision: vi.fn(),
  getGateSetting: vi.fn(),
  getBackendSetting: vi.fn(),
  getTopMeals: vi.fn(),
  getRecentMeals: vi.fn(),
  getMealById: vi.fn(),
}));

vi.mock('../ai/providerDispatch.js', () => ({
  dispatchAiRequest,
  dispatchOpenRouterDecision,
}));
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

  it('uses the decisions API for a confident unchanged meal', async () => {
    getBackendSetting.mockResolvedValue({
      service_type: 'openrouter',
      model_type: 'decision',
      model_name: 'cloudflare/clef-2',
      api_key: 'test-key',
    });
    dispatchOpenRouterDecision.mockResolvedValue({
      ok: true,
      json: {
        answers: {
          meal: {
            type: 'choice',
            choice: 'meal_0',
            probabilities: { meal_0: 0.95, none: 0.05 },
          },
          modified: { type: 'noul', noul: 0.02 },
        },
      },
    });
    expect((await estimateFromMealTemplate(input))?.matched_meal?.meal_id).toBe(
      mealId
    );
    expect(dispatchOpenRouterDecision).toHaveBeenCalledWith(
      expect.objectContaining({ images: input.images })
    );
    expect(dispatchAiRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['half', 0.9, 0.5, 65],
    ['large', 0.9, 1.5, 195],
    // An unsure portion answer is read as one serving.
    ['large', 0.5, 1, 130],
  ])(
    'applies a decision portion of %s at probability %d when nothing was weighed',
    async (choice, probability, factor, calories) => {
      getBackendSetting.mockResolvedValue({
        service_type: 'openrouter',
        model_type: 'decision',
        model_name: 'cloudflare/clef-2',
        api_key: 'test-key',
      });
      dispatchOpenRouterDecision.mockResolvedValue({
        ok: true,
        json: {
          answers: {
            meal: {
              type: 'choice',
              choice: 'meal_0',
              probabilities: { meal_0: 0.95, none: 0.05 },
            },
            modified: { type: 'noul', noul: 0.02 },
            portion: {
              type: 'choice',
              choice,
              probabilities: { [choice]: probability },
            },
          },
        },
      });

      const estimate = await estimateFromMealTemplate(input);

      expect(
        dispatchOpenRouterDecision.mock.calls[0]?.[0].questions.portion
      ).toBeDefined();
      expect(estimate?.matched_meal).toMatchObject({
        suggested_quantity: factor,
        portion_factor: factor,
      });
      expect(estimate?.totals.calories_kcal).toBe(calories);
    }
  );

  it('takes the portion from a conversation model, and the weight instead when there is one', async () => {
    dispatchAiRequest.mockResolvedValue({
      ok: true,
      text: '',
      json: {
        meal_id: mealId,
        confidence: 0.95,
        has_modification: false,
        portion: 'half',
      },
    });

    const byEye = await estimateFromMealTemplate(input);
    const weighed = await estimateFromMealTemplate({
      ...input,
      scaleGrams: 250,
    });

    expect(byEye?.matched_meal?.suggested_quantity).toBe(0.5);
    expect(byEye?.totals.total_grams).toBe(50);
    expect(weighed?.matched_meal?.suggested_quantity).toBe(2.5);
    expect(weighed?.matched_meal?.portion_factor).toBeUndefined();
  });

  it.each([
    {
      meal: { type: 'choice', choice: 'none', probabilities: { none: 0.99 } },
      modified: { type: 'noul', noul: 0 },
    },
    {
      meal: { type: 'choice', choice: 'meal_0' },
      modified: { type: 'noul', noul: 0 },
    },
    {
      meal: {
        type: 'choice',
        choice: 'meal_0',
        probabilities: { meal_0: 0.95, none: 0.05 },
      },
      modified: { type: 'noul', noul: 0.4 },
    },
    {
      meal: {
        type: 'choice',
        choice: 'meal_0',
        probabilities: { meal_0: 1.5 },
      },
      modified: { type: 'noul', noul: 0 },
    },
    {
      meal: {
        type: 'choice',
        choice: 'meal_0',
        probabilities: { meal_0: '0.95' },
      },
      modified: { type: 'noul', noul: 0 },
    },
  ])('falls back on uncertain or invalid decisions', async (answers) => {
    getBackendSetting.mockResolvedValue({
      service_type: 'openrouter',
      model_type: 'decision',
    });
    dispatchOpenRouterDecision.mockResolvedValue({
      ok: true,
      json: { answers },
    });
    await expect(estimateFromMealTemplate(input)).resolves.toBeNull();
    expect(getMealById).not.toHaveBeenCalled();
  });
});
