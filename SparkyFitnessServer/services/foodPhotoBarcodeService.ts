import { z } from 'zod';
import {
  getConversionFactor,
  hasUsableMacros,
  roundedMacros,
  scaleVariantToGrams,
  type FoodPhotoEstimateMacros,
  type FoodPhotoEstimateMatch,
  type FoodPhotoEstimateResponse,
} from '@workspace/shared';
import { lookupBarcode } from './foodCoreService.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

const uuidSchema = z.string().uuid();

export interface EstimateFoodPhotoByBarcodeInput {
  barcode: string;
  userId: string;
  actorUserId: string;
  scaleGrams?: number;
}

export async function estimateFoodPhotoByBarcode(
  input: EstimateFoodPhotoByBarcodeInput
): Promise<FoodPhotoEstimateResponse | null> {
  const result = await lookupBarcode(
    input.barcode,
    input.userId,
    undefined,
    input.actorUserId
  );
  if (!isRecord(result.food)) return null;

  const food = result.food;
  const variant = isRecord(food.default_variant) ? food.default_variant : food;
  const servingSize = finiteNumber(variant.serving_size);
  const servingUnit = text(variant.serving_unit);
  if (!servingSize || !servingUnit) return null;

  const standardServingGrams =
    servingSize * (getConversionFactor('g', servingUnit) ?? 0);
  const estimatedGrams = input.scaleGrams ?? standardServingGrams;
  if (!Number.isFinite(estimatedGrams) || estimatedGrams < 0.01) return null;

  const sourceMacros: Partial<FoodPhotoEstimateMacros> = {
    calories_kcal: finiteNumber(variant.calories) ?? 0,
    protein_g: finiteNumber(variant.protein) ?? 0,
    carbs_g: finiteNumber(variant.carbs) ?? 0,
    fat_g: finiteNumber(variant.fat) ?? 0,
    fiber_g: finiteNumber(variant.dietary_fiber) ?? 0,
    sugar_g: finiteNumber(variant.sugars) ?? 0,
    saturated_fat_g: finiteNumber(variant.saturated_fat) ?? 0,
    polyunsaturated_fat_g: finiteNumber(variant.polyunsaturated_fat) ?? 0,
    monounsaturated_fat_g: finiteNumber(variant.monounsaturated_fat) ?? 0,
    trans_fat_g: finiteNumber(variant.trans_fat) ?? 0,
    cholesterol_mg: finiteNumber(variant.cholesterol) ?? 0,
    sodium_mg: finiteNumber(variant.sodium) ?? 0,
    potassium_mg: finiteNumber(variant.potassium) ?? 0,
    calcium_mg: finiteNumber(variant.calcium) ?? 0,
    iron_mg: finiteNumber(variant.iron) ?? 0,
    vitamin_a_mcg: finiteNumber(variant.vitamin_a) ?? 0,
    vitamin_c_mg: finiteNumber(variant.vitamin_c) ?? 0,
  };
  const scaled = scaleVariantToGrams(
    sourceMacros,
    servingSize,
    servingUnit,
    estimatedGrams,
    getConversionFactor
  );
  if (!scaled) return null;
  if (!hasUsableMacros(roundedMacros(scaled))) return null;

  const name = text(food.name);
  if (!name) return null;
  const id = uuidSchema.safeParse(food.id);
  const variantId = uuidSchema.safeParse(variant.id);
  const providerType = text(result.source);
  const providerExternalId = text(food.provider_external_id);
  const match: FoodPhotoEstimateMatch = {
    ...(id.success ? { food_id: id.data } : {}),
    ...(variantId.success ? { variant_id: variantId.data } : {}),
    ...(!id.success && providerType && providerType !== 'local'
      ? { provider_type: providerType }
      : {}),
    ...(providerExternalId ? { provider_external_id: providerExternalId } : {}),
    food_name: name,
    brand: text(food.brand),
    serving_size: servingSize,
    serving_unit: servingUnit,
    match_score: 1,
    match_source: id.success ? 'exact_name' : 'provider',
    is_own_food: id.success && food.user_id === input.userId,
    gram_convertible: true,
    scaled: roundedMacros(scaled),
  };
  const macros = roundedMacros(scaled);
  const totalGrams = Math.round(estimatedGrams * 100) / 100;

  return {
    meal_summary: name,
    overall_confidence: 'high',
    confidence_reason: 'Matched by barcode.',
    items: [
      {
        name,
        canonical_name: name,
        estimated_grams: totalGrams,
        portion_description:
          input.scaleGrams === undefined
            ? `${servingSize} ${servingUnit}`
            : `${totalGrams} g`,
        preparation: '',
        ...macros,
        item_confidence: 'high',
        assumptions: [],
        match,
        preselect_match: true,
      },
    ],
    totals: { ...macros, total_grams: totalGrams },
    user_weight_reconciliation: '',
    clarifying_questions: [],
    route: 'barcode',
    matched_barcode_food: match,
  };
}
