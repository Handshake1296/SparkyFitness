import type {
  FoodPhotoEstimateMacros,
  FoodPhotoEstimateMatch,
  FoodPhotoEstimateResponse,
} from '@workspace/shared';

/** An estimate made of exactly one known food, whose nutrition is stored. */
export function singleFoodEstimate(input: {
  match: FoodPhotoEstimateMatch & { scaled: FoodPhotoEstimateMacros };
  grams: number;
  /** Defaults to the weight. */
  portionDescription?: string;
  confidenceReason: string;
  route: NonNullable<FoodPhotoEstimateResponse['route']>;
}): FoodPhotoEstimateResponse {
  const { match } = input;
  const grams = Math.round(input.grams * 100) / 100;
  return {
    meal_summary: match.food_name,
    overall_confidence: 'high',
    confidence_reason: input.confidenceReason,
    items: [
      {
        name: match.food_name,
        canonical_name: match.food_name,
        estimated_grams: grams,
        portion_description: input.portionDescription ?? `${grams} g`,
        preparation: '',
        ...match.scaled,
        item_confidence: 'high',
        assumptions: [],
        match,
        preselect_match: true,
      },
    ],
    totals: { ...match.scaled, total_grams: grams },
    user_weight_reconciliation: '',
    clarifying_questions: [],
    route: input.route,
  };
}
