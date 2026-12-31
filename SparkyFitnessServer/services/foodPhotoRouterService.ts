import {
  asPortionMacros,
  hasUsableMacros,
  MATCH_PRESELECT_SCORE,
  roundedMacros,
  sumPortionMacros,
  type FoodPhotoEstimateItem,
  type FoodPhotoEstimateResponse,
  type FoodPhotoScaleContext,
} from '@workspace/shared';
import { log } from '../config/logging.js';
import {
  dispatchAiRequest,
  type ProviderConfig,
} from '../ai/providerDispatch.js';
import chatRepository from '../models/chatRepository.js';
import preferenceRepository from '../models/preferenceRepository.js';
import { resolveAiNetworkPolicy } from '../utils/outboundUrlPolicy.js';
import foodPhotoEstimationService, {
  resolveLanguageLabel,
  type EstimateFoodPhotoNutritionResult,
} from './foodPhotoEstimationService.js';
import { attachFoodMatches } from './foodPhotoMatchService.js';
import { estimateFoodPhotoByBarcode } from './foodPhotoBarcodeService.js';
import { estimateFromMealTemplate } from './mealTemplateGateService.js';
import { FOOD_PHOTO_FAST_ROUTE_SCHEMA } from './foodPhotoFastRouteSchema.js';

const FAST_ROUTE_TIMEOUT_MS = 30_000;

interface FastRouteItem {
  name: string;
  canonical_name: string;
  preparation: string;
  search_terms: string[];
  portion_description: string;
  share_percent: number;
}

interface FastRoutePayload {
  meal_summary: string;
  overall_confidence: 'high' | 'medium' | 'low';
  confidence_reason: string;
  items: FastRouteItem[];
}

export interface RoutedFoodPhotoInput {
  images: Array<{ base64: string; mimeType: string }>;
  userId: string;
  actorUserId: string;
  actorIsAdmin: boolean;
  description?: string;
  barcode?: string;
  scaleGrams?: number;
  weightSlot?: string;
  scaleContext?: FoodPhotoScaleContext;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseFastPayload(value: unknown): FastRoutePayload | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  if (
    typeof value.meal_summary !== 'string' ||
    // A plate the model is unsure about goes to the full estimate instead.
    !['high', 'medium'].includes(String(value.overall_confidence)) ||
    typeof value.confidence_reason !== 'string' ||
    value.items.length < 1 ||
    value.items.length > 4
  ) {
    return null;
  }
  const items: FastRouteItem[] = [];
  for (const rawItem of value.items) {
    if (
      !isRecord(rawItem) ||
      typeof rawItem.name !== 'string' ||
      typeof rawItem.canonical_name !== 'string' ||
      typeof rawItem.preparation !== 'string' ||
      typeof rawItem.portion_description !== 'string' ||
      typeof rawItem.share_percent !== 'number' ||
      !Number.isFinite(rawItem.share_percent) ||
      rawItem.share_percent <= 0 ||
      rawItem.share_percent > 100
    ) {
      return null;
    }
    items.push({
      name: rawItem.name.trim(),
      canonical_name: rawItem.canonical_name.trim(),
      preparation: rawItem.preparation.trim(),
      search_terms: Array.isArray(rawItem.search_terms)
        ? rawItem.search_terms
            .filter((term): term is string => typeof term === 'string')
            .map((term) => term.trim())
            .filter(Boolean)
            .slice(0, 3)
        : [],
      portion_description: rawItem.portion_description.trim(),
      share_percent: rawItem.share_percent,
    });
  }
  if (items.some((item) => !item.name || !item.canonical_name)) return null;
  return {
    meal_summary: value.meal_summary.trim() || 'Meal',
    overall_confidence:
      value.overall_confidence as FastRoutePayload['overall_confidence'],
    confidence_reason: value.confidence_reason.trim(),
    items,
  };
}

export function allocateScaleGrams(
  scaleGrams: number,
  shares: number[]
): number[] | null {
  if (
    !Number.isFinite(scaleGrams) ||
    scaleGrams < 0.01 ||
    shares.length === 0 ||
    shares.some((share) => !Number.isFinite(share) || share <= 0)
  ) {
    return null;
  }
  const totalShare = shares.reduce((total, share) => total + share, 0);
  if (!Number.isFinite(totalShare) || totalShare <= 0) return null;
  const amounts: number[] = [];
  let allocated = 0;
  for (let index = 0; index < shares.length - 1; index += 1) {
    const amount =
      Math.round((scaleGrams * shares[index]! * 100) / totalShare) / 100;
    amounts.push(amount);
    allocated += amount;
  }
  const lastAmount = Math.round((scaleGrams - allocated) * 100) / 100;
  if (lastAmount < 0.01 || amounts.some((amount) => amount < 0.01)) return null;
  amounts.push(lastAmount);
  return amounts;
}

async function estimateFastWithScale(
  input: RoutedFoodPhotoInput
): Promise<FoodPhotoEstimateResponse | null> {
  if (input.images.length === 0 || input.scaleGrams === undefined) return null;
  try {
    const selected = await chatRepository.getFastVisionAiServiceSetting(
      input.actorUserId
    );
    if (!selected) return null;
    const setting = await chatRepository.getAiServiceSettingForBackend(
      selected.id,
      input.actorUserId
    );
    if (!setting) return null;
    // The food database is searched in the person's language.
    const languageLabel = resolveLanguageLabel(
      (
        await preferenceRepository
          .getUserPreferences(input.userId)
          .catch(() => null)
      )?.language
    );
    const provider: ProviderConfig = {
      service_type: setting.service_type,
      request_timeout_seconds: setting.request_timeout_seconds ?? undefined,
      api_key: setting.api_key ?? undefined,
      model_name: setting.model_name ?? undefined,
      custom_url: setting.custom_url ?? undefined,
    };
    const result = await dispatchAiRequest({
      provider,
      networkPolicy: await resolveAiNetworkPolicy(setting, input.actorIsAdmin),
      prompt: [
        'Identify at most four distinct ingredients in the attached meal photo, and how each was prepared (raw, boiled, fried, baked).',
        'Do not estimate weights or nutrition: the meal was weighed on a scale. Return each ingredient’s relative share of the total edible weight.',
        'Give every ingredient 1-3 "search_terms": the queries a nutrient table would file this food under, in the state it was eaten ("rice cooked", not "rice"), most specific first. "canonical_name" is the generic food noun without preparation words.',
        `Write "meal_summary", "name", "canonical_name", "preparation", "portion_description" and "search_terms" in ${languageLabel}.`,
        'Shares must be positive percentages from 0 to 100. They do not need to sum to 100.',
        'If the plate is too ambiguous to divide reliably, do not guess; return a low-confidence response that will be rejected.',
        `User description: ${JSON.stringify(input.description ?? '')}`,
      ].join('\n\n'),
      images: input.images,
      jsonSchema: FOOD_PHOTO_FAST_ROUTE_SCHEMA,
      schemaName: 'food_photo_fast_route',
      maxTimeoutMs: FAST_ROUTE_TIMEOUT_MS,
      temperature: 0,
    });
    if (!result.ok) return null;
    const payload = parseFastPayload(result.json);
    if (!payload) return null;
    const grams = allocateScaleGrams(
      input.scaleGrams,
      payload.items.map((item) => item.share_percent)
    );
    if (!grams) return null;

    const initialItems: FoodPhotoEstimateItem[] = payload.items.map(
      (item, index) => ({
        name: item.name,
        canonical_name: item.canonical_name,
        estimated_grams: grams[index]!,
        portion_description: item.portion_description,
        preparation: item.preparation,
        search_terms: item.search_terms,
        calories_kcal: 0,
        protein_g: 0,
        carbs_g: 0,
        fat_g: 0,
        fiber_g: 0,
        sugar_g: 0,
        item_confidence: payload.overall_confidence,
        assumptions: [],
      })
    );
    const withMatches = await attachFoodMatches(input.userId, {
      meal_summary: payload.meal_summary,
      overall_confidence: payload.overall_confidence,
      confidence_reason: payload.confidence_reason,
      items: initialItems,
      totals: {
        calories_kcal: 0,
        protein_g: 0,
        carbs_g: 0,
        fat_g: 0,
        fiber_g: 0,
        sugar_g: 0,
        total_grams: input.scaleGrams,
      },
      user_weight_reconciliation: '',
      clarifying_questions: [],
    });
    if (
      withMatches.items.length !== payload.items.length ||
      withMatches.items.some((item) => {
        const match = item.match;
        return (
          !match ||
          !match.gram_convertible ||
          match.match_score < MATCH_PRESELECT_SCORE ||
          !hasUsableMacros(match.scaled)
        );
      })
    ) {
      return null;
    }

    const items = withMatches.items.map((item) => ({
      ...item,
      ...roundedMacros(asPortionMacros(item.match!.scaled!)),
      preselect_match: true,
    }));
    const summed = sumPortionMacros(
      items.map((item) => ({ macros: asPortionMacros(item) }))
    );
    return {
      ...withMatches,
      items,
      totals: {
        ...roundedMacros(summed),
        total_grams: Math.round(input.scaleGrams * 100) / 100,
      },
      route: 'fast_with_scale',
    };
  } catch (error) {
    log(
      'warn',
      '[Food photo] Fast scale route failed; using the strong estimate.',
      error
    );
    return null;
  }
}

export async function estimateFoodPhotoWithRouting(
  input: RoutedFoodPhotoInput
): Promise<EstimateFoodPhotoNutritionResult> {
  if (input.images.length > 0 && input.barcode) {
    try {
      const barcodeEstimate = await estimateFoodPhotoByBarcode({
        barcode: input.barcode,
        userId: input.userId,
        actorUserId: input.actorUserId,
        scaleGrams: input.scaleGrams,
      });
      if (barcodeEstimate) return { success: true, estimate: barcodeEstimate };
    } catch (error) {
      log(
        'warn',
        '[Food photo] Barcode shortcut failed; continuing with meal matching.',
        error
      );
    }
  }

  const templateEstimate = await estimateFromMealTemplate({
    images: input.images,
    userId: input.userId,
    actorUserId: input.actorUserId,
    actorIsAdmin: input.actorIsAdmin,
    description: input.description,
    scaleGrams: input.scaleGrams,
  });
  if (templateEstimate) return { success: true, estimate: templateEstimate };

  const fastEstimate = await estimateFastWithScale(input);
  if (fastEstimate) return { success: true, estimate: fastEstimate };

  const strongEstimate =
    await foodPhotoEstimationService.estimateFoodPhotoNutrition({
      userId: input.userId,
      actorIsAdmin: input.actorIsAdmin,
      images: input.images,
      description: input.description,
      weightSlot: input.weightSlot,
      scaleContext: input.scaleContext,
    });
  return strongEstimate.success
    ? {
        success: true,
        estimate: { ...strongEstimate.estimate, route: 'strong_estimate' },
      }
    : strongEstimate;
}
