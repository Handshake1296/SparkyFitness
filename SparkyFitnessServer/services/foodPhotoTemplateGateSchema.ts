import type { MealTemplatePortionFactor } from '@workspace/shared';
import type { JsonSchemaNode } from '../ai/providerDispatch.js';

export interface FoodPhotoTemplateGateResult {
  meal_id: string | null;
  confidence: number;
  has_modification: boolean;
  /** Rough portion against one standard serving; 1 when the model gave none. */
  portion_factor: MealTemplatePortionFactor;
}

/** The portion sizes a model may answer with, and what each one stands for. */
export const PORTION_CHOICES = {
  half: 0.5,
  standard: 1,
  large: 1.5,
} as const satisfies Record<string, MealTemplatePortionFactor>;

export function portionFactorFor(choice: unknown): MealTemplatePortionFactor {
  return typeof choice === 'string' && Object.hasOwn(PORTION_CHOICES, choice)
    ? PORTION_CHOICES[choice as keyof typeof PORTION_CHOICES]
    : 1;
}

export const FOOD_PHOTO_TEMPLATE_GATE_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    meal_id: {
      type: ['string', 'null'],
      description: 'ID of the best matching candidate, or null.',
    },
    confidence: {
      type: 'number',
      description:
        'Confidence from 0 to 1 that the photo matches the candidate.',
    },
    has_modification: {
      type: 'boolean',
      description:
        'True if the user describes a change, substitution, or extra ingredient.',
    },
    portion: {
      type: 'string',
      enum: Object.keys(PORTION_CHOICES),
      description:
        'Pictured portion against one standard serving of the candidate: half for clearly about half, large for clearly about one and a half, otherwise standard.',
    },
  },
  required: ['meal_id', 'confidence', 'has_modification', 'portion'],
  additionalProperties: false,
};
