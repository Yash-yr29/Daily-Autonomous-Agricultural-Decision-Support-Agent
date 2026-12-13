/**
 * Intelligent Deterministic Hourly Spray Scheduler (Phase M2.2 + M2.2.1).
 *
 * - Consumes actual hourly forecast records only (never fabricates hours from daily7d).
 * - Uses farmer-provided instructions exclusively (tagged `farmer_reported`, unverified).
 * - Separates three near-term weather perspectives: previousHour (forecast_derived/unavailable),
 *   currentConditions (provider_reported/unavailable), nextHourForecast (forecast_derived/unavailable).
 * - Supports urgency (LOW | NORMAL | HIGH | CRITICAL), farmerReportedRainfall, and fertilizer guard.
 * - Preserves M2.1 timezone-aware PHI and harvest conflict precedence.
 */

import type {
  DataFreshness,
  HourlyForecastPoint,
  WeatherBrief,
  WeatherObservation,
} from "../weather/index.ts";
import {
  addCalendarDaysToYmd,
  computeEarliestPermissibleHarvestDate,
  formatCalendarDateInTimezone,
} from "./engine.ts";
import type {
  ApplicationCategory,
  ConditionalOpportunityInfo,
  ExternalWeatherReport,
  FarmerReportedRainfall,
  HarvestScheduleInput,
  MissingDataClassification,
  NearTermWeatherPerspective,
  NearTermWeatherSummary,
  PhiCountingConvention,
  SprayDecisionOutcome,
  SprayUrgency,
} from "./types.ts";

const DEFAULT_TIMEZONE = "Asia/Kolkata";
const DEFAULT_RAIN_PROBABILITY_THRESHOLD_PCT = 40;
const SUGGESTED_RECHECK_NOTE =
  "The next recheck time is a suggested time to check for an updated forecast. It does not guarantee that the weather provider will have published new forecast data by then.";
const CONDITIONAL_DISCLAIMER =
  "CONDITIONS_SATISFIED means the farmer-supplied instructions and available hourly forecast checks appear satisfied; it is not an official safety certification or guarantee. Farmer-provided instructions remain unverified.";

export interface FarmerSprayInstructions {
  requiredDryWindowHours: number | null;
  rainRestrictions?: string | null;
  maxWindSpeedKmh: number | null;
  windDescription?: string | null;
  windIncludesGusts?: boolean | null;
  phiDays: number | null;
  phiCountingConvention?: PhiCountingConvention | null;
  reiHours?: number | null;
  timingRestrictions?: {
    allowedStartHourLocal?: number;
    allowedEndHourLocal?: number;
    note?: string;
  } | null;
}

export interface SprayScheduleInput {
  crop: string;
  /** Optional context only; never used to infer instructions. */
  pesticideName?: string | null;
  applicationCategory?: ApplicationCategory;
  urgency?: SprayUrgency | null;
  purpose?: string | null;
  farmerReportedRainfall?: FarmerReportedRainfall | null;
  instructions: FarmerSprayInstructions;
  harvest: HarvestScheduleInput;
  farmTimezone?: string;
  hourlyForecast: HourlyForecastPoint[];
  weatherBrief: WeatherBrief | null;
  currentObservation?: WeatherObservation | null;
  previousHourForecastDerived?: HourlyForecastPoint | null;
  externalWeatherReports?: ExternalWeatherReport[];
  unstableWeatherHours?: number | null;
  rainProbabilityThresholdPct?: number;
}

export type ScheduleReasonCode =
  | "FERTILIZER_SCHEDULING_NOT_SUPPORTED"
  | "MISSING_OR_AMBIGUOUS_INSTRUCTIONS"
  | "HARVEST_PHI_CONFLICT"
  | "INSUFFICIENT_DRY_WINDOW"
  | "RAIN_PROBABILITY_THRESHOLD_EXCEEDED"
  | "HIGH_WIND_RESTRICTION"
  | "MISSING_GUST_DATA"
  | "WEATHER_UNCERTAINTY_OR_CONFLICT"
  | "NO_SUITABLE_WINDOW_IN_HORIZON"
  | "CONDITIONS_SATISFIED";

export interface CandidateWindowEvaluation {
  candidateTimeIso: string;
  dryWindowEndIso: string;
  status: "suitable" | "blocked" | "wait";
  reasonCode: string;
  maxRainProbabilityPct: number | null;
  totalRainfallMm: number | null;
  maxWindSpeedKmh: number | null;
  maxWindGustKmh: number | null;
}

export interface SprayScheduleResult {
  outcome: SprayDecisionOutcome;
  reasonCode: ScheduleReasonCode;
  evaluatedAt: string;
  farmTimezone: string;
  applicationCategory: ApplicationCategory;
  urgency: SprayUrgency | null;
  purpose: string | null;
  pesticideName: string | null;
  instructionProvenance: "farmer_reported";
  instructionsVerified: false;
  farmerReportedRainfall: {
    status: FarmerReportedRainfall;
    dataType: "farmer_reported";
    disagreesWithProviderOrForecast: boolean;
    disagreementNote: string | null;
  } | null;
  summary: string;
  reasons: string[];
  earliestSuitableApplicationIso: string | null;
  recommendedApplicationDate: string | null;
  nextRecheckAtIso: string | null;
  recheckNote: string | null;
  conditionalOpportunity: ConditionalOpportunityInfo | null;
  rainProbabilityThresholdPct: number;
  evaluatedHorizonHours: number;
  hourlyWindowCountEvaluated: number;
  hourlyGustDataAvailable: boolean;
  nearTermWeather: NearTermWeatherSummary;
  missingDataClassification: MissingDataClassification;
  harvestAssessment: {
    isReadyForHarvest: boolean | null;
    phiDays: number | null;
    phiCountingConvention: PhiCountingConvention | null;
    earliestPermissibleHarvestDate: string | null;
    expectedHarvestDate: string | null;
    spoilageDeadlineDate: string | null;
    hasPhiConflict: boolean;
  };
  weatherSummary: {
    firstCandidateRainProbabilityPct: number | null;
    firstCandidateRainfallMm: number | null;
    firstCandidateMaxWindKmh: number | null;
    firstCandidateMaxGustKmh: number | null;
    forecastDisagreements: string[];
    freshness: DataFreshness;
  };
  missingInformation: string[];
  followUpQuestions: string[];
  disclaimer: string;
}

function getLocalHour(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    hour12: false,
  }).formatToParts(date);
  return Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
}

function getWorstFreshness(weatherBrief: WeatherBrief | null): DataFreshness {
  const sources = weatherBrief?.dataQuality.sources ?? [];
  if (sources.length === 0) return "unknown";
  if (sources.some((s) => s.freshness === "stale")) return "stale";
  if (sources.some((s) => s.freshness === "unknown")) return "unknown";
  if (sources.some((s) => s.freshness === "aging")) return "aging";
  return "fresh";
}

function hasPhiConflictForDate(
  sprayDateYmd: string,
  phiDays: number,
  convention: PhiCountingConvention,
  harvest: HarvestScheduleInput,
): {
  conflict: boolean;
  earliestPermissibleHarvestDate: string | null;
  spoilageDeadlineDate: string | null;
} {
  const earliestPermissibleHarvestDate = computeEarliestPermissibleHarvestDate(
    sprayDateYmd,
    phiDays,
    convention,
  );
  const spoilageDeadlineDate =
    harvest.spoilageDeadlineDays !== null &&
    Number.isFinite(harvest.spoilageDeadlineDays)
      ? addCalendarDaysToYmd(
          sprayDateYmd,
          Math.max(0, Math.floor(harvest.spoilageDeadlineDays)),
        )
      : null;

  const conflict =
    earliestPermissibleHarvestDate !== null &&
    (harvest.isReadyForHarvest === true ||
      (harvest.expectedHarvestDate !== null &&
        harvest.expectedHarvestDate.trim() !== "" &&
        harvest.expectedHarvestDate.trim() < earliestPermissibleHarvestDate) ||
      (spoilageDeadlineDate !== null &&
        earliestPermissibleHarvestDate > spoilageDeadlineDate));

  return { conflict, earliestPermissibleHarvestDate, spoilageDeadlineDate };
}

function buildNearTermWeather(
  input: SprayScheduleInput,
  now: Date,
): NearTermWeatherSummary {
  const forecastFreshness =
    input.weatherBrief?.dataQuality.sources.find((s) =>
      s.provider === "open-meteo" && s.forecastIssuedAt !== null,
    )?.freshness ?? getWorstFreshness(input.weatherBrief);

  const prev = input.previousHourForecastDerived ?? null;
  const previousHour: NearTermWeatherPerspective = prev
    ? {
        dataType: "forecast_derived",
        source: "open-meteo:/v1/forecast#past_hours=1",
        timestamp: prev.validAt,
        freshness: forecastFreshness,
        precipitationMm: prev.precipitationMm,
        precipitationProbabilityPct: prev.precipitationProbabilityPct,
        windSpeedKmh: prev.windSpeedKmh,
        windGustKmh: prev.windGustKmh,
        temperatureC: prev.temperatureC,
        missingVariables: [
          ...(prev.precipitationMm === null ? ["precipitationMm"] : []),
          ...(prev.windSpeedKmh === null ? ["windSpeedKmh"] : []),
          ...(prev.windGustKmh === null ? ["windGustKmh"] : []),
          ...(prev.temperatureC === null ? ["temperatureC"] : []),
        ],
        note: "Model/forecast-derived previous hour estimate (not a physical rain-gauge observation).",
      }
    : {
        dataType: "unavailable",
        source: null,
        timestamp: null,
        freshness: "unknown",
        precipitationMm: null,
        precipitationProbabilityPct: null,
        windSpeedKmh: null,
        windGustKmh: null,
        temperatureC: null,
        missingVariables: [
          "previousHour.precipitationMm",
          "previousHour.windSpeedKmh",
          "previousHour.windGustKmh",
          "previousHour.temperatureC",
        ],
        note: "Previous-hour weather data is unavailable.",
      };

  const obs = input.currentObservation ?? null;
  const currentFromBrief = input.weatherBrief;
  const currentConditions: NearTermWeatherPerspective = obs
    ? {
        dataType: "provider_reported",
        source: obs.source.sourceReference,
        timestamp: obs.observedAt,
        freshness: obs.source.freshness,
        precipitationMm: obs.rainfallMm,
        precipitationProbabilityPct: null,
        windSpeedKmh: obs.windSpeedKmh,
        windGustKmh: obs.windGustKmh,
        temperatureC: obs.temperatureC,
        missingVariables: [
          ...(obs.rainfallMm === null ? ["rainfallMm"] : []),
          ...(obs.windSpeedKmh === null ? ["windSpeedKmh"] : []),
          ...(obs.windGustKmh === null ? ["windGustKmh"] : []),
          ...(obs.temperatureC === null ? ["temperatureC"] : []),
        ],
        note: "Provider-reported grid conditions (not a direct on-farm sensor or official IMD observation).",
      }
    : currentFromBrief
      ? {
          dataType: "provider_reported",
          source: "open-meteo:/v1/forecast#current",
          timestamp: currentFromBrief.generatedAt,
          freshness: getWorstFreshness(currentFromBrief),
          precipitationMm: null,
          precipitationProbabilityPct: null,
          windSpeedKmh: currentFromBrief.wind.currentSpeedKmh,
          windGustKmh: currentFromBrief.wind.currentGustKmh,
          temperatureC: currentFromBrief.temperature.currentC,
          missingVariables: [
            "current.rainfallMm",
            ...(currentFromBrief.wind.currentGustKmh === null
              ? ["current.windGustKmh"]
              : []),
          ],
          note: "Provider-reported conditions from WeatherBrief (rainfall observation unavailable).",
        }
      : {
          dataType: "unavailable",
          source: null,
          timestamp: null,
          freshness: "unknown",
          precipitationMm: null,
          precipitationProbabilityPct: null,
          windSpeedKmh: null,
          windGustKmh: null,
          temperatureC: null,
          missingVariables: [
            "current.rainfallMm",
            "current.windSpeedKmh",
            "current.temperatureC",
          ],
          note: "Current provider-reported conditions are unavailable.",
        };

  const nowMs = now.getTime();
  const futureHourlyPoints = input.hourlyForecast
    .map((pt) => ({ pt, ms: Date.parse(pt.validAt) }))
    .filter((item) => Number.isFinite(item.ms) && item.ms > nowMs)
    .sort((a, b) => a.ms - b.ms);
  const next = futureHourlyPoints[0]?.pt ?? null;
  const nextHourForecast: NearTermWeatherPerspective = next
    ? {
        dataType: "forecast_derived",
        source: "open-meteo:/v1/forecast#hourly",
        timestamp: next.validAt,
        freshness: forecastFreshness,
        precipitationMm: next.precipitationMm,
        precipitationProbabilityPct: next.precipitationProbabilityPct,
        windSpeedKmh: next.windSpeedKmh,
        windGustKmh: next.windGustKmh,
        temperatureC: next.temperatureC,
        missingVariables: [
          ...(next.precipitationMm === null ? ["precipitationMm"] : []),
          ...(next.precipitationProbabilityPct === null
            ? ["precipitationProbabilityPct"]
            : []),
          ...(next.windSpeedKmh === null ? ["windSpeedKmh"] : []),
          ...(next.windGustKmh === null ? ["windGustKmh"] : []),
        ],
        note: "Next-hour forecast estimate (distinct from observed conditions).",
      }
    : {
        dataType: "unavailable",
        source: null,
        timestamp: null,
        freshness: "unknown",
        precipitationMm: null,
        precipitationProbabilityPct: null,
        windSpeedKmh: null,
        windGustKmh: null,
        temperatureC: null,
        missingVariables: [
          "nextHour.precipitationMm",
          "nextHour.precipitationProbabilityPct",
          "nextHour.windSpeedKmh",
        ],
        note: "Next-hour hourly forecast is unavailable.",
      };

  return { previousHour, currentConditions, nextHourForecast };
}

function evaluateFarmerReportedRainfall(
  status: FarmerReportedRainfall | null | undefined,
  nearTerm: NearTermWeatherSummary,
  rainThresholdPct: number,
): {
  info: SprayScheduleResult["farmerReportedRainfall"];
  hasDisagreement: boolean;
  disagreementText: string | null;
} {
  if (!status) {
    return { info: null, hasDisagreement: false, disagreementText: null };
  }

  const nextRainMm = nearTerm.nextHourForecast.precipitationMm;
  const nextProbPct = nearTerm.nextHourForecast.precipitationProbabilityPct;
  const currentRainMm = nearTerm.currentConditions.precipitationMm;

  const forecastPredictsRain =
    (nextRainMm !== null && nextRainMm > 0) ||
    (nextProbPct !== null && nextProbPct >= rainThresholdPct) ||
    (currentRainMm !== null && currentRainMm > 0);
  const forecastPredictsDry =
    (nextRainMm === 0 && nextProbPct !== null && nextProbPct < rainThresholdPct) &&
    (currentRainMm === null || currentRainMm === 0);

  let disagrees = false;
  let disagreementNote: string | null = null;

  if (status === "NOT_RAINING" && forecastPredictsRain) {
    disagrees = true;
    disagreementNote = `Farmer reports NOT_RAINING, but provider/next-hour forecast indicates rain risk (${nextRainMm ?? 0} mm, ${nextProbPct ?? "unknown"}% probability).`;
  } else if (status === "RAINING" && forecastPredictsDry) {
    disagrees = true;
    disagreementNote = `Farmer reports RAINING at the field, whereas provider/next-hour forecast shows dry conditions (${nextRainMm ?? 0} mm, ${nextProbPct ?? 0}%).`;
  }

  return {
    info: {
      status,
      dataType: "farmer_reported",
      disagreesWithProviderOrForecast: disagrees,
      disagreementNote,
    },
    hasDisagreement: disagrees,
    disagreementText: disagreementNote,
  };
}

export function schedulePesticideApplication(
  input: SprayScheduleInput,
  now: Date = new Date(),
): SprayScheduleResult {
  const farmTimezone = input.farmTimezone?.trim() || DEFAULT_TIMEZONE;
  const evaluatedAt = now.toISOString();
  const rainThresholdPct =
    input.rainProbabilityThresholdPct ?? DEFAULT_RAIN_PROBABILITY_THRESHOLD_PCT;
  const pesticideName = input.pesticideName?.trim() || null;
  const applicationCategory: ApplicationCategory =
    input.applicationCategory ?? "pesticide";
  const urgency: SprayUrgency | null = input.urgency ?? null;
  const purpose = input.purpose?.trim() || null;
  const phiConvention: PhiCountingConvention =
    input.instructions.phiCountingConvention ?? "elapsed_calendar_days";

  const nearTermWeather = buildNearTermWeather(input, now);
  const farmerRainEval = evaluateFarmerReportedRainfall(
    input.farmerReportedRainfall,
    nearTermWeather,
    rainThresholdPct,
  );

  const missingDataClassification: MissingDataClassification = {
    essential: [],
    contextual: [
      ...(nearTermWeather.previousHour.dataType === "unavailable"
        ? ["previousHour.weather"]
        : []),
      ...(urgency === null ? ["urgency"] : []),
    ],
    nonEssential: [...nearTermWeather.previousHour.missingVariables],
  };

  const todayYmd = formatCalendarDateInTimezone(now, farmTimezone);
  const initialPhi =
    applicationCategory === "pesticide" && input.instructions.phiDays !== null
      ? hasPhiConflictForDate(
          todayYmd,
          input.instructions.phiDays,
          phiConvention,
          input.harvest,
        )
      : {
          conflict: false,
          earliestPermissibleHarvestDate: null,
          spoilageDeadlineDate:
            input.harvest.spoilageDeadlineDays !== null
              ? addCalendarDaysToYmd(
                  todayYmd,
                  Math.max(0, Math.floor(input.harvest.spoilageDeadlineDays)),
                )
              : null,
        };

  const hourlyGustDataAvailable = input.hourlyForecast.some(
    (h) => h.windGustKmh !== null,
  );
  const freshness = getWorstFreshness(input.weatherBrief);
  const forecastDisagreements: string[] = [];
  if (farmerRainEval.disagreementText) {
    forecastDisagreements.push(farmerRainEval.disagreementText);
  }
  if (input.weatherBrief && input.hourlyForecast.length > 0) {
    for (const rep of input.externalWeatherReports ?? []) {
      if (rep.rainExpected === true) {
        forecastDisagreements.push(
          `External source "${rep.sourceName}" (${rep.sourceType}) expects rain: ${rep.summary}`,
        );
      }
    }
  }

  const baseHarvestAssessment = {
    isReadyForHarvest: input.harvest.isReadyForHarvest,
    phiDays:
      applicationCategory === "pesticide" ? input.instructions.phiDays : null,
    phiCountingConvention:
      applicationCategory === "pesticide" && input.instructions.phiDays !== null
        ? phiConvention
        : null,
    earliestPermissibleHarvestDate: initialPhi.earliestPermissibleHarvestDate,
    expectedHarvestDate: input.harvest.expectedHarvestDate,
    spoilageDeadlineDate: initialPhi.spoilageDeadlineDate,
    hasPhiConflict: initialPhi.conflict,
  };

  const baseWeatherSummary = {
    firstCandidateRainProbabilityPct:
      input.hourlyForecast[0]?.precipitationProbabilityPct ?? null,
    firstCandidateRainfallMm: input.hourlyForecast[0]?.precipitationMm ?? null,
    firstCandidateMaxWindKmh: input.hourlyForecast[0]?.windSpeedKmh ?? null,
    firstCandidateMaxGustKmh: input.hourlyForecast[0]?.windGustKmh ?? null,
    forecastDisagreements,
    freshness,
  };

  // 0. Fertilizer category guard (M2.3 future scope; never apply pesticide PHI rules to fertilizers)
  if (applicationCategory === "fertilizer") {
    return {
      outcome: "INSUFFICIENT_INFORMATION",
      reasonCode: "FERTILIZER_SCHEDULING_NOT_SUPPORTED",
      evaluatedAt,
      farmTimezone,
      applicationCategory,
      urgency,
      purpose,
      pesticideName,
      instructionProvenance: "farmer_reported",
      instructionsVerified: false,
      farmerReportedRainfall: farmerRainEval.info,
      summary:
        "Dedicated fertilizer application scheduling is not supported in this phase (pesticide safety rules cannot be reused for fertilizers).",
      reasons: [
        "This scheduler enforces pesticide PHI, dry-window, and drift rules and cannot be applied to fertilizer applications.",
      ],
      earliestSuitableApplicationIso: null,
      recommendedApplicationDate: null,
      nextRecheckAtIso: null,
      recheckNote: null,
      conditionalOpportunity: null,
      rainProbabilityThresholdPct: rainThresholdPct,
      evaluatedHorizonHours: input.hourlyForecast.length,
      hourlyWindowCountEvaluated: 0,
      hourlyGustDataAvailable,
      nearTermWeather,
      missingDataClassification,
      harvestAssessment: baseHarvestAssessment,
      weatherSummary: baseWeatherSummary,
      missingInformation: ["fertilizer_application_engine"],
      followUpQuestions: [],
      disclaimer: CONDITIONAL_DISCLAIMER,
    };
  }

  // 1. Precedence 1: Missing or ambiguous essential farmer instructions
  const missingInformation: string[] = [];
  const followUpQuestions: string[] = [];

  if (!input.crop.trim()) {
    missingInformation.push("crop");
    missingDataClassification.essential.push("crop");
    followUpQuestions.push("Which crop are you treating?");
  }
  if (
    input.instructions.requiredDryWindowHours === null ||
    !Number.isFinite(input.instructions.requiredDryWindowHours) ||
    input.instructions.requiredDryWindowHours <= 0
  ) {
    missingInformation.push("instructions.requiredDryWindowHours");
    missingDataClassification.essential.push("instructions.requiredDryWindowHours");
    followUpQuestions.push(
      "How many rain-free hours (dry window) do your label instructions require after spraying?",
    );
  }
  if (
    input.instructions.maxWindSpeedKmh === null ||
    !Number.isFinite(input.instructions.maxWindSpeedKmh) ||
    input.instructions.maxWindSpeedKmh <= 0
  ) {
    missingInformation.push("instructions.maxWindSpeedKmh");
    missingDataClassification.essential.push("instructions.maxWindSpeedKmh");
    if (input.instructions.windDescription?.trim()) {
      followUpQuestions.push(
        `You mentioned "${input.instructions.windDescription.trim()}" for wind — what is the exact maximum permitted wind speed in km/h from your instructions?`,
      );
    } else {
      followUpQuestions.push(
        "What is the maximum permitted wind speed (in km/h) in your application instructions?",
      );
    }
  }
  if (
    input.instructions.phiDays === null ||
    !Number.isFinite(input.instructions.phiDays) ||
    input.instructions.phiDays < 0
  ) {
    missingInformation.push("instructions.phiDays");
    missingDataClassification.essential.push("instructions.phiDays");
    followUpQuestions.push(
      "What is the Pre-Harvest Interval (PHI in days) in your application instructions?",
    );
  }
  if (
    input.harvest.isReadyForHarvest === null &&
    !input.harvest.expectedHarvestDate?.trim() &&
    input.harvest.spoilageDeadlineDays === null
  ) {
    missingInformation.push("harvest_schedule");
    missingDataClassification.essential.push("harvest_schedule");
    followUpQuestions.push(
      "Is the crop already ready for harvest, and when do you expect to harvest?",
    );
  }

  // Ask concisely for urgency if not provided (without blocking valid checks)
  if (urgency === null) {
    followUpQuestions.push(
      "How urgent is this application (LOW, NORMAL, HIGH, or CRITICAL)?",
    );
  }

  // Harvest/PHI conflict overrides urgency and everything else
  if (initialPhi.conflict) {
    return {
      outcome: "DO_NOT_SPRAY",
      reasonCode: "HARVEST_PHI_CONFLICT",
      evaluatedAt,
      farmTimezone,
      applicationCategory,
      urgency,
      purpose,
      pesticideName,
      instructionProvenance: "farmer_reported",
      instructionsVerified: false,
      farmerReportedRainfall: farmerRainEval.info,
      summary:
        "Do not spray: applying now conflicts with your harvest schedule and Pre-Harvest Interval (PHI).",
      reasons: [
        `Farmer-provided PHI is ${input.instructions.phiDays} day(s) (${phiConvention}), placing earliest permissible harvest on ${initialPhi.earliestPermissibleHarvestDate}.`,
      ],
      earliestSuitableApplicationIso: null,
      recommendedApplicationDate: null,
      nextRecheckAtIso: null,
      recheckNote: null,
      conditionalOpportunity: null,
      rainProbabilityThresholdPct: rainThresholdPct,
      evaluatedHorizonHours: input.hourlyForecast.length,
      hourlyWindowCountEvaluated: 0,
      hourlyGustDataAvailable,
      nearTermWeather,
      missingDataClassification,
      harvestAssessment: baseHarvestAssessment,
      weatherSummary: baseWeatherSummary,
      missingInformation,
      followUpQuestions: [],
      disclaimer: CONDITIONAL_DISCLAIMER,
    };
  }

  if (missingInformation.length > 0) {
    return {
      outcome: "INSUFFICIENT_INFORMATION",
      reasonCode: "MISSING_OR_AMBIGUOUS_INSTRUCTIONS",
      evaluatedAt,
      farmTimezone,
      applicationCategory,
      urgency,
      purpose,
      pesticideName,
      instructionProvenance: "farmer_reported",
      instructionsVerified: false,
      farmerReportedRainfall: farmerRainEval.info,
      summary:
        "Missing or ambiguous application instructions. Please provide the exact numeric limits before scheduling.",
      reasons: [
        `Missing or ambiguous required details: ${missingInformation.join(", ")}.`,
      ],
      earliestSuitableApplicationIso: null,
      recommendedApplicationDate: null,
      nextRecheckAtIso: null,
      recheckNote: null,
      conditionalOpportunity: null,
      rainProbabilityThresholdPct: rainThresholdPct,
      evaluatedHorizonHours: input.hourlyForecast.length,
      hourlyWindowCountEvaluated: 0,
      hourlyGustDataAvailable,
      nearTermWeather,
      missingDataClassification,
      harvestAssessment: baseHarvestAssessment,
      weatherSummary: baseWeatherSummary,
      missingInformation,
      followUpQuestions,
      disclaimer: CONDITIONAL_DISCLAIMER,
    };
  }

  const recheckHours = urgency === "HIGH" || urgency === "CRITICAL" ? 2 : 6;

  // 2. Check weather data availability & freshness
  if (
    !input.weatherBrief ||
    input.hourlyForecast.length === 0 ||
    freshness === "stale" ||
    input.weatherBrief.dataQuality.status === "insufficient"
  ) {
    missingDataClassification.essential.push("hourlyForecast");
    const nextRecheck = new Date(
      now.getTime() + recheckHours * 3_600_000,
    ).toISOString();
    return {
      outcome: "WAIT_AND_RECHECK",
      reasonCode: "WEATHER_UNCERTAINTY_OR_CONFLICT",
      evaluatedAt,
      farmTimezone,
      applicationCategory,
      urgency,
      purpose,
      pesticideName,
      instructionProvenance: "farmer_reported",
      instructionsVerified: false,
      farmerReportedRainfall: farmerRainEval.info,
      summary:
        "Wait and recheck: hourly weather forecast data is missing, stale, or insufficient.",
      reasons: [
        !input.weatherBrief || input.hourlyForecast.length === 0
          ? "No hourly forecast records are available for the confirmed farm location."
          : "Hourly weather forecast is stale or insufficient.",
      ],
      earliestSuitableApplicationIso: null,
      recommendedApplicationDate: null,
      nextRecheckAtIso: nextRecheck,
      recheckNote: SUGGESTED_RECHECK_NOTE,
      conditionalOpportunity: null,
      rainProbabilityThresholdPct: rainThresholdPct,
      evaluatedHorizonHours: input.hourlyForecast.length,
      hourlyWindowCountEvaluated: 0,
      hourlyGustDataAvailable,
      nearTermWeather,
      missingDataClassification,
      harvestAssessment: baseHarvestAssessment,
      weatherSummary: baseWeatherSummary,
      missingInformation:
        !input.weatherBrief ? ["confirmed_farm_location_weather"] : ["hourlyForecast"],
      followUpQuestions: !input.weatherBrief
        ? ["Please share your farm location (village/district/state or GPS) so I can fetch hourly weather."]
        : [],
      disclaimer: CONDITIONAL_DISCLAIMER,
    };
  }

  const dryWindowHours = input.instructions.requiredDryWindowHours!;
  const maxWindKmh = input.instructions.maxWindSpeedKmh!;
  const phiDays = input.instructions.phiDays!;
  const requireGusts = input.instructions.windIncludesGusts === true;
  const unstableCutoffMs =
    input.unstableWeatherHours && input.unstableWeatherHours > 0
      ? now.getTime() + input.unstableWeatherHours * 3_600_000
      : now.getTime();

  const evaluations: CandidateWindowEvaluation[] = [];
  let sawRainInDryWindow = false;
  let sawRainProbAtOrAboveThreshold = false;
  let sawHighWind = false;
  let sawMissingGusts = false;
  let sawMissingHourlyData = false;
  let sawIncompleteHorizon = false;
  let sawPhiConflictInAll = true;
  let firstConditionalGustCandidate: {
    validAt: string;
    passedChecks: string[];
  } | null = null;
  let firstCandidateMetrics: {
    prob: number | null;
    rainMm: number | null;
    wind: number | null;
    gust: number | null;
  } | null = null;

  for (let i = 0; i < input.hourlyForecast.length; i++) {
    const candidate = input.hourlyForecast[i]!;
    const startMs = Date.parse(candidate.validAt);
    if (!Number.isFinite(startMs)) continue;

    // Respect farmer-reported unstable period ONLY when explicitly supplied
    if (startMs < unstableCutoffMs) {
      continue;
    }

    // If farmer explicitly reports RAINING right now, do not approve immediate hour i === 0
    if (
      i === 0 &&
      input.farmerReportedRainfall === "RAINING" &&
      Math.abs(startMs - now.getTime()) < 3_600_000
    ) {
      sawRainInDryWindow = true;
      evaluations.push({
        candidateTimeIso: candidate.validAt,
        dryWindowEndIso: new Date(startMs + dryWindowHours * 3_600_000).toISOString(),
        status: "blocked",
        reasonCode: "FARMER_REPORTED_RAINING",
        maxRainProbabilityPct: candidate.precipitationProbabilityPct,
        totalRainfallMm: candidate.precipitationMm,
        maxWindSpeedKmh: candidate.windSpeedKmh,
        maxWindGustKmh: candidate.windGustKmh,
      });
      continue;
    }

    // Respect timing restrictions (local hours)
    if (input.instructions.timingRestrictions) {
      const localHour = getLocalHour(new Date(startMs), farmTimezone);
      const { allowedStartHourLocal, allowedEndHourLocal } =
        input.instructions.timingRestrictions;
      if (
        allowedStartHourLocal !== undefined &&
        localHour < allowedStartHourLocal
      ) {
        continue;
      }
      if (
        allowedEndHourLocal !== undefined &&
        localHour > allowedEndHourLocal
      ) {
        continue;
      }
    }

    const dryWindowEndMs = startMs + dryWindowHours * 3_600_000;
    const dryWindowEndIso = new Date(dryWindowEndMs).toISOString();

    // Check PHI against the proposed application date
    const candidateDateYmd = formatCalendarDateInTimezone(
      new Date(startMs),
      farmTimezone,
    );
    const phiCheck = hasPhiConflictForDate(
      candidateDateYmd,
      phiDays,
      phiConvention,
      input.harvest,
    );
    if (phiCheck.conflict) {
      evaluations.push({
        candidateTimeIso: candidate.validAt,
        dryWindowEndIso,
        status: "blocked",
        reasonCode: "HARVEST_PHI_CONFLICT",
        maxRainProbabilityPct: null,
        totalRainfallMm: null,
        maxWindSpeedKmh: null,
        maxWindGustKmh: null,
      });
      continue;
    }
    sawPhiConflictInAll = false;

    const windowPoints = input.hourlyForecast.filter((pt) => {
      const t = Date.parse(pt.validAt);
      return Number.isFinite(t) && t >= startMs && t < dryWindowEndMs;
    });

    const lastAvailableMs = Date.parse(
      input.hourlyForecast[input.hourlyForecast.length - 1]!.validAt,
    );
    const coversFullDryWindow =
      windowPoints.length >= Math.ceil(dryWindowHours) &&
      lastAvailableMs + 3_600_000 >= dryWindowEndMs;

    if (!coversFullDryWindow) {
      sawIncompleteHorizon = true;
      evaluations.push({
        candidateTimeIso: candidate.validAt,
        dryWindowEndIso,
        status: "wait",
        reasonCode: "INCOMPLETE_DRY_WINDOW_HORIZON",
        maxRainProbabilityPct: null,
        totalRainfallMm: null,
        maxWindSpeedKmh: null,
        maxWindGustKmh: null,
      });
      continue;
    }

    let maxProb: number | null = null;
    let rainSum = 0;
    let maxWind: number | null = null;
    let maxGust: number | null = null;
    let hasMissingCoreMetric = false;
    let missingGustInWindow = false;

    for (const pt of windowPoints) {
      if (
        pt.precipitationMm === null ||
        pt.precipitationProbabilityPct === null ||
        pt.windSpeedKmh === null
      ) {
        hasMissingCoreMetric = true;
      } else {
        rainSum += pt.precipitationMm;
        maxProb =
          maxProb === null
            ? pt.precipitationProbabilityPct
            : Math.max(maxProb, pt.precipitationProbabilityPct);
        maxWind =
          maxWind === null ? pt.windSpeedKmh : Math.max(maxWind, pt.windSpeedKmh);
      }

      if (pt.windGustKmh === null) {
        missingGustInWindow = true;
      } else {
        maxGust = maxGust === null ? pt.windGustKmh : Math.max(maxGust, pt.windGustKmh);
      }
    }

    const totalRainfallMm = Math.round(rainSum * 100) / 100;
    if (!firstCandidateMetrics) {
      firstCandidateMetrics = {
        prob: maxProb,
        rainMm: totalRainfallMm,
        wind: maxWind,
        gust: maxGust,
      };
    }

    if (hasMissingCoreMetric) {
      sawMissingHourlyData = true;
      evaluations.push({
        candidateTimeIso: candidate.validAt,
        dryWindowEndIso,
        status: "wait",
        reasonCode: "MISSING_HOURLY_DATA",
        maxRainProbabilityPct: maxProb,
        totalRainfallMm,
        maxWindSpeedKmh: maxWind,
        maxWindGustKmh: maxGust,
      });
      continue;
    }

    // Precedence 3: Actual rain or >= threshold rain probability inside dry window
    if (totalRainfallMm > 0) {
      sawRainInDryWindow = true;
      evaluations.push({
        candidateTimeIso: candidate.validAt,
        dryWindowEndIso,
        status: "blocked",
        reasonCode: "INSUFFICIENT_DRY_WINDOW",
        maxRainProbabilityPct: maxProb,
        totalRainfallMm,
        maxWindSpeedKmh: maxWind,
        maxWindGustKmh: maxGust,
      });
      continue;
    }

    if (maxProb !== null && maxProb >= rainThresholdPct) {
      sawRainProbAtOrAboveThreshold = true;
      evaluations.push({
        candidateTimeIso: candidate.validAt,
        dryWindowEndIso,
        status: "wait",
        reasonCode: "RAIN_PROBABILITY_THRESHOLD_EXCEEDED",
        maxRainProbabilityPct: maxProb,
        totalRainfallMm,
        maxWindSpeedKmh: maxWind,
        maxWindGustKmh: maxGust,
      });
      continue;
    }

    // Precedence 4: Wind speed / gust exceeded
    if (
      (maxWind !== null && maxWind > maxWindKmh) ||
      (requireGusts && maxGust !== null && maxGust > maxWindKmh)
    ) {
      sawHighWind = true;
      evaluations.push({
        candidateTimeIso: candidate.validAt,
        dryWindowEndIso,
        status: "blocked",
        reasonCode: "HIGH_WIND_RESTRICTION",
        maxRainProbabilityPct: maxProb,
        totalRainfallMm,
        maxWindSpeedKmh: maxWind,
        maxWindGustKmh: maxGust,
      });
      continue;
    }

    // Precedence 5: Missing required gust data -> conditional opportunity (never CONDITIONS_SATISFIED)
    if (requireGusts && missingGustInWindow) {
      sawMissingGusts = true;
      if (!firstConditionalGustCandidate) {
        firstConditionalGustCandidate = {
          validAt: candidate.validAt,
          passedChecks: [
            `0 mm rainfall and ${maxProb}% rain probability (< ${rainThresholdPct}%) across ${dryWindowHours}h dry window`,
            `Sustained wind ${maxWind} km/h <= ${maxWindKmh} km/h`,
            `No PHI conflict for ${candidateDateYmd}`,
          ],
        };
      }
      evaluations.push({
        candidateTimeIso: candidate.validAt,
        dryWindowEndIso,
        status: "wait",
        reasonCode: "MISSING_GUST_DATA",
        maxRainProbabilityPct: maxProb,
        totalRainfallMm,
        maxWindSpeedKmh: maxWind,
        maxWindGustKmh: maxGust,
      });
      continue;
    }

    if (forecastDisagreements.length > 0) {
      evaluations.push({
        candidateTimeIso: candidate.validAt,
        dryWindowEndIso,
        status: "wait",
        reasonCode: "WEATHER_UNCERTAINTY_OR_CONFLICT",
        maxRainProbabilityPct: maxProb,
        totalRainfallMm,
        maxWindSpeedKmh: maxWind,
        maxWindGustKmh: maxGust,
      });
      continue;
    }

    // Precedence 6: Suitable window found!
    // Missing previous-hour contextual data does NOT block a complete future dry window.
    const reasons: string[] = [
      `Evaluated full ${dryWindowHours}-hour dry window (${candidate.validAt} to ${dryWindowEndIso}): 0 mm forecast rainfall, max rain probability ${maxProb}% (< ${rainThresholdPct}% threshold; probability is not certainty), max wind ${maxWind} km/h${requireGusts ? `, max gusts ${maxGust} km/h` : ""}.`,
      `Farmer-provided PHI (${phiDays} day(s)) does not conflict with harvest schedule for ${candidateDateYmd}.`,
    ];
    if (nearTermWeather.previousHour.dataType === "unavailable") {
      reasons.push(
        "Previous-hour weather data is unavailable; decision relies on current provider conditions and the complete future hourly forecast.",
      );
    }
    if (urgency === "HIGH" || urgency === "CRITICAL") {
      reasons.push(
        `Urgency is ${urgency}${purpose ? ` (${purpose})` : ""}: prioritized the earliest permissible hourly window without bypassing safety rules.`,
      );
    }

    return {
      outcome: "CONDITIONS_SATISFIED",
      reasonCode: "CONDITIONS_SATISFIED",
      evaluatedAt,
      farmTimezone,
      applicationCategory,
      urgency,
      purpose,
      pesticideName,
      instructionProvenance: "farmer_reported",
      instructionsVerified: false,
      farmerReportedRainfall: farmerRainEval.info,
      summary: `Earliest suitable application window found starting ${candidate.validAt} (${candidateDateYmd}), satisfying your ${dryWindowHours}-hour dry window and ${maxWindKmh} km/h wind limit.`,
      reasons,
      earliestSuitableApplicationIso: candidate.validAt,
      recommendedApplicationDate: candidateDateYmd,
      nextRecheckAtIso: null,
      recheckNote: null,
      conditionalOpportunity: null,
      rainProbabilityThresholdPct: rainThresholdPct,
      evaluatedHorizonHours: input.hourlyForecast.length,
      hourlyWindowCountEvaluated: evaluations.length + 1,
      hourlyGustDataAvailable,
      nearTermWeather,
      missingDataClassification,
      harvestAssessment: {
        ...baseHarvestAssessment,
        earliestPermissibleHarvestDate: phiCheck.earliestPermissibleHarvestDate,
        spoilageDeadlineDate: phiCheck.spoilageDeadlineDate,
        hasPhiConflict: false,
      },
      weatherSummary: {
        firstCandidateRainProbabilityPct:
          firstCandidateMetrics?.prob ?? maxProb,
        firstCandidateRainfallMm: firstCandidateMetrics?.rainMm ?? totalRainfallMm,
        firstCandidateMaxWindKmh: firstCandidateMetrics?.wind ?? maxWind,
        firstCandidateMaxGustKmh: firstCandidateMetrics?.gust ?? maxGust,
        forecastDisagreements,
        freshness,
      },
      missingInformation: [],
      followUpQuestions: urgency === null ? followUpQuestions : [],
      disclaimer: CONDITIONAL_DISCLAIMER,
    };
  }

  // No suitable window found across available hourly forecast
  const updatedWeatherSummary = {
    firstCandidateRainProbabilityPct:
      firstCandidateMetrics?.prob ??
      baseWeatherSummary.firstCandidateRainProbabilityPct,
    firstCandidateRainfallMm:
      firstCandidateMetrics?.rainMm ??
      baseWeatherSummary.firstCandidateRainfallMm,
    firstCandidateMaxWindKmh:
      firstCandidateMetrics?.wind ??
      baseWeatherSummary.firstCandidateMaxWindKmh,
    firstCandidateMaxGustKmh:
      firstCandidateMetrics?.gust ??
      baseWeatherSummary.firstCandidateMaxGustKmh,
    forecastDisagreements,
    freshness,
  };

  if (evaluations.length > 0 && sawPhiConflictInAll) {
    return {
      outcome: "DO_NOT_SPRAY",
      reasonCode: "HARVEST_PHI_CONFLICT",
      evaluatedAt,
      farmTimezone,
      applicationCategory,
      urgency,
      purpose,
      pesticideName,
      instructionProvenance: "farmer_reported",
      instructionsVerified: false,
      farmerReportedRainfall: farmerRainEval.info,
      summary:
        "Do not spray: all candidate windows conflict with your harvest schedule and PHI.",
      reasons: [
        `PHI (${phiDays} day(s)) conflicts with your harvest/spoilage timeline across all evaluated windows.`,
      ],
      earliestSuitableApplicationIso: null,
      recommendedApplicationDate: null,
      nextRecheckAtIso: null,
      recheckNote: null,
      conditionalOpportunity: null,
      rainProbabilityThresholdPct: rainThresholdPct,
      evaluatedHorizonHours: input.hourlyForecast.length,
      hourlyWindowCountEvaluated: evaluations.length,
      hourlyGustDataAvailable,
      nearTermWeather,
      missingDataClassification,
      harvestAssessment: baseHarvestAssessment,
      weatherSummary: updatedWeatherSummary,
      missingInformation: [],
      followUpQuestions: [],
      disclaimer: CONDITIONAL_DISCLAIMER,
    };
  }

  const nextRecheckAtIso = new Date(
    Math.max(now.getTime() + recheckHours * 3_600_000, unstableCutoffMs),
  ).toISOString();

  if (
    sawMissingGusts &&
    !sawRainInDryWindow &&
    !sawRainProbAtOrAboveThreshold &&
    !sawHighWind
  ) {
    missingDataClassification.essential.push("hourly.windGustKmh");
    const conditionalOpportunity: ConditionalOpportunityInfo | null =
      firstConditionalGustCandidate
        ? {
            earliestPotentialApplicationIso:
              firstConditionalGustCandidate.validAt,
            passedChecks: firstConditionalGustCandidate.passedChecks,
            unavailableMeasurements: ["hourly.windGustKmh"],
            whyMissingMatters:
              "Your supplied wind restriction includes gusts, so missing hourly gust values prevent confirmed suitability.",
            farmerMustVerify: [
              "Check actual field wind gusts before spraying",
              "Verify supplied product instructions on the container",
            ],
            refreshCouldResolve: true,
          }
        : null;

    return {
      outcome: "WAIT_AND_RECHECK",
      reasonCode: "MISSING_GUST_DATA",
      evaluatedAt,
      farmTimezone,
      applicationCategory,
      urgency,
      purpose,
      pesticideName,
      instructionProvenance: "farmer_reported",
      instructionsVerified: false,
      farmerReportedRainfall: farmerRainEval.info,
      summary:
        "Wait and recheck: your wind restriction includes gusts, but hourly wind gust data is unavailable in the forecast.",
      reasons: [
        "Missing hourly windGustKmh measurement; cannot verify gust restriction safely.",
      ],
      earliestSuitableApplicationIso: null,
      recommendedApplicationDate: null,
      nextRecheckAtIso,
      recheckNote: SUGGESTED_RECHECK_NOTE,
      conditionalOpportunity,
      rainProbabilityThresholdPct: rainThresholdPct,
      evaluatedHorizonHours: input.hourlyForecast.length,
      hourlyWindowCountEvaluated: evaluations.length,
      hourlyGustDataAvailable,
      nearTermWeather,
      missingDataClassification,
      harvestAssessment: baseHarvestAssessment,
      weatherSummary: updatedWeatherSummary,
      missingInformation: ["hourly.windGustKmh"],
      followUpQuestions: urgency === null ? followUpQuestions : [],
      disclaimer: CONDITIONAL_DISCLAIMER,
    };
  }

  if (
    sawHighWind &&
    !sawRainProbAtOrAboveThreshold &&
    !sawRainInDryWindow &&
    !sawMissingHourlyData
  ) {
    return {
      outcome: "DO_NOT_SPRAY",
      reasonCode: "HIGH_WIND_RESTRICTION",
      evaluatedAt,
      farmTimezone,
      applicationCategory,
      urgency,
      purpose,
      pesticideName,
      instructionProvenance: "farmer_reported",
      instructionsVerified: false,
      farmerReportedRainfall: farmerRainEval.info,
      summary: `Do not spray: forecast wind exceeds your ${maxWindKmh} km/h limit across all evaluated hourly windows.`,
      reasons: [
        `All ${evaluations.length} evaluated hourly window(s) exceeded ${maxWindKmh} km/h wind limit.`,
      ],
      earliestSuitableApplicationIso: null,
      recommendedApplicationDate: null,
      nextRecheckAtIso,
      recheckNote: SUGGESTED_RECHECK_NOTE,
      conditionalOpportunity: null,
      rainProbabilityThresholdPct: rainThresholdPct,
      evaluatedHorizonHours: input.hourlyForecast.length,
      hourlyWindowCountEvaluated: evaluations.length,
      hourlyGustDataAvailable,
      nearTermWeather,
      missingDataClassification,
      harvestAssessment: baseHarvestAssessment,
      weatherSummary: updatedWeatherSummary,
      missingInformation: [],
      followUpQuestions: [],
      disclaimer: CONDITIONAL_DISCLAIMER,
    };
  }

  if (
    sawRainInDryWindow &&
    !sawRainProbAtOrAboveThreshold &&
    !sawMissingHourlyData &&
    forecastDisagreements.length === 0
  ) {
    return {
      outcome: "DO_NOT_SPRAY",
      reasonCode: "INSUFFICIENT_DRY_WINDOW",
      evaluatedAt,
      farmTimezone,
      applicationCategory,
      urgency,
      purpose,
      pesticideName,
      instructionProvenance: "farmer_reported",
      instructionsVerified: false,
      farmerReportedRainfall: farmerRainEval.info,
      summary: `Do not spray: forecast rainfall occurs within your required ${dryWindowHours}-hour dry window across all evaluated hours.`,
      reasons: [
        `No ${dryWindowHours}-hour rain-free window exists in the ${input.hourlyForecast.length}-hour forecast.`,
      ],
      earliestSuitableApplicationIso: null,
      recommendedApplicationDate: null,
      nextRecheckAtIso,
      recheckNote: SUGGESTED_RECHECK_NOTE,
      conditionalOpportunity: null,
      rainProbabilityThresholdPct: rainThresholdPct,
      evaluatedHorizonHours: input.hourlyForecast.length,
      hourlyWindowCountEvaluated: evaluations.length,
      hourlyGustDataAvailable,
      nearTermWeather,
      missingDataClassification,
      harvestAssessment: baseHarvestAssessment,
      weatherSummary: updatedWeatherSummary,
      missingInformation: [],
      followUpQuestions: [],
      disclaimer: CONDITIONAL_DISCLAIMER,
    };
  }

  if (sawMissingHourlyData) {
    missingDataClassification.essential.push("hourly.coreMetrics");
  }

  const reasons: string[] = [...forecastDisagreements];
  if (input.unstableWeatherHours && input.unstableWeatherHours > 0) {
    reasons.push(
      `Skipped ${input.unstableWeatherHours}-hour farmer-reported unstable weather period (no spraying during unstable window).`,
    );
  }
  if (sawRainProbAtOrAboveThreshold) {
    reasons.push(
      `Rain probability reached >= ${rainThresholdPct}% within the required ${dryWindowHours}-hour dry window (probability is not certainty, so wait and recheck updated forecasts).`,
    );
  }
  if (sawRainInDryWindow) {
    reasons.push(
      `Actual rainfall is forecast inside candidate ${dryWindowHours}-hour dry windows.`,
    );
  }
  if (sawHighWind) {
    reasons.push(`Wind exceeded ${maxWindKmh} km/h in some candidate windows.`);
  }
  if (sawMissingHourlyData || sawIncompleteHorizon || evaluations.length === 0) {
    reasons.push(
      `Available hourly forecast (${input.hourlyForecast.length}h) does not yet provide a complete ${dryWindowHours}-hour suitable window; daily summaries are never used to invent an application hour.`,
    );
  }

  return {
    outcome: "WAIT_AND_RECHECK",
    reasonCode: sawRainProbAtOrAboveThreshold
      ? "RAIN_PROBABILITY_THRESHOLD_EXCEEDED"
      : forecastDisagreements.length > 0
        ? "WEATHER_UNCERTAINTY_OR_CONFLICT"
        : "NO_SUITABLE_WINDOW_IN_HORIZON",
    evaluatedAt,
    farmTimezone,
    applicationCategory,
    urgency,
    purpose,
    pesticideName,
    instructionProvenance: "farmer_reported",
    instructionsVerified: false,
    farmerReportedRainfall: farmerRainEval.info,
    summary:
      "Wait and recheck: no suitable hourly application window was found in the currently retrieved forecast.",
    reasons,
    earliestSuitableApplicationIso: null,
    recommendedApplicationDate: null,
    nextRecheckAtIso,
    recheckNote: SUGGESTED_RECHECK_NOTE,
    conditionalOpportunity: null,
    rainProbabilityThresholdPct: rainThresholdPct,
    evaluatedHorizonHours: input.hourlyForecast.length,
    hourlyWindowCountEvaluated: evaluations.length,
    hourlyGustDataAvailable,
    nearTermWeather,
    missingDataClassification,
    harvestAssessment: baseHarvestAssessment,
    weatherSummary: updatedWeatherSummary,
    missingInformation: sawMissingHourlyData ? ["hourly.coreMetrics"] : [],
    followUpQuestions: urgency === null ? followUpQuestions : [],
    disclaimer: CONDITIONAL_DISCLAIMER,
  };
}
