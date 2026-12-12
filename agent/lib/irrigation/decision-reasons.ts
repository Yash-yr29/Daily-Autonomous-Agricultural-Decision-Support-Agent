import type {
  EstimatedCropStageResult,
  IrrigationConflictDetail,
  IrrigationDecisionInput,
  IrrigationDecisionOutcome,
  IrrigationExplanation,
  IrrigationWaterBalanceSummary,
  ParsedPlantingDateResult,
  SeasonalValidationResult,
  SupportedIrrigationCrop,
} from "./types.ts";

export function buildIrrigationExplanation(params: {
  outcome: IrrigationDecisionOutcome;
  precedenceRule: string;
  input: IrrigationDecisionInput;
  crop: SupportedIrrigationCrop | null;
  plantingDateInfo?: ParsedPlantingDateResult | null;
  seasonalValidation: SeasonalValidationResult | null;
  estimatedStage: EstimatedCropStageResult | null;
  waterBalance: IrrigationWaterBalanceSummary | null;
  conflicts: readonly IrrigationConflictDetail[];
  missingPrerequisites: readonly string[];
  isWeatherFreshOrAging: boolean;
}): IrrigationExplanation {
  const {
    outcome,
    input,
    crop,
    plantingDateInfo,
    seasonalValidation,
    estimatedStage,
    waterBalance,
    conflicts,
    missingPrerequisites,
    isWeatherFreshOrAging,
  } = params;

  const knownFacts: string[] = [];
  const estimatedItems: string[] = [];
  const missingItems: string[] = [...missingPrerequisites];
  const nextChecksForFarmer: string[] = [];

  if (crop) {
    knownFacts.push(`Crop reported: "${input.farmerInput.cropRaw}" (normalized: ${crop}).`);
  } else {
    missingItems.push(
      `Supported crop missing or unrecognized ("${input.farmerInput.cropRaw}").`,
    );
  }

  knownFacts.push(
    input.locationConfirmed
      ? "Farm location is explicitly confirmed."
      : "Farm location is NOT confirmed (temporary GPS alone is insufficient).",
  );

  if (input.farmerInput.soilCondition) {
    knownFacts.push(
      `Farmer-reported topsoil condition: ${input.farmerInput.soilCondition} (qualitative report, not a sensor reading).`,
    );
  }

  if (input.rootZoneCondition && input.rootZoneCondition !== "not_checked") {
    knownFacts.push(
      `Farmer-reported below-surface root-zone check: ${input.rootZoneCondition} (not a calibrated moisture measurement).`,
    );
  }

  if (input.recentIrrigationReported) {
    knownFacts.push(
      input.recentIrrigationNote
        ? `Farmer reported recent irrigation (${input.recentIrrigationNote}).`
        : "Farmer reported recent irrigation.",
    );
  }

  if (input.farmerInput.waterAvailability) {
    knownFacts.push(
      `Farmer-reported water availability: ${input.farmerInput.waterAvailability}.`,
    );
  }

  if (input.farmerInput.fieldOverview) {
    knownFacts.push(
      `Farmer field note recorded: "${input.farmerInput.fieldOverview}" (used as context only; no disease diagnosis is inferred).`,
    );
  }

  if (seasonalValidation) {
    if (seasonalValidation.status === "unusual_needs_confirmation") {
      estimatedItems.push(
        `Regional crop calendar (${seasonalValidation.provenance}): ${seasonalValidation.advisoryMessage}`,
      );
      nextChecksForFarmer.push(
        "Confirm whether the planting/transplanting date or off-season planting is accurate.",
      );
    } else if (seasonalValidation.status === "consistent") {
      estimatedItems.push(
        `Regional crop calendar (${seasonalValidation.provenance}): ${seasonalValidation.advisoryMessage}`,
      );
    }
  }

  if (plantingDateInfo?.isApproximate && plantingDateInfo.rangeYmd) {
    estimatedItems.push(
      `Planting date "${plantingDateInfo.raw}" is approximate (${plantingDateInfo.rangeYmd.earliest} to ${plantingDateInfo.rangeYmd.latest}); never treated as an exact date.`,
    );
  } else if (plantingDateInfo?.precision === "relative_days" && plantingDateInfo.exactYmd) {
    knownFacts.push(
      `Farmer-reported planting date "${plantingDateInfo.raw}" resolved to ${plantingDateInfo.exactYmd} (${plantingDateInfo.timeZone}).`,
    );
  } else if (plantingDateInfo?.clarificationNeeded) {
    nextChecksForFarmer.push(
      plantingDateInfo.notes[0] ??
        "Please clarify the approximate month or week when the crop was planted.",
    );
  }

  if (estimatedStage?.estimatedStage) {
    const ageLabel =
      estimatedStage.daysSincePlanting !== null
        ? `${estimatedStage.daysSincePlanting} days since planting`
        : "approximate planting window";
    estimatedItems.push(
      `Estimated growth stage: ${estimatedStage.estimatedStage} (${ageLabel}, method: ${estimatedStage.plantingMethod}; age alone does not establish actual maturity).`,
    );
  }

  if (waterBalance) {
    estimatedItems.push(
      `Crop coefficient Kc range (${waterBalance.kcProvenance}): ${waterBalance.kcRange.min}–${waterBalance.kcRange.max}.`,
    );
    const hourlyEtc = waterBalance.hourly24h?.etcRangeMm ?? null;
    if (waterBalance.hourly24h && hourlyEtc) {
      const h = waterBalance.hourly24h;
      estimatedItems.push(
        `Next 24h (${h.windowStart} to ${h.windowEnd}) estimated atmospheric demand ETc: ${hourlyEtc.min}–${hourlyEtc.max} mm (${h.coveredEt0Hours}/${h.expectedHours} hourly ET0 intervals; not a measured soil-water deficit).`,
      );
    }
    const dailyEtc = waterBalance.dailyInformational?.etcRangeMm ?? null;
    if (
      waterBalance.hourly24h?.et0Coverage !== "complete" &&
      waterBalance.dailyInformational &&
      dailyEtc
    ) {
      const d = waterBalance.dailyInformational;
      estimatedItems.push(
        `Informational daily ETc estimate (${d.windowStart} to ${d.windowEnd}): ${dailyEtc.min}–${dailyEtc.max} mm (informational_estimate only; does not satisfy hourly ET0 requirements).`,
      );
    }
    if (waterBalance.previousHourEstimate?.precipitationMm !== null && waterBalance.previousHourEstimate) {
      estimatedItems.push(
        `Previous-hour model estimate (forecast_derived at ${waterBalance.previousHourEstimate.validAt}): ${waterBalance.previousHourEstimate.precipitationMm} mm (not a rain-gauge observation).`,
      );
    }
    if (waterBalance.currentProviderObservation?.rainfallMm !== null && waterBalance.currentProviderObservation) {
      knownFacts.push(
        `Provider-reported current rainfall (provider_reported at ${waterBalance.currentProviderObservation.observedAt}): ${waterBalance.currentProviderObservation.rainfallMm} mm.`,
      );
    }
  }

  for (const conflict of conflicts) {
    estimatedItems.push(`Evidence conflict (${conflict.code}): ${conflict.summary}`);
  }

  let decisionRationale = "";
  switch (outcome) {
    case "EXCESS_WATER_CONCERN":
      if (crop === "rice_paddy") {
        decisionRationale =
          "Potential excess-water concern for paddy: farmer-reported standing water is combined with either an estimated late-season stage or a fresh heavy-rainfall forecast signal. This is a potential concern rather than confirmed waterlogging, and no automatic drainage is prescribed.";
        nextChecksForFarmer.push(
          "Confirm whether the paddy crop is approaching harvest (growth stage is estimated from planting date only).",
          "Inspect bunds, field water level, and local drainage channels.",
        );
      } else {
        decisionRationale =
          "Potential excess-water concern based on farmer-reported field conditions (not independently verified): standing water or wet soil with a fresh heavy-rainfall forecast signal can pose a root-zone aeration risk for this crop. This does not diagnose waterlogging, root damage, or disease, and does not automatically prescribe drainage.";
        nextChecksForFarmer.push(
          "Inspect field conditions, surface ponding, and local drainage channels before taking any irrigation or drainage action.",
        );
        if (!input.locationConfirmed) {
          nextChecksForFarmer.push(
            "Share or confirm your farm location if you also need weather-based irrigation follow-up.",
          );
        }
      }
      break;

    case "INSUFFICIENT_INFORMATION":
      decisionRationale = isWeatherFreshOrAging
        ? "Essential confirmed location or supported crop information is missing, so no reliable irrigation decision can be issued."
        : "Weather data is missing, insufficient, or stale, so weather-based irrigation guidance cannot be issued reliably. Any farmer-reported field notes are preserved.";
      if (!input.locationConfirmed) {
        nextChecksForFarmer.push("Confirm the farm location before requesting weather-based irrigation advice.");
      }
      if (!isWeatherFreshOrAging) {
        nextChecksForFarmer.push("Fetch a fresh weather forecast and inspect soil conditions directly in the field.");
      }
      break;

    case "WAIT_AND_REASSESS":
      if (input.farmerInput.waterAvailability === "unavailable") {
        decisionRationale =
          "Irrigation is not recommended because water is currently reported as unavailable; focus on conserving moisture and monitoring for rain.";
      } else if (conflicts.length > 0) {
        decisionRationale =
          "Conflicting field and weather evidence was detected; both reports are preserved without assuming which is correct. Wait and verify field conditions before irrigating.";
        nextChecksForFarmer.push("Verify actual field wetness and recent rainfall in the field.");
      } else {
        decisionRationale =
          "Current field moisture, recent irrigation, paddy standing water, or expected near-term rainfall suggests waiting and reassessing after the forecast window. Effective rainfall remains uncertain.";
        nextChecksForFarmer.push("Re-check topsoil and below-surface root-zone moisture after the forecast window.");
      }
      break;

    case "CONDITIONAL_OPPORTUNITY":
      decisionRationale =
        "Conditions suggest irrigation may be needed if the root zone is dry, but one or more required verification inputs (such as a below-surface root-zone check, complete hourly ET0, planting date/stage, or confirmed water availability) are missing or partial.";
      if (input.rootZoneCondition !== "dry") {
        nextChecksForFarmer.push(
          "Check soil moisture a few inches below the surface by feel (no instruments needed) to verify whether the root zone is actually dry.",
        );
      }
      if (input.farmerInput.waterAvailability === "unknown" || !input.farmerInput.waterAvailability) {
        nextChecksForFarmer.push("Confirm whether irrigation water is currently available.");
      }
      break;

    case "IRRIGATION_RECOMMENDED":
      decisionRationale =
        "Confirmed dry topsoil and farmer-confirmed below-surface root-zone dryness, fresh complete hourly ET0, available water, and dry near-term weather support irrigating. Note that ETc is estimated atmospheric demand (not a measured soil-water deficit) and exact irrigation volume or pump duration cannot be determined without field and equipment specifications.";
      nextChecksForFarmer.push(
        "Verify subsurface moisture as you irrigate and avoid over-application; exact duration depends on your pump flow, method, and soil.",
      );
      break;
  }

  return {
    knownFacts,
    estimatedItems,
    missingItems: Array.from(new Set(missingItems)),
    decisionRationale,
    nextChecksForFarmer: Array.from(new Set(nextChecksForFarmer)),
  };
}
