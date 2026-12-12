import { formatCalendarDateInTimezone } from "../spray/engine.ts";
import {
  DEFAULT_WEATHER_INTELLIGENCE_CONFIG,
  buildWeatherBrief,
  type WeatherBrief,
} from "../weather/intelligence.ts";
import {
  checkRegionalCropSeason,
  estimateCropStageFromParsedPlantingDate,
  normalizeIrrigationCrop,
} from "./crop-calendar.ts";
import { buildIrrigationExplanation } from "./decision-reasons.ts";
import { parseFarmerPlantingDate } from "./planting-date.ts";
import type {
  EstimatedCropStageResult,
  IrrigationConflictDetail,
  IrrigationDecisionInput,
  IrrigationDecisionOutcome,
  IrrigationDecisionResult,
  IrrigationWaterBalanceSummary,
  ParsedPlantingDateResult,
  SeasonalValidationResult,
} from "./types.ts";
import { buildIrrigationWaterBalance } from "./water-balance.ts";

const DEFAULT_TIMEZONE = "Asia/Kolkata";

function detectIrrigationConflicts(params: {
  input: IrrigationDecisionInput;
  waterBalance: IrrigationWaterBalanceSummary | null;
  meaningfulRainForecast: boolean;
}): IrrigationConflictDetail[] {
  const { input, waterBalance, meaningfulRainForecast } = params;
  const conflicts: IrrigationConflictDetail[] = [];

  const soilDry =
    input.farmerInput.soilCondition === "dry" ||
    input.rootZoneCondition === "dry";

  // Rule A: Farmer-reported rain vs. dry soil
  if (
    (input.farmerReportedRainfall === "RAINING" ||
      input.farmerReportedRainfall === "RECENT_RAIN") &&
    soilDry
  ) {
    conflicts.push({
      code: "CONFLICT_FARMER_RAIN_VS_DRY_SOIL",
      streamA: {
        provenance: "farmer_reported",
        timestamp: null,
        summary: `Farmer reported rainfall: ${input.farmerReportedRainfall}`,
      },
      streamB: {
        provenance: "farmer_reported",
        timestamp: null,
        summary: `Farmer reported dry soil (${input.farmerInput.soilCondition ?? "not_sure"} / rootZone: ${input.rootZoneCondition ?? "not_checked"})`,
      },
      summary:
        "Farmer reported rain/recent rain while also reporting dry soil.",
    });
  }

  // Rule B: Provider-reported current rainfall vs. farmer NOT_RAINING
  const obsRain = waterBalance?.currentProviderObservation?.rainfallMm ?? null;
  if (
    obsRain !== null &&
    obsRain > 0 &&
    input.farmerReportedRainfall === "NOT_RAINING"
  ) {
    conflicts.push({
      code: "CONFLICT_FARMER_NO_RAIN_VS_PROVIDER_CURRENT",
      streamA: {
        provenance: "provider_reported",
        timestamp: waterBalance?.currentProviderObservation?.observedAt ?? null,
        summary: `Provider-reported current rainfall: ${obsRain} mm`,
      },
      streamB: {
        provenance: "farmer_reported",
        timestamp: null,
        summary: "Farmer reported NOT_RAINING",
      },
      summary: `Provider-reported current rainfall (${obsRain} mm) conflicts with farmer report of no rain.`,
    });
  }

  // Rule C: Previous-hour forecast_derived rainfall (> 0 mm) vs. farmer NOT_RAINING or dry soil
  // Note: Probability alone (with precipitationMm === 0 or null) never triggers this conflict.
  const prevRain = waterBalance?.previousHourEstimate?.precipitationMm ?? null;
  if (
    prevRain !== null &&
    prevRain > 0 &&
    (input.farmerReportedRainfall === "NOT_RAINING" || soilDry)
  ) {
    conflicts.push({
      code: "CONFLICT_PREVIOUS_HOUR_FORECAST_DERIVED_VS_FARMER",
      streamA: {
        provenance: "forecast_derived",
        timestamp: waterBalance?.previousHourEstimate?.validAt ?? null,
        summary: `Previous-hour model estimate: ${prevRain} mm (not a rain-gauge measurement)`,
      },
      streamB: {
        provenance: "farmer_reported",
        timestamp: null,
        summary:
          input.farmerReportedRainfall === "NOT_RAINING"
            ? "Farmer reported NOT_RAINING"
            : "Farmer reported dry soil",
      },
      summary: `Previous-hour forecast-derived estimate (${prevRain} mm) differs from farmer-reported dry/no-rain conditions.`,
    });
  }

  // Rule E: Recent irrigation reported vs. dry soil
  if (input.recentIrrigationReported === true && soilDry) {
    conflicts.push({
      code: "CONFLICT_RECENT_IRRIGATION_VS_DRY_SOIL",
      streamA: {
        provenance: "farmer_reported",
        timestamp: null,
        summary: input.recentIrrigationNote
          ? `Recent irrigation reported (${input.recentIrrigationNote})`
          : "Recent irrigation reported",
      },
      streamB: {
        provenance: "farmer_reported",
        timestamp: null,
        summary: "Farmer reported dry soil",
      },
      summary:
        "Recent irrigation was reported alongside dry soil; verify irrigation timing and subsurface moisture.",
    });
  }

  // Rule F: Dry topsoil with moist subsurface root zone
  if (
    input.farmerInput.soilCondition === "dry" &&
    input.rootZoneCondition === "moist"
  ) {
    conflicts.push({
      code: "SUBSURFACE_MOISTURE_PRESENT",
      streamA: {
        provenance: "farmer_reported",
        timestamp: null,
        summary: "Topsoil reported dry",
      },
      streamB: {
        provenance: "farmer_reported",
        timestamp: null,
        summary: "Below-surface root zone reported moist",
      },
      summary:
        "Topsoil appears dry while subsurface root-zone soil is still moist.",
    });
  }

  // Rule D: Future forecast rainfall timing hold (when meaningful actual mm is forecast)
  if (meaningfulRainForecast && soilDry) {
    conflicts.push({
      code: "UPCOMING_FORECAST_RAIN_HOLD",
      streamA: {
        provenance: "forecast",
        timestamp: waterBalance?.hourly24h?.windowStart ?? null,
        summary: `Meaningful rainfall forecast in next 24h (${waterBalance?.hourly24h?.expectedRainfallMm ?? "unknown"} mm)`,
      },
      streamB: {
        provenance: "farmer_reported",
        timestamp: null,
        summary: "Farmer reported dry soil",
      },
      summary:
        "Meaningful rainfall is forecast in the next 24 hours; hold irrigation and reassess after the rain window.",
    });
  }

  return conflicts;
}

/**
 * Deterministic Irrigation Decision Engine (M3.2).
 *
 * Follows M3.2.1.1 / M3.2.1.2 precedence strictly without inventing volumes,
 * durations, disease diagnoses, or unverified agronomic thresholds.
 */
export function evaluateIrrigationDecision(
  input: IrrigationDecisionInput,
): IrrigationDecisionResult {
  const now = input.now ?? new Date();
  const timeZone = input.timeZone ?? DEFAULT_TIMEZONE;
  const evaluatedAt = now.toISOString();
  const asOfDate = formatCalendarDateInTimezone(now, timeZone);

  const crop =
    input.farmerInput.crop ?? normalizeIrrigationCrop(input.farmerInput.cropRaw);
  const warnings: string[] = [];
  const missingPrerequisites: string[] = [];

  // Derive WeatherBrief if bundle exists but brief was omitted
  let weatherBrief: WeatherBrief | null = input.weatherBrief ?? null;
  if (!weatherBrief && input.weatherBundle) {
    weatherBrief = buildWeatherBrief(input.weatherBundle, {}, now);
  }

  const parsedPlantingDate: ParsedPlantingDateResult | null =
    input.farmerInput.plantingDate !== undefined
      ? parseFarmerPlantingDate(input.farmerInput.plantingDate, asOfDate, timeZone)
      : null;

  const seasonalValidation: SeasonalValidationResult | null = crop
    ? checkRegionalCropSeason({
        cropRaw: input.farmerInput.cropRaw,
        stateRaw: input.farmerInput.stateRaw,
        plantingDate: input.farmerInput.plantingDate,
        parsedPlantingDate,
      })
    : null;

  const estimatedStage: EstimatedCropStageResult | null =
    crop && parsedPlantingDate && parsedPlantingDate.precision !== "unknown"
      ? estimateCropStageFromParsedPlantingDate({
          crop,
          parsedDate: parsedPlantingDate,
          asOfDate,
          plantingMethod: input.farmerInput.plantingMethod,
        })
      : null;

  const waterBalance: IrrigationWaterBalanceSummary | null = crop
    ? buildIrrigationWaterBalance({
        crop,
        estimatedStage,
        weatherBundle: input.weatherBundle ?? null,
        previousHourForecastDerived: input.previousHourForecastDerived,
        now,
      })
    : null;

  if (waterBalance) {
    warnings.push(...waterBalance.warnings);
  }

  const forecastFreshness =
    input.weatherBundle?.forecast?.source.freshness ?? "unknown";
  const isWeatherFreshOrAging =
    input.weatherBundle != null &&
    weatherBrief != null &&
    input.weatherBundle.quality.status !== "insufficient" &&
    forecastFreshness !== "stale" &&
    forecastFreshness !== "unknown";

  const hasHeavyRainSignal =
    isWeatherFreshOrAging &&
    weatherBrief != null &&
    weatherBrief.signals.some((s) => s.id === "HEAVY_RAINFALL_EXPECTED");

  // Meaningful rainfall uses actual expected mm (never probability alone)
  const expectedRain24hMm =
    waterBalance?.hourly24h?.expectedRainfallMm ??
    weatherBrief?.rainOutlook.windows.next24h.totalExpectedRainfallMm ??
    null;
  const meaningfulRainForecast =
    isWeatherFreshOrAging &&
    expectedRain24hMm !== null &&
    expectedRain24hMm >= DEFAULT_WEATHER_INTELLIGENCE_CONFIG.meaningfulRainMm;

  const conflicts = detectIrrigationConflicts({
    input,
    waterBalance,
    meaningfulRainForecast,
  });

  // Track missing prerequisites for explanations
  if (!input.locationConfirmed) {
    missingPrerequisites.push("Confirmed farm location (temporary GPS alone is insufficient).");
  }
  if (!crop) {
    missingPrerequisites.push("Supported crop (Tomato, Onion, Wheat, or Rice/Paddy).");
  }
  if (!isWeatherFreshOrAging) {
    missingPrerequisites.push("Fresh, valid weather forecast.");
  }
  if (waterBalance?.hourly24h?.et0Coverage !== "complete") {
    missingPrerequisites.push("Complete 24h hourly ET0.");
  }
  const hasExactOrRelativeDate =
    parsedPlantingDate !== null &&
    (parsedPlantingDate.precision === "exact" ||
      parsedPlantingDate.precision === "relative_days");

  if (!hasExactOrRelativeDate || estimatedStage?.estimatedStage == null) {
    missingPrerequisites.push(
      parsedPlantingDate?.isApproximate
        ? "Approximate planting date cannot establish an exact crop stage."
        : "Valid exact or relative planting/transplanting date for growth-stage estimation.",
    );
  }
  if (!input.farmerInput.soilCondition || input.farmerInput.soilCondition === "not_sure") {
    missingPrerequisites.push("Farmer-reported topsoil condition.");
  }
  if (input.rootZoneCondition !== "dry" && input.rootZoneCondition !== "moist") {
    missingPrerequisites.push("Farmer-confirmed below-surface root-zone moisture check.");
  }
  if (
    !input.farmerInput.waterAvailability ||
    input.farmerInput.waterAvailability === "unknown" ||
    input.farmerInput.waterAvailability === "not_sure"
  ) {
    missingPrerequisites.push("Confirmed water availability.");
  }

  let outcome: IrrigationDecisionOutcome;
  let precedenceRule: string;

  const soil = input.farmerInput.soilCondition ?? "not_sure";

  // Priority 1: Missing or unsupported crop (unsupported crops never bypass validation)
  if (!crop) {
    outcome = "INSUFFICIENT_INFORMATION";
    precedenceRule = "P1_MISSING_OR_UNSUPPORTED_CROP";
  }
  // Priority 2: Non-paddy farmer-reported standing water (even if location is unconfirmed or weather is missing/stale)
  else if (crop !== "rice_paddy" && soil === "standing_water") {
    outcome = "EXCESS_WATER_CONCERN";
    precedenceRule = "P2_NON_PADDY_STANDING_WATER";
  }
  // Priority 3: Missing confirmed farm location
  else if (!input.locationConfirmed) {
    outcome = "INSUFFICIENT_INFORMATION";
    precedenceRule = "P3_UNCONFIRMED_LOCATION";
  }
  // Priority 3: Paddy standing water + (estimated late_season OR fresh heavy-rain signal)
  else if (
    crop === "rice_paddy" &&
    soil === "standing_water" &&
    (estimatedStage?.estimatedStage === "late_season" || hasHeavyRainSignal)
  ) {
    outcome = "EXCESS_WATER_CONCERN";
    precedenceRule =
      estimatedStage?.estimatedStage === "late_season"
        ? "P3_PADDY_STANDING_WATER_LATE_SEASON"
        : "P3_PADDY_STANDING_WATER_HEAVY_RAIN";
  }
  // Priority 4: Fresh/aging wet soil + heavy-rainfall forecast signal
  else if (isWeatherFreshOrAging && soil === "wet" && hasHeavyRainSignal) {
    outcome = "EXCESS_WATER_CONCERN";
    precedenceRule = "P4_WET_SOIL_FRESH_HEAVY_RAIN";
  }
  // Priority 5: Stale, missing, or insufficient weather
  else if (!isWeatherFreshOrAging) {
    outcome = "INSUFFICIENT_INFORMATION";
    precedenceRule = "P5_STALE_OR_MISSING_WEATHER";
  }
  // Priority 6: Unavailable water
  else if (input.farmerInput.waterAvailability === "unavailable") {
    outcome = "WAIT_AND_REASSESS";
    precedenceRule = "P6_UNAVAILABLE_WATER";
  }
  // Priority 7: Conflicting evidence (Rules A, B, C, E, F)
  else if (
    conflicts.some(
      (c) =>
        c.code === "CONFLICT_FARMER_RAIN_VS_DRY_SOIL" ||
        c.code === "CONFLICT_FARMER_NO_RAIN_VS_PROVIDER_CURRENT" ||
        c.code === "CONFLICT_PREVIOUS_HOUR_FORECAST_DERIVED_VS_FARMER" ||
        c.code === "CONFLICT_RECENT_IRRIGATION_VS_DRY_SOIL" ||
        c.code === "SUBSURFACE_MOISTURE_PRESENT",
    )
  ) {
    outcome = "WAIT_AND_REASSESS";
    precedenceRule = "P7_CONFLICTING_EVIDENCE";
  }
  // Priority 8: Wet soil, moist + meaningful rain, recent irrigation, upcoming rain hold, or normal-stage paddy standing water
  else if (
    soil === "wet" ||
    (soil === "moist" && meaningfulRainForecast) ||
    input.recentIrrigationReported === true ||
    conflicts.some((c) => c.code === "UPCOMING_FORECAST_RAIN_HOLD") ||
    (crop === "rice_paddy" &&
      soil === "standing_water" &&
      input.paddyPractice !== "rainfed")
  ) {
    outcome = "WAIT_AND_REASSESS";
    precedenceRule = "P8_MOISTURE_OR_RAIN_HOLD";
  }
  // Priority 9: Dry topsoil with rootZoneCondition missing or not_checked
  else if (soil === "dry" && input.rootZoneCondition !== "dry") {
    outcome = "CONDITIONAL_OPPORTUNITY";
    precedenceRule = "P9_MISSING_ROOT_ZONE_CHECK";
  }
  // Priority 10: Any remaining prerequisite missing for IRRIGATION_RECOMMENDED
  else if (
    waterBalance?.hourly24h?.et0Coverage !== "complete" ||
    (waterBalance?.hourly24h?.isPartial ?? true) ||
    !hasExactOrRelativeDate ||
    !estimatedStage?.estimatedStage ||
    soil === "not_sure" ||
    (input.farmerInput.waterAvailability !== "available" &&
      input.farmerInput.waterAvailability !== "adequate")
  ) {
    outcome = "CONDITIONAL_OPPORTUNITY";
    precedenceRule = "P10_MISSING_OR_PARTIAL_PREREQUISITE";
  }
  // Priority 11: All strict IRRIGATION_RECOMMENDED criteria satisfied
  else {
    outcome = "IRRIGATION_RECOMMENDED";
    precedenceRule = "P11_STRICT_CRITERIA_SATISFIED";
  }

  const explanation = buildIrrigationExplanation({
    outcome,
    precedenceRule,
    input,
    crop,
    plantingDateInfo: parsedPlantingDate,
    seasonalValidation,
    estimatedStage,
    waterBalance,
    conflicts,
    missingPrerequisites,
    isWeatherFreshOrAging,
  });

  return {
    outcome,
    precedenceRule,
    locationConfirmed: input.locationConfirmed,
    crop,
    cropRaw: input.farmerInput.cropRaw,
    plantingDateInfo: parsedPlantingDate,
    seasonalValidation,
    estimatedStage,
    waterBalance,
    conflicts,
    explanation,
    warnings: Array.from(new Set(warnings)),
    evaluatedAt,
    asOfDate,
  };
}
