import type { JsonSchemaNode } from '../ai/providerDispatch.js';

export const FOOD_PHOTO_FAST_ROUTE_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    meal_summary: { type: 'string' },
    overall_confidence: {
      type: 'string',
      enum: ['high', 'medium', 'low'],
    },
    confidence_reason: { type: 'string' },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 4,
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          canonical_name: { type: 'string' },
          preparation: { type: 'string' },
          search_terms: {
            type: 'array',
            minItems: 1,
            maxItems: 3,
            items: { type: 'string' },
          },
          portion_description: { type: 'string' },
          share_percent: { type: 'number' },
          per_100g: {
            type: 'object',
            properties: {
              calories_kcal: { type: 'number' },
              protein_g: { type: 'number' },
              carbs_g: { type: 'number' },
              fat_g: { type: 'number' },
              fiber_g: { type: 'number' },
              sugar_g: { type: 'number' },
            },
            required: [
              'calories_kcal',
              'protein_g',
              'carbs_g',
              'fat_g',
              'fiber_g',
              'sugar_g',
            ],
            additionalProperties: false,
          },
        },
        required: [
          'name',
          'canonical_name',
          'preparation',
          'search_terms',
          'portion_description',
          'share_percent',
          'per_100g',
        ],
        additionalProperties: false,
      },
    },
  },
  required: [
    'meal_summary',
    'overall_confidence',
    'confidence_reason',
    'items',
  ],
  additionalProperties: false,
};
