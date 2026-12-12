import type {
  DailyForecastSummary,
  HourlyForecastPoint,
  NormalizedWeatherBundle,
} from "../weather/types.ts";
import { lookupCropCoefficientReference } from "./crop-calendar.ts";
import type {
  DailyInformationalWaterBalance,
  EffectiveKcProvenance,
  EstimatedCropStageResult,
  HourlyWaterBalanceWindow,
  IrrigationWaterBalanceSummary,
  RangeNumber,
  SupportedIrrigationCrop,
  WaterBalanceCoverage,
} from "./types.ts";

const HOURS_24 = 24;
const MS_PER_HOUR = 3_600_000;

function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function selectCropKcForStage(
  crop: SupportedIrrigationCrop,
  estimatedStage: EstimatedCropStageResult | null,
): { kcRange: RangeNumber; kcProvenance: EffectiveKcProvenance } {
  if (estimatedStage?.kcRange && estimatedStage.kcProvenance) {
    return {
      kcRange: { ...estimatedStage.kcRange },
      kcProvenance: estimatedStage.kcProvenance,
    };
  }

  const ref = lookupCropCoefficientReference(crop);
  let minKc = Number.POSITIVE_INFINITY;
  let maxKc = Number.NEGATIVE_INFINITY;
  for (const stage of ref.stages) {
    if (stage.kcRange.min < minKc) minKc = stage.kcRange.min;
    if (stage.kcRange.max > maxKc) maxKc = stage.kcRange.max;
  }
  return {
    kcRange: { min: minKc, max: maxKc },
    kcProvenance: "unknown_stage_envelope",
  };
}

/**
 * Compute aligned 24h hourly ETc and rainfall over [now, now + 24h).
 *
 * Missing ET0 or rainfall intervals are never coerced to 0 and never extrapolated.
 */
export function computeHourly24hWaterBalance(
  hourlyPoints: readonly HourlyForecastPoint[],
  kcRange: RangeNumber,
  now: Date,
): HourlyWaterBalanceWindow {
  const startMs = now.getTime();
  const endMs = startMs + HOURS_24 * MS_PER_HOUR;
  const windowStart = new Date(startMs).toISOString();
  const windowEnd = new Date(endMs).toISOString();

  const inWindow = hourlyPoints.filter((pt) => {
    const ms = Date.parse(pt.validAt);
    return Number.isFinite(ms) && ms >= startMs && ms < endMs;
  });

  let et0Sum = 0;
  let coveredEt0Hours = 0;
  let rainSum = 0;
  let validRainHours = 0;
  let maxProb: number | null = null;

  for (const pt of inWindow) {
    if (pt.et0Mm !== null && pt.et0Mm !== undefined && Number.isFinite(pt.et0Mm)) {
      et0Sum += pt.et0Mm;
      coveredEt0Hours += 1;
    }
    if (pt.precipitationMm !== null && Number.isFinite(pt.precipitationMm)) {
      rainSum += pt.precipitationMm;
      validRainHours += 1;
    }
    if (
      pt.precipitationProbabilityPct !== null &&
      Number.isFinite(pt.precipitationProbabilityPct)
    ) {
      maxProb =
        maxProb === null
          ? pt.precipitationProbabilityPct
          : Math.max(maxProb, pt.precipitationProbabilityPct);
    }
  }

  const missingEt0Hours = Math.max(0, HOURS_24 - coveredEt0Hours);
  const et0Coverage: WaterBalanceCoverage =
    coveredEt0Hours === HOURS_24
      ? "complete"
      : coveredEt0Hours > 0
        ? "partial"
        : "missing";

  const et0SumMm = coveredEt0Hours > 0 ? roundTo(et0Sum) : null;
  const etcRangeMm =
    et0SumMm !== null
      ? {
          min: roundTo(et0SumMm * kcRange.min),
          max: roundTo(et0SumMm * kcRange.max),
        }
      : null;

  return {
    windowStart,
    windowEnd,
    expectedHours: HOURS_24,
    coveredEt0Hours,
    missingEt0Hours,
    et0Coverage,
    isPartial: et0Coverage === "partial" || inWindow.length < HOURS_24,
    et0SumMm,
    etcRangeMm,
    expectedRainfallMm: validRainHours > 0 ? roundTo(rainSum) : null,
    maxRainProbabilityPct: maxProb,
    rainfallMissingHours: Math.max(0, HOURS_24 - validRainHours),
    atmosphericDemandOnly: true,
    isSoilWaterDeficit: false,
    effectiveRainfallUncertain: true,
  };
}

/**
 * Compute daily informational ETc and rainfall over an aligned [validFrom, validTo) window.
 *
 * Always marked `informational_estimate` and `satisfiesHourlyEt0Requirement: false`.
 * Never fabricates hourly coverage from daily summaries.
 */
export function computeDailyInformationalWaterBalance(
  dailySummaries: readonly DailyForecastSummary[],
  kcRange: RangeNumber,
  maxDays = 1,
): DailyInformationalWaterBalance | null {
  if (dailySummaries.length === 0 || maxDays < 1) return null;
  const selected = dailySummaries.slice(0, Math.min(maxDays, dailySummaries.length));

  let et0Sum = 0;
  let coveredEt0Days = 0;
  let rainSum = 0;
  let validRainDays = 0;

  for (const day of selected) {
    if (day.et0Mm !== null && day.et0Mm !== undefined && Number.isFinite(day.et0Mm)) {
      et0Sum += day.et0Mm;
      coveredEt0Days += 1;
    }
    if (day.precipitationMm !== null && Number.isFinite(day.precipitationMm)) {
      rainSum += day.precipitationMm;
      validRainDays += 1;
    }
  }

  const missingEt0Days = Math.max(0, selected.length - coveredEt0Days);
  const et0Coverage: WaterBalanceCoverage =
    coveredEt0Days === selected.length
      ? "complete"
      : coveredEt0Days > 0
        ? "partial"
        : "missing";

  const et0SumMm = coveredEt0Days > 0 ? roundTo(et0Sum) : null;
  const etcRangeMm =
    et0SumMm !== null
      ? {
          min: roundTo(et0SumMm * kcRange.min),
          max: roundTo(et0SumMm * kcRange.max),
        }
      : null;

  return {
    windowStart: selected[0].validFrom,
    windowEnd: selected[selected.length - 1].validTo,
    dayCount: selected.length,
    coveredEt0Days,
    missingEt0Days,
    et0Coverage,
    et0SumMm,
    etcRangeMm,
    expectedRainfallMm: validRainDays > 0 ? roundTo(rainSum) : null,
    provenance: "informational_estimate",
    satisfiesHourlyEt0Requirement: false,
    atmosphericDemandOnly: true,
    isSoilWaterDeficit: false,
    effectiveRainfallUncertain: true,
  };
}

export function buildIrrigationWaterBalance(input: {
  crop: SupportedIrrigationCrop;
  estimatedStage: EstimatedCropStageResult | null;
  weatherBundle: NormalizedWeatherBundle | null;
  previousHourForecastDerived?: HourlyForecastPoint | null;
  now: Date;
}): IrrigationWaterBalanceSummary {
  const { kcRange, kcProvenance } = selectCropKcForStage(
    input.crop,
    input.estimatedStage,
  );
  const warnings: string[] = [];

  const forecast = input.weatherBundle?.forecast ?? null;
  const hourly24h = forecast
    ? computeHourly24hWaterBalance(forecast.hourly24h, kcRange, input.now)
    : null;
  const dailyInformational = forecast
    ? computeDailyInformationalWaterBalance(forecast.daily7d, kcRange, 1)
    : null;

  if (hourly24h?.et0Coverage === "missing") {
    warnings.push(
      "Hourly ET0 is unavailable for the next 24h; quantitative hourly ETc cannot be computed.",
    );
  } else if (hourly24h?.et0Coverage === "partial") {
    warnings.push(
      `Hourly ET0 is partial (${hourly24h.coveredEt0Hours}/${hourly24h.expectedHours} hours); missing hours are not coerced to zero.`,
    );
  }

  if (hourly24h?.et0Coverage !== "complete" && dailyInformational?.et0SumMm !== null && dailyInformational !== null) {
    warnings.push(
      "Daily ET0 is provided as an informational estimate only and does not replace complete hourly ET0.",
    );
  }

  warnings.push(
    "Estimated ETc represents atmospheric crop water demand, not a measured soil-water deficit; effective rainfall remains uncertain.",
  );

  const prev = input.previousHourForecastDerived ?? null;
  const obs = input.weatherBundle?.observation ?? null;

  return {
    crop: input.crop,
    kcRange,
    kcProvenance,
    hourly24h,
    dailyInformational,
    previousHourEstimate: prev
      ? {
          precipitationMm: prev.precipitationMm,
          precipitationProbabilityPct: prev.precipitationProbabilityPct,
          validAt: prev.validAt,
          provenance: "forecast_derived",
        }
      : null,
    currentProviderObservation: obs
      ? {
          rainfallMm: obs.rainfallMm,
          observedAt: obs.observedAt,
          provenance: "provider_reported",
        }
      : null,
    warnings,
  };
}
