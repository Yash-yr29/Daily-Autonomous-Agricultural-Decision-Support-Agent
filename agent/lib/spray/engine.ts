/**
 * Deterministic Spray Timing, Weather Risk & Harvest Safety Engine (Phase M2.1).
 *
 * Precedence:
 * 1. Conflicting authoritative label instructions -> INSUFFICIENT_INFORMATION
 * 2. Harvest / PHI conflict (Highest Safety Priority) -> DO_NOT_SPRAY (overrides weather)
 * 3. Weather dry-window / wind restriction -> DO_NOT_SPRAY
 * 4. Weather uncertainty, stale/partial data, or source disagreement -> WAIT_AND_RECHECK
 * 5. Missing essential inputs -> INSUFFICIENT_INFORMATION
 * 6. Unverified label source (farmer-reported / WhatsApp) -> INSUFFICIENT_INFORMATION (never CONDITIONS_SATISFIED)
 * 7. All checked verified restrictions satisfied -> CONDITIONS_SATISFIED (with non-guarantee disclaimer)
 */

import type { DataFreshness } from "../weather/index.ts";
import type {
  ExternalWeatherReport,
  SprayDecisionInput,
  SprayDecisionResult,
  SprayLabelSpec,
} from "./types.ts";

const DEFAULT_TIMEZONE = "Asia/Kolkata";
const CONDITION_NON_GUARANTEE_DISCLAIMER =
  "CONDITIONS_SATISFIED means the checked label, harvest, and weather restrictions appear satisfied; it is not an absolute guarantee of spray safety. Always verify the physical product label and field conditions before spraying.";

function isVerifiedLabelSource(label: SprayLabelSpec | null): boolean {
  return (
    label !== null &&
    (label.sourceType === "cibrc_verified" ||
      label.sourceType === "manufacturer_label_verified")
  );
}

export function formatCalendarDateInTimezone(
  date: Date,
  timeZone: string,
): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

export function addCalendarDaysToYmd(ymd: string, daysToAdd: number): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day + daysToAdd));
  if (
    dt.getUTCFullYear() !== year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day &&
    daysToAdd === 0
  ) {
    return null;
  }
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function computeEarliestPermissibleHarvestDate(
  sprayDateYmd: string,
  phiDays: number,
  convention: "elapsed_calendar_days" | "clear_days",
): string | null {
  if (!Number.isFinite(phiDays) || phiDays < 0) return null;
  const wholeDays = Math.ceil(phiDays);
  const offset = convention === "clear_days" ? wholeDays + 1 : wholeDays;
  return addCalendarDaysToYmd(sprayDateYmd, offset);
}

function getWorstFreshness(
  sources: Array<{ freshness: DataFreshness }>,
): DataFreshness {
  if (sources.length === 0) return "unknown";
  if (sources.some((s) => s.freshness === "stale")) return "stale";
  if (sources.some((s) => s.freshness === "unknown")) return "unknown";
  if (sources.some((s) => s.freshness === "aging")) return "aging";
  return "fresh";
}

function detectForecastDisagreements(
  input: SprayDecisionInput,
  expectedRainfallInDryWindowMm: number | null,
  maxRainProbInDryWindowPct: number | null,
): string[] {
  const reports: ExternalWeatherReport[] = input.externalWeatherReports ?? [];
  const disagreements: string[] = [];

  for (const report of reports) {
    if (report.sourceType === "unverified") {
      disagreements.push(
        `Unverified weather report from "${report.sourceName}" (${report.summary}) cannot be treated as authoritative.`,
      );
      continue;
    }

    const primaryRainLikely =
      (expectedRainfallInDryWindowMm !== null && expectedRainfallInDryWindowMm > 0) ||
      (maxRainProbInDryWindowPct !== null && maxRainProbInDryWindowPct >= 50);
    const primaryRainZero =
      expectedRainfallInDryWindowMm === 0 && maxRainProbInDryWindowPct === 0;

    if (report.rainExpected === true && !primaryRainLikely) {
      disagreements.push(
        `Weather source disagreement: "${report.sourceName}" (${report.sourceType}) expects rain (${report.summary}), whereas primary forecast shows ${maxRainProbInDryWindowPct ?? "unknown"}% rain probability and ${expectedRainfallInDryWindowMm ?? "unknown"} mm rainfall.`,
      );
    } else if (report.rainExpected === false && primaryRainLikely) {
      disagreements.push(
        `Weather source disagreement: "${report.sourceName}" (${report.sourceType}) expects dry weather, whereas primary forecast shows ${maxRainProbInDryWindowPct ?? "unknown"}% rain probability and ${expectedRainfallInDryWindowMm ?? "unknown"} mm rainfall.`,
      );
    } else if (
      report.rainProbabilityPct !== null &&
      maxRainProbInDryWindowPct !== null &&
      Math.abs(report.rainProbabilityPct - maxRainProbInDryWindowPct) >= 25
    ) {
      disagreements.push(
        `Weather probability divergence: "${report.sourceName}" reports ${report.rainProbabilityPct}% vs primary ${maxRainProbInDryWindowPct}%.`,
      );
    } else if (report.rainExpected === true && primaryRainZero) {
      disagreements.push(
        `Weather source disagreement: "${report.sourceName}" expects rain while primary forecast indicates 0 mm / 0%.`,
      );
    }
  }

  return disagreements;
}

export function evaluateSprayTiming(
  input: SprayDecisionInput,
  now: Date = new Date(),
): SprayDecisionResult {
  const farmTimezone = input.farmTimezone?.trim() || DEFAULT_TIMEZONE;
  const sprayTime = input.proposedSprayTimeIso
    ? new Date(input.proposedSprayTimeIso)
    : now;
  const effectiveSprayTime = Number.isNaN(sprayTime.getTime()) ? now : sprayTime;
  const evaluatedAt = now.toISOString();
  const proposedSprayDate = formatCalendarDateInTimezone(
    effectiveSprayTime,
    farmTimezone,
  );

  const label = input.label;
  const phiDays = label?.phiDays ?? null;
  const phiConvention = label?.phiCountingConvention ?? null;
  const earliestPermissibleHarvestDate =
    phiDays !== null && phiConvention !== null
      ? computeEarliestPermissibleHarvestDate(
          proposedSprayDate,
          phiDays,
          phiConvention,
        )
      : null;

  const expectedHarvestDate = input.harvest.expectedHarvestDate?.trim() || null;
  const spoilageDeadlineDate =
    input.harvest.spoilageDeadlineDays !== null &&
    Number.isFinite(input.harvest.spoilageDeadlineDays)
      ? addCalendarDaysToYmd(
          proposedSprayDate,
          Math.max(0, Math.floor(input.harvest.spoilageDeadlineDays)),
        )
      : null;

  const hasPhiConflict =
    phiDays !== null &&
    earliestPermissibleHarvestDate !== null &&
    (input.harvest.isReadyForHarvest === true ||
      (expectedHarvestDate !== null &&
        expectedHarvestDate < earliestPermissibleHarvestDate) ||
      (spoilageDeadlineDate !== null &&
        earliestPermissibleHarvestDate > spoilageDeadlineDate));

  // Weather window analysis
  const requiredDryWindowHours = label?.requiredDryWindowHours ?? null;
  const dryWindowEndIso =
    requiredDryWindowHours !== null && requiredDryWindowHours > 0
      ? new Date(
          effectiveSprayTime.getTime() + requiredDryWindowHours * 3_600_000,
        ).toISOString()
      : null;

  let expectedRainfallInDryWindowMm: number | null = null;
  let maxRainProbInDryWindowPct: number | null = null;
  let firstRainAt: string | null = input.weatherBrief?.rainOutlook.firstMeaningfulRain?.validAt ?? null;
  let maxWindSpeedInWindowKmh: number | null =
    input.weatherBrief?.wind.maxForecastSpeed24hKmh ??
    input.weatherBrief?.wind.currentSpeedKmh ??
    null;
  let missingHoursInDryWindow = 0;

  if (
    input.hourlyForecast24h &&
    input.hourlyForecast24h.length > 0 &&
    requiredDryWindowHours !== null &&
    requiredDryWindowHours > 0
  ) {
    const startMs = effectiveSprayTime.getTime();
    const endMs = startMs + requiredDryWindowHours * 3_600_000;
    const windowPoints = input.hourlyForecast24h.filter((pt) => {
      const t = Date.parse(pt.validAt);
      return Number.isFinite(t) && t >= startMs && t <= endMs;
    });

    if (windowPoints.length === 0) {
      missingHoursInDryWindow = Math.ceil(requiredDryWindowHours);
    } else {
      let rainSum = 0;
      let hasRainVal = false;
      let maxProb: number | null = null;
      let maxWind: number | null = null;
      let firstRainPoint: string | null = null;

      for (const pt of windowPoints) {
        if (pt.precipitationMm === null && pt.precipitationProbabilityPct === null) {
          missingHoursInDryWindow++;
        }
        if (pt.precipitationMm !== null) {
          hasRainVal = true;
          rainSum += pt.precipitationMm;
          if (pt.precipitationMm > 0 && !firstRainPoint) {
            firstRainPoint = pt.validAt;
          }
        }
        if (pt.precipitationProbabilityPct !== null) {
          maxProb =
            maxProb === null
              ? pt.precipitationProbabilityPct
              : Math.max(maxProb, pt.precipitationProbabilityPct);
          if (pt.precipitationProbabilityPct > 0 && !firstRainPoint) {
            firstRainPoint = pt.validAt;
          }
        }
        if (pt.windSpeedKmh !== null) {
          maxWind = maxWind === null ? pt.windSpeedKmh : Math.max(maxWind, pt.windSpeedKmh);
        }
      }

      expectedRainfallInDryWindowMm = hasRainVal
        ? Math.round(rainSum * 100) / 100
        : null;
      maxRainProbInDryWindowPct = maxProb;
      if (firstRainPoint) firstRainAt = firstRainPoint;
      if (maxWind !== null) maxWindSpeedInWindowKmh = maxWind;
    }
  } else if (input.weatherBrief) {
    const w =
      requiredDryWindowHours !== null && requiredDryWindowHours <= 6
        ? input.weatherBrief.rainOutlook.windows.next6h
        : requiredDryWindowHours !== null && requiredDryWindowHours <= 12
          ? input.weatherBrief.rainOutlook.windows.next12h
          : input.weatherBrief.rainOutlook.windows.next24h;
    expectedRainfallInDryWindowMm = w.totalExpectedRainfallMm;
    maxRainProbInDryWindowPct = w.maxProbabilityPct;
    missingHoursInDryWindow = w.missingHoursCount;
  }

  const forecastDisagreements = detectForecastDisagreements(
    input,
    expectedRainfallInDryWindowMm,
    maxRainProbInDryWindowPct,
  );

  const weatherSources = input.weatherBrief?.dataQuality.sources ?? [];
  const weatherFreshness = getWorstFreshness(weatherSources);
  const weatherStatus = input.weatherBrief?.dataQuality.status ?? "unavailable";
  const missingVariables = input.weatherBrief?.dataQuality.missingVariables ?? [];

  const farmerNotes: string[] = [];
  if (label && !isVerifiedLabelSource(label)) {
    farmerNotes.push(
      `Label parameters for "${label.productName}" came from ${label.sourceType} (${label.sourceReference}) and remain unverified.`,
    );
  }
  if (input.harvest.quantityDescription) {
    farmerNotes.push(`Harvest quantity: ${input.harvest.quantityDescription}`);
  }
  if (input.harvest.spoilageDeadlineDays !== null) {
    farmerNotes.push(
      `Farmer-reported spoilage deadline: ${input.harvest.spoilageDeadlineDays} day(s).`,
    );
  }

  const baseProvenance: SprayDecisionResult["provenance"] = {
    officialLabelRestrictions: {
      verified: isVerifiedLabelSource(label),
      sourceType: label?.sourceType ?? "missing",
      sourceReference: isVerifiedLabelSource(label) ? label!.sourceReference : null,
      publishedOrUpdatedAt: isVerifiedLabelSource(label)
        ? label!.publishedOrUpdatedAt
        : null,
      retrievedAt: isVerifiedLabelSource(label) ? label!.retrievedAt : null,
      phiDays: isVerifiedLabelSource(label) ? label!.phiDays : null,
      requiredDryWindowHours: isVerifiedLabelSource(label)
        ? label!.requiredDryWindowHours
        : null,
      reiHours: isVerifiedLabelSource(label) ? label!.reiHours : null,
      maxWindSpeedKmh: isVerifiedLabelSource(label)
        ? label!.maxWindSpeedKmh
        : null,
    },
    extensionGuidance: input.extensionGuidance ?? [],
    weatherSources: weatherSources.map((s) => ({
      provider: s.provider,
      fetchedAt: s.fetchedAt,
      forecastIssuedAt: s.forecastIssuedAt,
      freshness: s.freshness,
    })),
    farmerReportedInformation: {
      usedForConditionalCalculation: label !== null && !isVerifiedLabelSource(label),
      notes: farmerNotes,
    },
  };

  const baseHarvestAnalysis: SprayDecisionResult["harvestAnalysis"] = {
    isReadyForHarvest: input.harvest.isReadyForHarvest,
    phiDays,
    phiCountingConvention: phiConvention,
    earliestPermissibleHarvestDate,
    expectedHarvestDate,
    spoilageDeadlineDate,
    hasPhiConflict,
    postHarvestNote: hasPhiConflict
      ? "Prioritize harvesting the ready crop first. Spraying after harvest may be considered only if the remaining crop still needs treatment and all verified label and weather restrictions are satisfied (never assume partial harvest clears treated crop)."
      : null,
  };

  const baseWeatherAnalysis: SprayDecisionResult["weatherAnalysis"] = {
    requiredDryWindowHours,
    dryWindowEndIso,
    expectedRainfallInDryWindowMm,
    maxRainProbabilityInDryWindowPct: maxRainProbInDryWindowPct,
    firstRainAt,
    maxWindSpeedInWindowKmh,
    forecastDisagreements,
    weatherDataQuality: {
      status: weatherStatus,
      freshness: weatherFreshness,
      missingVariables,
      missingHoursInDryWindow,
    },
  };

  // 1. Conflicting authoritative label instructions
  if (label?.hasConflictingAuthoritativeSources) {
    return {
      outcome: "INSUFFICIENT_INFORMATION",
      reasonCode: "AUTHORITATIVE_LABEL_CONFLICT",
      evaluatedAt,
      farmTimezone,
      proposedSprayDate,
      summary:
        "Do not spray: authoritative product label instructions conflict.",
      reasons: [
        label.conflictDetails?.trim() ||
          "Conflicting authoritative label restrictions were reported for this product.",
      ],
      harvestAnalysis: baseHarvestAnalysis,
      weatherAnalysis: baseWeatherAnalysis,
      provenance: baseProvenance,
      missingInformation: ["Resolved authoritative product label"],
      followUpQuestions: [
        "Please check the exact printed label on your pesticide container for the crop and pest being treated.",
      ],
      disclaimer: CONDITION_NON_GUARANTEE_DISCLAIMER,
    };
  }

  // 2. Highest Priority: Harvest / PHI Conflict (overrides any favourable weather)
  if (hasPhiConflict) {
    const reasons: string[] = [
      `Label PHI is ${phiDays} day(s) (${phiConvention}), placing earliest permissible harvest on ${earliestPermissibleHarvestDate} (${farmTimezone}).`,
    ];
    if (input.harvest.isReadyForHarvest === true) {
      reasons.push("The crop/produce is already ready for harvest.");
    }
    if (spoilageDeadlineDate !== null) {
      reasons.push(
        `Farmer-reported spoilage deadline is ${spoilageDeadlineDate}, which conflicts with the required waiting period.`,
      );
    }
    if (expectedHarvestDate !== null) {
      reasons.push(
        `Expected harvest date (${expectedHarvestDate}) is earlier than ${earliestPermissibleHarvestDate}.`,
      );
    }
    if (!isVerifiedLabelSource(label)) {
      reasons.push(
        "Note: PHI value came from farmer-reported/unverified label details and still blocks spraying as a precaution.",
      );
    }

    return {
      outcome: "DO_NOT_SPRAY",
      reasonCode: "HARVEST_PHI_CONFLICT",
      evaluatedAt,
      farmTimezone,
      proposedSprayDate,
      summary:
        "Do not spray before resolving the harvest conflict. Prioritize harvesting first.",
      reasons,
      harvestAnalysis: baseHarvestAnalysis,
      weatherAnalysis: baseWeatherAnalysis,
      provenance: baseProvenance,
      missingInformation: [],
      followUpQuestions: [],
      disclaimer: CONDITION_NON_GUARANTEE_DISCLAIMER,
    };
  }

  // 3. Weather dry-window / wind restrictions
  if (
    requiredDryWindowHours !== null &&
    expectedRainfallInDryWindowMm !== null &&
    expectedRainfallInDryWindowMm > 0
  ) {
    return {
      outcome: "DO_NOT_SPRAY",
      reasonCode: "INSUFFICIENT_DRY_WINDOW",
      evaluatedAt,
      farmTimezone,
      proposedSprayDate,
      summary: `Do not spray: ${expectedRainfallInDryWindowMm} mm of rainfall is forecast within the required ${requiredDryWindowHours}-hour dry window.`,
      reasons: [
        `Required dry window ends at ${dryWindowEndIso}, but rainfall (${expectedRainfallInDryWindowMm} mm) is forecast starting around ${firstRainAt ?? "this window"}.`,
      ],
      harvestAnalysis: baseHarvestAnalysis,
      weatherAnalysis: baseWeatherAnalysis,
      provenance: baseProvenance,
      missingInformation: [],
      followUpQuestions: [],
      disclaimer: CONDITION_NON_GUARANTEE_DISCLAIMER,
    };
  }

  if (
    label?.maxWindSpeedKmh !== null &&
    label?.maxWindSpeedKmh !== undefined &&
    maxWindSpeedInWindowKmh !== null &&
    maxWindSpeedInWindowKmh > label.maxWindSpeedKmh
  ) {
    return {
      outcome: "DO_NOT_SPRAY",
      reasonCode: "HIGH_WIND_RESTRICTION",
      evaluatedAt,
      farmTimezone,
      proposedSprayDate,
      summary: `Do not spray: forecast wind speed (${maxWindSpeedInWindowKmh} km/h) exceeds the label limit (${label.maxWindSpeedKmh} km/h).`,
      reasons: [
        `Max forecast wind speed ${maxWindSpeedInWindowKmh} km/h > label limit ${label.maxWindSpeedKmh} km/h.`,
      ],
      harvestAnalysis: baseHarvestAnalysis,
      weatherAnalysis: baseWeatherAnalysis,
      provenance: baseProvenance,
      missingInformation: [],
      followUpQuestions: [],
      disclaimer: CONDITION_NON_GUARANTEE_DISCLAIMER,
    };
  }

  // 4. Missing essential inputs
  const missingInformation: string[] = [];
  const followUpQuestions: string[] = [];

  if (!input.crop.trim()) {
    missingInformation.push("crop");
    followUpQuestions.push("Which crop are you treating?");
  }
  if (!label) {
    missingInformation.push("product_label");
    followUpQuestions.push(
      "Which exact pesticide product and formulation are you using, and what PHI (days) and dry window (hours) are printed on its label?",
    );
  } else {
    if (label.phiDays === null) {
      missingInformation.push("label.phiDays");
      followUpQuestions.push(
        "What Pre-Harvest Interval (PHI / waiting period in days) is printed on the product label for this crop?",
      );
    }
    if (label.requiredDryWindowHours === null) {
      missingInformation.push("label.requiredDryWindowHours");
      followUpQuestions.push(
        "What rain-free dry window (in hours) does the product label specify after spraying?",
      );
    }
  }
  if (
    input.harvest.isReadyForHarvest === null &&
    expectedHarvestDate === null &&
    input.harvest.spoilageDeadlineDays === null
  ) {
    missingInformation.push("harvest_schedule");
    followUpQuestions.push(
      "Is the crop already ready or ripe for harvest, and when do you expect to harvest?",
    );
  }
  if (!input.weatherBrief) {
    missingInformation.push("weather_forecast");
    followUpQuestions.push(
      "What is your farm location (village, district, state or GPS coordinates) so I can check the forecast?",
    );
  }

  // 5. Weather uncertainty, stale/partial data, or source disagreement
  const hasWeatherUncertaintyOrDisagreement =
    forecastDisagreements.length > 0 ||
    (maxRainProbInDryWindowPct !== null && maxRainProbInDryWindowPct > 0) ||
    (input.weatherBrief !== null &&
      (weatherStatus === "low" ||
        weatherStatus === "insufficient" ||
        weatherFreshness === "stale" ||
        missingHoursInDryWindow > 0));

  if (hasWeatherUncertaintyOrDisagreement) {
    const reasons: string[] = [...forecastDisagreements];
    if (maxRainProbInDryWindowPct !== null && maxRainProbInDryWindowPct > 0) {
      reasons.push(
        `Primary forecast shows ${maxRainProbInDryWindowPct}% rain probability${firstRainAt ? ` (earliest around ${firstRainAt})` : ""} — rain is uncertain, not guaranteed, so a reliable ${requiredDryWindowHours ?? "required"}-hour dry window cannot be established.`,
      );
    }
    if (weatherStatus === "low" || weatherStatus === "insufficient") {
      reasons.push(`Weather data quality is ${weatherStatus}.`);
    }
    if (weatherFreshness === "stale") {
      reasons.push("Weather forecast data is stale.");
    }
    if (missingHoursInDryWindow > 0) {
      reasons.push(
        `${missingHoursInDryWindow} hour(s) in the dry window have missing rain data.`,
      );
    }

    return {
      outcome: "WAIT_AND_RECHECK",
      reasonCode: "WEATHER_UNCERTAINTY_OR_CONFLICT",
      evaluatedAt,
      farmTimezone,
      proposedSprayDate,
      summary:
        "Wait and recheck: a reliable dry window cannot be established due to rain risk, forecast uncertainty, or source disagreement.",
      reasons,
      harvestAnalysis: baseHarvestAnalysis,
      weatherAnalysis: baseWeatherAnalysis,
      provenance: baseProvenance,
      missingInformation,
      followUpQuestions,
      disclaimer: CONDITION_NON_GUARANTEE_DISCLAIMER,
    };
  }

  if (missingInformation.length > 0) {
    return {
      outcome: "INSUFFICIENT_INFORMATION",
      reasonCode: "MISSING_REQUIRED_INFORMATION",
      evaluatedAt,
      farmTimezone,
      proposedSprayDate,
      summary:
        "Insufficient verified information to evaluate spray timing safely.",
      reasons: [
        `Missing required details: ${missingInformation.join(", ")}.`,
      ],
      harvestAnalysis: baseHarvestAnalysis,
      weatherAnalysis: baseWeatherAnalysis,
      provenance: baseProvenance,
      missingInformation,
      followUpQuestions,
      disclaimer: CONDITION_NON_GUARANTEE_DISCLAIMER,
    };
  }

  // 6. Unverified label sources (farmer-reported / WhatsApp) can NEVER produce CONDITIONS_SATISFIED
  if (!isVerifiedLabelSource(label)) {
    return {
      outcome: "INSUFFICIENT_INFORMATION",
      reasonCode: "UNVERIFIED_LABEL_SOURCE",
      evaluatedAt,
      farmTimezone,
      proposedSprayDate,
      summary:
        "Label parameters are unverified and cannot authorize spraying. Confirm against an official CIBRC/product label.",
      reasons: [
        `Conditional harvest and weather checks passed, but label values came from an unverified source (${label?.sourceType}).`,
      ],
      harvestAnalysis: baseHarvestAnalysis,
      weatherAnalysis: baseWeatherAnalysis,
      provenance: baseProvenance,
      missingInformation: ["Verified official product label"],
      followUpQuestions: [
        "Please verify the PHI and dry-window hours directly from the printed manufacturer/CIBRC-approved product label.",
      ],
      disclaimer: CONDITION_NON_GUARANTEE_DISCLAIMER,
    };
  }

  // 7. All verified checks passed
  return {
    outcome: "CONDITIONS_SATISFIED",
    reasonCode: "CHECKED_CONDITIONS_SATISFIED",
    evaluatedAt,
    farmTimezone,
    proposedSprayDate,
    summary:
      "Checked harvest, label, and weather conditions appear satisfied for now.",
    reasons: [
      `Verified label (${label!.sourceReference}) PHI of ${phiDays} day(s) does not conflict with harvest schedule (earliest permissible harvest: ${earliestPermissibleHarvestDate}).`,
      `0 mm rainfall and 0% rain probability forecast within the ${requiredDryWindowHours}-hour dry window (until ${dryWindowEndIso}).`,
    ],
    harvestAnalysis: baseHarvestAnalysis,
    weatherAnalysis: baseWeatherAnalysis,
    provenance: baseProvenance,
    missingInformation: [],
    followUpQuestions: [],
    disclaimer: CONDITION_NON_GUARANTEE_DISCLAIMER,
  };
}
