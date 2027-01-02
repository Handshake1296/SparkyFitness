import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  dispatchAiRequest,
  dispatchOpenRouterDecision,
  getGateSetting,
  getBackendSetting,
  getTopMeals,
  getRecentMeals,
  getMeals,
  getMealById,
  getOwnFoodsByUsage,
} = vi.hoisted(() => ({
  dispatchAiRequest: vi.fn(),
  dispatchOpenRouterDecision: vi.fn(),
  getGateSetting: vi.fn(),
  getBackendSetting: vi.fn(),
  getTopMeals: vi.fn(),
  getRecentMeals: vi.fn(),
  getMeals: vi.fn(),
  getMealById: vi.fn(),
  getOwnFoodsByUsage: vi.fn(),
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
    getMeals,
    getMealById,
  },
}));
vi.mock('../models/food.js', () => ({
  getOwnFoodsByUsage,
  findFoodMatchCandidates: vi.fn(),
}));
vi.mock('../services/foodProviderLookupService.js', () => ({}));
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
    getMeals.mockResolvedValue([]);
    getMealById.mockResolvedValue(candidateMeal);
    getOwnFoodsByUsage.mockResolvedValue([]);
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

  it('accepts a confident candidate, keeps the default wait short, and scales a weighed portion', async () => {
    const estimate = await estimateFromMealTemplate({
      ...input,
      scaleGrams: 250,
    });

    expect(dispatchAiRequest).toHaveBeenCalledWith(
      expect.objectContaining({ defaultTimeoutMs: 10_000 })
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
          match: {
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
            match: {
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
      match: { type: 'choice', choice: 'none', probabilities: { none: 0.99 } },
      modified: { type: 'noul', noul: 0 },
    },
    {
      match: { type: 'choice', choice: 'meal_0' },
      modified: { type: 'noul', noul: 0 },
    },
    {
      match: {
        type: 'choice',
        choice: 'meal_0',
        probabilities: { meal_0: 0.95, none: 0.05 },
      },
      modified: { type: 'noul', noul: 0.4 },
    },
    {
      match: {
        type: 'choice',
        choice: 'meal_0',
        probabilities: { meal_0: 1.5 },
      },
      modified: { type: 'noul', noul: 0 },
    },
    {
      match: {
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

  it('compares with saved meals that were never logged', async () => {
    getTopMeals.mockResolvedValue([]);
    getRecentMeals.mockResolvedValue([]);
    getMeals.mockResolvedValue([candidateMeal]);

    const estimate = await estimateFromMealTemplate(input);

    expect(getMeals).toHaveBeenCalledWith('profile-1', 'mine');
    expect(estimate?.matched_meal?.meal_id).toBe(mealId);
  });

  describe('with a decision model and the whole library', () => {
    const skyr = {
      food_id: '33333333-3333-4333-8333-333333333333',
      variant_id: '44444444-4444-4444-8444-444444444444',
      food_name: 'Skyr',
      brand: 'Arla',
      user_id: 'profile-1',
      serving_size: '100',
      serving_unit: 'g',
      calories: '60',
      protein: '11',
      carbs: '4',
      fat: '0.2',
      last_used: null,
    };
    const weighed = { ...input, scaleGrams: 250 };
    const answerWith = (answers: Record<string, unknown>) =>
      dispatchOpenRouterDecision.mockImplementation(
        async ({
          questions,
        }: {
          questions: { match: { criteria: Record<string, string> } };
        }) => {
          const { choice = 'food_0', p = 0.95, ...rest } = answers;
          const keys = Object.keys(questions.match.criteria);
          return {
            ok: true,
            json: {
              answers: {
                match: {
                  type: 'choice',
                  choice,
                  probabilities: Object.fromEntries(
                    keys.map((key) => [key, key === choice ? p : 0])
                  ),
                },
                modified: { type: 'noul', noul: 0.01 },
                ...rest,
              },
            },
          };
        }
      );
    const criteria = () =>
      dispatchOpenRouterDecision.mock.calls[0]?.[0].questions.match
        .criteria as Record<string, string>;

    beforeEach(() => {
      getBackendSetting.mockResolvedValue({
        service_type: 'openrouter',
        model_type: 'decision',
        model_name: 'cloudflare/clef-2',
        api_key: 'test-key',
      });
      getOwnFoodsByUsage.mockResolvedValue([skyr]);
    });

    it('gives a single weighed food its stored nutrition', async () => {
      answerWith({ single_food: { type: 'noul', noul: 0.9 } });

      const estimate = await estimateFromMealTemplate(weighed);

      expect(criteria()).toMatchObject({
        meal_0: expect.stringContaining('Chicken and rice'),
        food_0: 'Single food: Skyr (Arla)',
      });
      expect(estimate?.matched_meal).toBeUndefined();
      expect(estimate?.route).toBe('fast_with_scale');
      expect(estimate?.totals).toMatchObject({
        total_grams: 250,
        calories_kcal: 150,
      });
      expect(estimate?.items).toHaveLength(1);
      expect(estimate?.items[0]).toMatchObject({
        name: 'Skyr',
        preselect_match: true,
        match: { food_id: skyr.food_id, is_own_food: true },
      });
    });

    it.each([
      ['the plate may hold more', { single_food: { type: 'noul', noul: 0.5 } }],
      ['that was not answered', {}],
      [
        'the food is uncertain',
        { p: 0.6, single_food: { type: 'noul', noul: 1 } },
      ],
      ['nothing matches', { choice: 'none' }],
    ])('does not use a food when %s', async (_label, answers) => {
      answerWith(answers);

      await expect(estimateFromMealTemplate(weighed)).resolves.toBeNull();
    });

    it('offers no foods without a weight, and none that grams cannot scale', async () => {
      answerWith({ choice: 'none' });
      await estimateFromMealTemplate(input);
      expect(getOwnFoodsByUsage).not.toHaveBeenCalled();
      expect(
        dispatchOpenRouterDecision.mock.calls[0]?.[0].questions.single_food
      ).toBeUndefined();

      dispatchOpenRouterDecision.mockClear();
      getOwnFoodsByUsage.mockResolvedValue([{ ...skyr, serving_unit: 'cup' }]);
      await estimateFromMealTemplate(weighed);
      expect(Object.keys(criteria())).toEqual(['none', 'meal_0']);
    });

    it('lists look-alike entries once and stays within 255 options', async () => {
      answerWith({ choice: 'none' });
      getOwnFoodsByUsage.mockResolvedValue([
        skyr,
        { ...skyr, food_name: 'SKYR' },
        ...Array.from({ length: 300 }, (_, index) => ({
          ...skyr,
          food_name: `Food ${index}`,
        })),
      ]);

      await estimateFromMealTemplate(weighed);

      const options = criteria();
      expect(Object.keys(options)).toHaveLength(255);
      expect(options.food_0).toBe('Single food: Skyr (Arla)');
      expect(options.food_1).toBeUndefined();
    });
  });
});
