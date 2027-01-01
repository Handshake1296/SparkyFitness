import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';

const {
  dispatchAiRequest,
  getFastSetting,
  getBackendSetting,
  attachFoodMatches,
  estimateBarcode,
  estimateTemplate,
  estimateStrong,
} = vi.hoisted(() => ({
  dispatchAiRequest: vi.fn(),
  getFastSetting: vi.fn(),
  getBackendSetting: vi.fn(),
  attachFoodMatches: vi.fn(),
  estimateBarcode: vi.fn(),
  estimateTemplate: vi.fn(),
  estimateStrong: vi.fn(),
}));

vi.mock('../ai/providerDispatch.js', () => ({ dispatchAiRequest }));
vi.mock('../models/chatRepository.js', () => ({
  default: {
    getFastVisionAiServiceSetting: getFastSetting,
    getAiServiceSettingForBackend: getBackendSetting,
  },
}));
vi.mock('../services/foodPhotoMatchService.js', () => ({ attachFoodMatches }));
vi.mock('../services/foodPhotoBarcodeService.js', () => ({
  estimateFoodPhotoByBarcode: estimateBarcode,
}));
vi.mock('../services/mealTemplateGateService.js', () => ({
  estimateFromMealTemplate: estimateTemplate,
}));
vi.mock('../services/foodPhotoEstimationService.js', () => ({
  default: { estimateFoodPhotoNutrition: estimateStrong },
  resolveLanguageLabel: () => 'German (de)',
  titleCaseItemNames: <T>(estimate: T) => estimate,
}));
vi.mock('../models/preferenceRepository.js', () => ({
  default: {
    getUserPreferences: vi.fn().mockResolvedValue({ language: 'de' }),
  },
}));
vi.mock('../utils/outboundUrlPolicy.js', () => ({
  resolveAiNetworkPolicy: vi.fn().mockResolvedValue({}),
}));
vi.mock('../config/logging.js', () => ({ log: vi.fn() }));

import {
  allocateScaleGrams,
  estimateFoodPhotoWithRouting,
} from '../services/foodPhotoRouterService.js';
import { shutdownTelemetry, startTelemetry } from '../config/telemetrySdk.js';

const spanExporter = new InMemorySpanExporter();
startTelemetry({ spanExporter });

const input = {
  images: [{ base64: 'aW1hZ2U=', mimeType: 'image/jpeg' }],
  userId: 'profile-1',
  actorUserId: 'actor-1',
  actorIsAdmin: false,
  scaleGrams: 300,
};
// The fast model's own typical values per 100 g.
const reserve = {
  calories_kcal: 130,
  protein_g: 3,
  carbs_g: 28,
  fat_g: 0.3,
  fiber_g: 0.4,
  sugar_g: 0.1,
};
const macroSet = {
  calories_kcal: 100,
  protein_g: 10,
  carbs_g: 20,
  fat_g: 2,
  fiber_g: 3,
  sugar_g: 4,
};

describe('food photo router', () => {
  afterAll(() => shutdownTelemetry());

  beforeEach(() => {
    vi.clearAllMocks();
    spanExporter.reset();
    estimateBarcode.mockResolvedValue(null);
    estimateTemplate.mockResolvedValue(null);
    getFastSetting.mockResolvedValue({ id: 'fast-setting' });
    getBackendSetting.mockResolvedValue({
      service_type: 'openai',
      api_key: 'test-key',
      model_name: 'fast-vision',
    });
    dispatchAiRequest.mockResolvedValue({
      ok: true,
      text: '',
      json: {
        meal_summary: 'Rice bowl',
        overall_confidence: 'high',
        confidence_reason: '',
        items: [
          {
            name: 'Rice',
            canonical_name: 'rice',
            preparation: 'cooked',
            search_terms: ['Reis gekocht'],
            portion_description: 'half the bowl',
            share_percent: 50,
            per_100g: reserve,
          },
          {
            name: 'Chicken',
            canonical_name: 'chicken',
            preparation: 'grilled',
            search_terms: ['Hähnchenbrust gegrillt'],
            portion_description: 'half the bowl',
            share_percent: 50,
            per_100g: reserve,
          },
        ],
      },
    });
    attachFoodMatches.mockImplementation(
      async (
        _userId: string,
        estimate: { items: Array<Record<string, unknown>> }
      ) => ({
        ...estimate,
        items: estimate.items.map((item) => ({
          ...item,
          match: {
            food_name: item.name,
            brand: null,
            serving_size: 100,
            serving_unit: 'g',
            match_score: 1,
            match_source: 'exact_name',
            is_own_food: true,
            gram_convertible: true,
            scaled: macroSet,
          },
        })),
      })
    );
    estimateStrong.mockResolvedValue({
      success: true,
      estimate: {
        meal_summary: 'Strong estimate',
        overall_confidence: 'medium',
        confidence_reason: '',
        items: [],
        totals: { ...macroSet, total_grams: 0 },
        user_weight_reconciliation: '',
        clarifying_questions: [],
      },
    });
  });

  it('allocates the exact measured total with a rounded remainder', () => {
    const allocation = allocateScaleGrams(101, [1, 1, 1]);

    expect(allocation).toEqual([33.67, 33.67, 33.66]);
    expect(allocation?.reduce((total, grams) => total + grams, 0)).toBe(101);
    expect(allocateScaleGrams(0.01, [1, 1])).toBeNull();
  });

  it('returns a barcode match before gate or vision work', async () => {
    const barcodeEstimate = {
      meal_summary: 'Oats',
      route: 'barcode',
    };
    estimateBarcode.mockResolvedValue(barcodeEstimate);

    const result = await estimateFoodPhotoWithRouting({
      ...input,
      barcode: '0123456789012',
    });

    expect(result).toEqual({ success: true, estimate: barcodeEstimate });
    expect(estimateTemplate).not.toHaveBeenCalled();
    expect(dispatchAiRequest).not.toHaveBeenCalled();
  });

  it('returns a template match before trying the fast vision route', async () => {
    const templateEstimate = {
      meal_summary: 'My meal',
      route: 'template',
    };
    estimateTemplate.mockResolvedValue(templateEstimate);

    const result = await estimateFoodPhotoWithRouting(input);

    expect(result).toEqual({ success: true, estimate: templateEstimate });
    expect(dispatchAiRequest).not.toHaveBeenCalled();
  });

  it('uses verified matched nutrition and exact scale grams on the fast route', async () => {
    const result = await estimateFoodPhotoWithRouting(input);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.estimate.route).toBe('fast_with_scale');
    expect(result.estimate.items.map((item) => item.estimated_grams)).toEqual([
      150, 150,
    ]);
    expect(result.estimate.items[0]?.calories_kcal).toBe(100);
    expect(result.estimate.totals.total_grams).toBe(300);
    // The model's database queries reach the matcher.
    expect(attachFoodMatches.mock.calls[0]?.[1].items[0].search_terms).toEqual([
      'Reis gekocht',
    ]);
    expect(dispatchAiRequest.mock.calls[0]?.[0].prompt).toContain(
      'German (de)'
    );
  });

  it('leaves a plate the fast model is unsure about to the strong estimator', async () => {
    const fast = await dispatchAiRequest();
    dispatchAiRequest.mockResolvedValue({
      ...fast,
      json: { ...fast.json, overall_confidence: 'low' },
    });

    const result = await estimateFoodPhotoWithRouting(input);

    expect(attachFoodMatches).not.toHaveBeenCalled();
    expect(result.success && result.estimate.route).toBe('strong_estimate');
  });

  it('keeps the weighed grams and estimates only what the database does not know', async () => {
    // A provider hit always scores 1; the matcher's name check left it
    // unselected, as it would in the regular estimate.
    attachFoodMatches.mockImplementationOnce(
      async (
        _userId: string,
        estimate: { items: Array<Record<string, unknown>> }
      ) => ({
        ...estimate,
        items: estimate.items.map((item) => ({
          ...item,
          match: {
            provider_type: 'openfoodfacts',
            food_name: 'Rice Krispies Bar',
            brand: null,
            serving_size: 100,
            serving_unit: 'g',
            match_score: 1,
            match_source: 'provider',
            is_own_food: false,
            gram_convertible: true,
            scaled: macroSet,
          },
          preselect_match: false,
        })),
      })
    );

    const result = await estimateFoodPhotoWithRouting(input);

    expect(estimateStrong).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.estimate.route).toBe('fast_with_scale');
    const [rice] = result.estimate.items;
    // 150 g at the model's 130 kcal per 100 g, not the lookalike's numbers.
    expect(rice).toMatchObject({
      estimated_grams: 150,
      calories_kcal: 195,
      preselect_match: false,
      item_confidence: 'low',
    });
    expect(rice?.match?.food_name).toBe('Rice Krispies Bar');
    expect(result.estimate.totals).toMatchObject({
      calories_kcal: 390,
      total_grams: 300,
    });
  });

  it('traces every route it tried and which ingredients were estimated', async () => {
    attachFoodMatches.mockImplementationOnce(
      async (
        _userId: string,
        estimate: { items: Array<Record<string, unknown>> }
      ) => estimate
    );

    await estimateFoodPhotoWithRouting(input);

    const spans = spanExporter.getFinishedSpans();
    const byName = (name: string) => spans.find((span) => span.name === name);
    const root = byName('food_photo.estimate');
    const fast = byName('food_photo.fast_scale');
    expect(root?.attributes).toMatchObject({
      'food_photo.route': 'fast_with_scale',
      'food_photo.weight_grams': 300,
    });
    expect(fast?.attributes).toMatchObject({
      'food_photo.fast.outcome': 'used',
      'food_photo.fast.estimated_count': 2,
      'food_photo.fast.estimated': 'Rice: no_match; Chicken: no_match',
    });
    // One trace: each route is a child of the estimate.
    for (const name of ['food_photo.template_gate', 'food_photo.fast_scale']) {
      expect(byName(name)?.parentSpanContext?.spanId).toBe(
        root?.spanContext().spanId
      );
    }
  });

  it('falls back to the strong estimator when an unmatched ingredient has no usable reserve values', async () => {
    const fast = await dispatchAiRequest();
    dispatchAiRequest.mockResolvedValue({
      ...fast,
      json: {
        ...fast.json,
        items: fast.json.items.map((item: object) => ({
          ...item,
          per_100g: {
            ...reserve,
            calories_kcal: 0,
            protein_g: 0,
            carbs_g: 0,
            fat_g: 0,
            fiber_g: 0,
            sugar_g: 0,
          },
        })),
      },
    });
    attachFoodMatches.mockImplementationOnce(
      async (
        _userId: string,
        estimate: { items: Array<Record<string, unknown>> }
      ) => estimate
    );

    const result = await estimateFoodPhotoWithRouting(input);

    expect(result.success).toBe(true);
    expect(estimateStrong).toHaveBeenCalledOnce();
    if (result.success) {
      expect(result.estimate.route).toBe('strong_estimate');
    }
  });
});
