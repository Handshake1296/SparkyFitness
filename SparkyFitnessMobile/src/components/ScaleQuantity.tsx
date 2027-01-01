import { useIsFocused } from '@react-navigation/native';
import {
  getConversionFactor,
  liveScaleState,
  type ScaleReading,
} from '@workspace/shared';
import { useTranslation } from 'react-i18next';
import { Text, TouchableOpacity, View } from 'react-native';
import { useScaleReading } from '../hooks/useLiveScale';
import { formatLocalizedNumber } from '../localization';

function scaleQuantity(
  reading: ScaleReading | null,
  unit: string,
  now: number
): number | null {
  if (!reading) return null;
  const weightFactor = getConversionFactor('g', unit);
  const volumeFactor = getConversionFactor('ml', unit);
  const value = weightFactor !== null ? reading.grams : reading.volumeMl;
  const factor = weightFactor ?? volumeFactor;
  if (
    factor === null ||
    value === null ||
    liveScaleState({ ...reading, grams: value }, now) !== 'ready'
  ) {
    return null;
  }
  return Math.round((Math.abs(value) / factor) * 1_000_000) / 1_000_000 || null;
}

/**
 * Offers the kitchen scale's reading as the amount to log, in the unit shown
 * beside the amount. Renders nothing when the server has no scale.
 *
 * `quiet` is for a food that was not just scanned: a unit the scale cannot
 * fill (pieces, servings) then shows nothing and the scale is not read.
 */
export function ScaleQuantity({
  unit,
  quiet = false,
  onUseQuantity,
}: {
  /** Missing while a food without a default serving is still loading. */
  unit: string | null | undefined;
  quiet?: boolean;
  onUseQuantity: (quantity: number) => void;
}) {
  const { t } = useTranslation();
  const focused = useIsFocused();
  const unitCanBeWeighed =
    Boolean(unit) &&
    (getConversionFactor('g', unit!) !== null ||
      getConversionFactor('ml', unit!) !== null);
  const wanted = focused && Boolean(unit) && (unitCanBeWeighed || !quiet);
  const { available, reading, observedAt } = useScaleReading(wanted);
  if (!available || !wanted || !unit) return null;

  const quantity = scaleQuantity(reading, unit, observedAt);
  const isCompatible =
    (reading?.grams != null && getConversionFactor('g', unit) !== null) ||
    (reading?.volumeMl != null && getConversionFactor('ml', unit) !== null);
  return (
    <View className="mt-3">
      {quantity !== null ? (
        <TouchableOpacity
          accessibilityRole="button"
          onPress={() => {
            const currentQuantity = scaleQuantity(reading, unit, Date.now());
            if (currentQuantity !== null) onUseQuantity(currentQuantity);
          }}
        >
          <Text className="text-text-link text-sm font-medium">
            {t('createFood.scale.useReading', {
              defaultValue: 'Use scale: {{quantity}} {{unit}}',
              quantity: formatLocalizedNumber(quantity, {
                maximumFractionDigits: 6,
              }),
              unit,
            })}
          </Text>
        </TouchableOpacity>
      ) : (
        <Text className="text-text-secondary text-sm">
          {reading?.connected && !isCompatible
            ? t('createFood.scale.incompatible', {
                defaultValue:
                  'The scale and serving units do not match. Choose compatible units.',
              })
            : t('createFood.scale.waiting', {
                defaultValue: 'Waiting for a fresh, steady scale reading.',
              })}
        </Text>
      )}
    </View>
  );
}
