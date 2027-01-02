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
  addSpanEvent,
  annotateSpan,
  failSpan,
  withSpan,
} from '../config/telemetry.js';
import {
  dispatchAiRequest,
  type ProviderConfig,
} from '../ai/providerDispatch.js';
import chatRepository from '../models/chatRepository.js';
import preferenceRepository from '../models/preferenceRepository.js';
import { resolveAiNetworkPolicy } from '../utils/outboundUrlPolicy.js';
import foodPhotoEstimationService, {
  resolveLanguageLabel,
  titleCaseItemNames,
  type EstimateFoodPhotoNutritionResult,
} from './foodPhotoEstimationService.js';
import { attachFoodMatches } from './foodPhotoMatchService.js';
import { estimateFoodPhotoByBarcode } from './foodPhotoBarcodeService.js';
import { estimateFromMealTemplate } from './mealTemplateGateService.js';
import { FOOD_PHOTO_FAST_ROUTE_SCHEMA } from './foodPhotoFastRouteSchema.js';

/** Used when the service has no request timeout of its own. */
const FAST_ROUTE_DEFAULT_TIMEOUT_MS = 30_000;
const PER_100G_KEYS = [
  'calories_kcal',
  'protein_g',
  'carbs_g',
  'fat_g',
  'fiber_g',
  'sugar_g',
] as const;
type Per100g = Record<(typeof PER_100G_KEYS)[number], number>;
/** Shown with an ingredient whose nutrition no stored food stands behind. */
const ESTIMATED_NUTRITION_NOTE =
  'Not found in the food database. Nutrition is an estimate.';

interface FastRouteItem {
  name: string;
  canonical_name: string;
  preparation: string;
  search_terms: string[];
  portion_description: string;
  share_percent: number;
  /**
   * The model's own typical values, used only for an ingredient the food
   * database does not know. Null when it gave none that can be used.
   */
  per_100g: Per100g | null;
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

function parsePer100g(value: unknown): Per100g | null {
  if (!isRecord(value)) return null;
  const parsed = {} as Per100g;
  for (const key of PER_100G_KEYS) {
    const amount = value[key];
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      return null;
    }
    parsed[key] = amount;
  }
  return hasUsableMacros(parsed) ? parsed : null;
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
      per_100g: parsePer100g(rawItem.per_100g),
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

/**
 * Why an ingredient's database match cannot supply its nutrition, or null
 * when it can: the match must be one the regular estimate would also apply
 * by itself.
 */
function matchRejection(item: FoodPhotoEstimateItem): string | null {
  const match = item.match;
  if (!match) return 'no_match';
  if (!match.gram_convertible) return 'not_gram_convertible';
  if (!hasUsableMacros(match.scaled)) return 'no_nutrition';
  // A provider hit always scores 1. Only the matcher's name check, which
  // decides `preselect_match`, says it is this food and not a lookalike.
  if (match.match_source === 'provider') {
    return item.preselect_match ? null : 'provider_name_mismatch';
  }
  return match.match_score >= MATCH_PRESELECT_SCORE ? null : 'low_score';
}

/** Says on the trace and in the log why the weighed fast route was not used. */
function fastRouteSkipped(outcome: string, detail?: string): null {
  annotateSpan({
    'food_photo.fast.outcome': outcome,
    ...(detail ? { 'food_photo.fast.detail': detail } : {}),
  });
  log(
    'info',
    `[Food photo] Fast scale route not used: ${outcome}${detail ? ` (${detail})` : ''}.`
  );
  return null;
}

async function estimateFastWithScale(
  input: RoutedFoodPhotoInput
): Promise<FoodPhotoEstimateResponse | null> {
  if (input.images.length === 0) return fastRouteSkipped('no_image');
  if (input.scaleGrams === undefined) return fastRouteSkipped('no_weight');
  try {
    const selected = await chatRepository.getFastVisionAiServiceSetting(
      input.actorUserId
    );
    if (!selected) return fastRouteSkipped('no_fast_vision_model');
    const setting = await chatRepository.getAiServiceSettingForBackend(
      selected.id,
      input.actorUserId
    );
    if (!setting) return fastRouteSkipped('no_fast_vision_model');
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
        'Do not estimate weights: the meal was weighed on a scale. Return each ingredient’s relative share of the total edible weight.',
        'Nutrition is read from a food database by your search terms. Only as a reserve for an ingredient that is not found there, also give "per_100g": typical values per 100 g of the ingredient in the state it was eaten.',
        'Give every ingredient 1-3 "search_terms": the queries a nutrient table would file this food under, in the state it was eaten ("rice cooked", not "rice"), most specific first. "canonical_name" is the generic food noun without preparation words.',
        `Write "meal_summary", "name", "canonical_name", "preparation", "portion_description" and "search_terms" in ${languageLabel}.`,
        'Shares must be positive percentages from 0 to 100. They do not need to sum to 100.',
        'If the plate is too ambiguous to divide reliably, do not guess; return a low-confidence response that will be rejected.',
        `User description: ${JSON.stringify(input.description ?? '')}`,
      ].join('\n\n'),
      images: input.images,
      jsonSchema: FOOD_PHOTO_FAST_ROUTE_SCHEMA,
      schemaName: 'food_photo_fast_route',
      defaultTimeoutMs: FAST_ROUTE_DEFAULT_TIMEOUT_MS,
      temperature: 0,
    });
    if (!result.ok) return fastRouteSkipped('ai_failed', result.category);
    const payload = parseFastPayload(result.json);
    if (!payload) {
      return fastRouteSkipped(
        'answer_rejected',
        'low confidence or unexpected shape'
      );
    }
    const grams = allocateScaleGrams(
      input.scaleGrams,
      payload.items.map((item) => item.share_percent)
    );
    if (!grams) return fastRouteSkipped('weight_not_divisible');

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
    // The same lookup the regular estimate uses: the person's own foods
    // first, then the food providers, by the model's search terms.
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
    if (withMatches.items.length !== payload.items.length) {
      return fastRouteSkipped('lookup_changed_ingredients');
    }
    // One list, one shape: the weight is always the scale's. Nutrition is the
    // database's wherever a food was found, and the model's own typical
    // values only for an ingredient the database does not know.
    const estimated: string[] = [];
    const unusable: string[] = [];
    const items = withMatches.items.map((item, index) => {
      const reason = matchRejection(item);
      const reserve = payload.items[index]!.per_100g;
      addSpanEvent('food_photo.fast.ingredient', {
        'food.name': item.name,
        'food.share_percent': payload.items[index]!.share_percent,
        'food.grams': item.estimated_grams,
        'food.nutrition_source': reason === null ? 'database' : 'estimated',
        ...(reason ? { 'food.match.rejection': reason } : {}),
      });
      if (reason === null) {
        return {
          ...item,
          ...roundedMacros(asPortionMacros(item.match!.scaled!)),
          preselect_match: true,
        };
      }
      if (!reserve) {
        unusable.push(`${item.name}: ${reason}`);
        return item;
      }
      estimated.push(`${item.name}: ${reason}`);
      const factor = item.estimated_grams / 100;
      return {
        ...item,
        ...roundedMacros(
          asPortionMacros(
            Object.fromEntries(
              PER_100G_KEYS.map((key) => [key, reserve[key] * factor])
            )
          )
        ),
        // A weaker match stays on the row as a suggestion to tap.
        preselect_match: false,
        item_confidence: 'low' as const,
        assumptions: [ESTIMATED_NUTRITION_NOTE],
      };
    });
    if (unusable.length > 0) {
      return fastRouteSkipped(
        'ingredient_without_nutrition',
        unusable.join('; ')
      );
    }
    if (estimated.length > 0) {
      log(
        'warn',
        `[Food photo] ${estimated.length} of ${items.length} ingredient(s) not found in the food database; nutrition estimated (${estimated.join('; ')}).`
      );
    }
    const summed = sumPortionMacros(
      items.map((item) => ({ macros: asPortionMacros(item) }))
    );
    annotateSpan({
      'food_photo.fast.outcome': 'used',
      'food_photo.fast.estimated_count': estimated.length,
      ...(estimated.length > 0
        ? { 'food_photo.fast.estimated': estimated.join('; ') }
        : {}),
    });
    // After matching, as in the regular estimate, so the matcher sees the
    // model's own names.
    return titleCaseItemNames({
      ...withMatches,
      items,
      totals: {
        ...roundedMacros(summed),
        total_grams: Math.round(input.scaleGrams * 100) / 100,
      },
      route: 'fast_with_scale',
    });
  } catch (error) {
    annotateSpan({ 'food_photo.fast.outcome': 'error' });
    log(
      'warn',
      '[Food photo] Fast scale route failed; using the strong estimate.',
      error
    );
    return null;
  }
}

async function routeFoodPhoto(
  input: RoutedFoodPhotoInput
): Promise<EstimateFoodPhotoNutritionResult> {
  if (input.images.length > 0 && input.barcode) {
    const barcode = input.barcode;
    const barcodeEstimate = await withSpan(
      'food_photo.barcode',
      {},
      async () => {
        try {
          const estimate = await estimateFoodPhotoByBarcode({
            barcode,
            userId: input.userId,
            actorUserId: input.actorUserId,
            scaleGrams: input.scaleGrams,
          });
          annotateSpan({
            'food_photo.barcode.outcome': estimate ? 'matched' : 'not_found',
          });
          return estimate;
        } catch (error) {
          annotateSpan({ 'food_photo.barcode.outcome': 'error' });
          log(
            'warn',
            '[Food photo] Barcode shortcut failed; continuing with meal matching.',
            error
          );
          return null;
        }
      }
    );
    if (barcodeEstimate) return { success: true, estimate: barcodeEstimate };
  }

  const templateEstimate = await withSpan('food_photo.template_gate', {}, () =>
    estimateFromMealTemplate({
      images: input.images,
      userId: input.userId,
      actorUserId: input.actorUserId,
      actorIsAdmin: input.actorIsAdmin,
      description: input.description,
      scaleGrams: input.scaleGrams,
    })
  );
  if (templateEstimate) return { success: true, estimate: templateEstimate };

  const fastEstimate = await withSpan('food_photo.fast_scale', {}, () =>
    estimateFastWithScale(input)
  );
  if (fastEstimate) return { success: true, estimate: fastEstimate };

  const strongEstimate = await withSpan('food_photo.strong_estimate', {}, () =>
    foodPhotoEstimationService.estimateFoodPhotoNutrition({
      userId: input.userId,
      actorIsAdmin: input.actorIsAdmin,
      images: input.images,
      description: input.description,
      weightSlot: input.weightSlot,
      scaleContext: input.scaleContext,
    })
  );
  return strongEstimate.success
    ? {
        success: true,
        estimate: { ...strongEstimate.estimate, route: 'strong_estimate' },
      }
    : strongEstimate;
}

/**
 * One trace per estimate: this span, a child for every route that was tried
 * (barcode, saved meal, weighed fast vision, regular estimate) with why it
 * was or was not used, and below those the AI calls and the food lookup.
 */
export async function estimateFoodPhotoWithRouting(
  input: RoutedFoodPhotoInput
): Promise<EstimateFoodPhotoNutritionResult> {
  return withSpan(
    'food_photo.estimate',
    {
      'user.id': input.userId,
      'food_photo.image_count': input.images.length,
      'food_photo.has_description': Boolean(input.description?.trim()),
      'food_photo.has_barcode': Boolean(input.barcode),
      'food_photo.has_table_scale': Boolean(input.scaleContext),
      ...(input.scaleGrams !== undefined
        ? { 'food_photo.weight_grams': input.scaleGrams }
        : {}),
    },
    async (span) => {
      const startedAt = Date.now();
      const result = await routeFoodPhoto(input);
      const durationMs = Date.now() - startedAt;
      const weight =
        input.scaleGrams !== undefined
          ? `${input.scaleGrams} g weighed`
          : 'not weighed';
      if (!result.success) {
        span.setAttributes({
          'food_photo.route': 'failed',
          'food_photo.error_code': result.code,
        });
        failSpan(result.code);
        log(
          'warn',
          `[Food photo] No estimate (${result.code}, ${weight}) after ${durationMs} ms.`
        );
        return result;
      }
      const { estimate } = result;
      // Read defensively: a summary must never cost the person the estimate.
      const items = Array.isArray(estimate.items) ? estimate.items : [];
      const matched = items.filter((item) => item.match).length;
      const totals: Partial<FoodPhotoEstimateResponse['totals']> =
        estimate.totals ?? {};
      const route = estimate.route ?? 'unknown';
      span.setAttributes({
        'food_photo.route': route,
        'food_photo.item_count': items.length,
        'food_photo.matched_count': matched,
        'food_photo.confidence': estimate.overall_confidence,
        ...(totals.total_grams !== undefined
          ? { 'food_photo.total_grams': totals.total_grams }
          : {}),
        ...(totals.calories_kcal !== undefined
          ? { 'food_photo.total_kcal': totals.calories_kcal }
          : {}),
      });
      log(
        'info',
        `[Food photo] route=${route}, ${items.length} item(s), ${matched} matched in the food database, ${weight}, ${durationMs} ms.`
      );
      return result;
    }
  );
}
