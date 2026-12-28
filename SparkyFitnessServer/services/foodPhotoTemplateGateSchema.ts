import type { JsonSchemaNode } from '../ai/providerDispatch.js';

export interface FoodPhotoTemplateGateResult {
  meal_id: string | null;
  confidence: number;
  has_modification: boolean;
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
  },
  required: ['meal_id', 'confidence', 'has_modification'],
  additionalProperties: false,
};
