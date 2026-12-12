/**
 * Deterministic Spray Timing, Weather Risk & Harvest Safety Types (Phase M2.1).
 *
 * Design invariants:
 * - Clearly distinguishes official label restrictions, ICAR/SAU/KVK guidance,
 *   weather assessments, and farmer-reported/unverified information.
 * - Farmer-reported or WhatsApp-derived label values can trigger safety blocks
 *   (DO_NOT_SPRAY / WAIT_AND_RECHECK) but NEVER authorize CONDITIONS_SATISFIED.
 * - Missing values remain `null` and are never invented.
 */

import type {
  DataFreshness,
  QualityStatus,
  WeatherBrief,
  WeatherVariableName,
} from "../weather/index.ts";

export type SprayUrgency = "LOW" | "NORMAL" | "HIGH" | "CRITICAL";

export type ApplicationCategory = "pesticide" | "fertilizer";

export type FarmerReportedRainfall = "RAINING" | "NOT_RAINING" | "UNKNOWN";

export type NearTermDataType =
  | "observed"
  | "provider_reported"
  | "forecast_derived"
  | "farmer_reported"
  | "unavailable";

export interface NearTermWeatherPerspective {
  dataType: NearTermDataType;
  source: string | null;
  timestamp: string | null;
  freshness: DataFreshness | "unknown";
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
  windSpeedKmh: number | null;
  windGustKmh: number | null;
  temperatureC: number | null;
  missingVariables: string[];
  note: string;
}

export interface NearTermWeatherSummary {
  previousHour: NearTermWeatherPerspective;
  currentConditions: NearTermWeatherPerspective;
  nextHourForecast: NearTermWeatherPerspective;
}

export interface MissingDataClassification {
  essential: string[];
  contextual: string[];
  nonEssential: string[];
}

export interface ConditionalOpportunityInfo {
  earliestPotentialApplicationIso: string;
  passedChecks: string[];
  unavailableMeasurements: string[];
  whyMissingMatters: string;
  farmerMustVerify: string[];
  refreshCouldResolve: boolean;
}

export type LabelSourceType =
  | "cibrc_verified"
  | "manufacturer_label_verified"
  | "farmer_reported"
  | "whatsapp_forward"
  | "unverified";

export type PhiCountingConvention = "elapsed_calendar_days" | "clear_days";

export interface SprayLabelSpec {
  productName: string;
  activeIngredient: string | null;
  formulation: string | null;
  crop: string;
  /** Pre-harvest interval (waiting period) in days, or null if not verified/provided. */
  phiDays: number | null;
  phiCountingConvention: PhiCountingConvention;
  /** Required rain-free dry window in hours after application, or null if unknown. */
  requiredDryWindowHours: number | null;
  /** Re-entry interval in hours, or null if unknown. */
  reiHours: number | null;
  /** Maximum permitted wind speed in km/h, or null if not specified on label. */
  maxWindSpeedKmh: number | null;
  sourceType: LabelSourceType;
  sourceReference: string;
  publishedOrUpdatedAt: string | null;
  retrievedAt: string | null;
  /** True when multiple authoritative label sources disagree. */
  hasConflictingAuthoritativeSources?: boolean;
  conflictDetails?: string | null;
}

export interface ExtensionGuidanceItem {
  sourceName: string;
  sourceCategory: "icar" | "sau" | "kvk";
  note: string;
  publishedOrUpdatedAt: string | null;
  retrievedAt: string | null;
}

export interface HarvestScheduleInput {
  isReadyForHarvest: boolean | null;
  /** Expected harvest calendar date (YYYY-MM-DD in farm timezone), or null. */
  expectedHarvestDate: string | null;
  /** Days remaining before crop/produce spoils, or null if unknown. */
  spoilageDeadlineDays: number | null;
  quantityDescription: string | null;
  /** Whether farmer is considering spraying remaining crop after harvest. */
  remainingCropNeedsTreatmentAfterHarvest?: boolean | null;
}

export type ExternalWeatherSourceType =
  | "official_imd"
  | "radio_broadcast"
  | "farmer_reported"
  | "unverified";

export interface ExternalWeatherReport {
  sourceName: string;
  sourceType: ExternalWeatherSourceType;
  rainExpected: boolean | null;
  rainProbabilityPct: number | null;
  windowHours: number | null;
  issuedAt: string | null;
  summary: string;
}

export type SprayDecisionOutcome =
  | "DO_NOT_SPRAY"
  | "WAIT_AND_RECHECK"
  | "CONDITIONS_SATISFIED"
  | "INSUFFICIENT_INFORMATION";

export type SprayReasonCode =
  | "HARVEST_PHI_CONFLICT"
  | "INSUFFICIENT_DRY_WINDOW"
  | "HIGH_WIND_RESTRICTION"
  | "WEATHER_UNCERTAINTY_OR_CONFLICT"
  | "AUTHORITATIVE_LABEL_CONFLICT"
  | "UNVERIFIED_LABEL_SOURCE"
  | "MISSING_REQUIRED_INFORMATION"
  | "CHECKED_CONDITIONS_SATISFIED";

export interface SprayDecisionInput {
  crop: string;
  farmTimezone?: string;
  proposedSprayTimeIso?: string;
  label: SprayLabelSpec | null;
  harvest: HarvestScheduleInput;
  /** Primary WeatherBrief (from W1–W4) + optional hourly points for exact dry-window check. */
  weatherBrief: WeatherBrief | null;
  hourlyForecast24h?: Array<{
    validAt: string;
    precipitationMm: number | null;
    precipitationProbabilityPct: number | null;
    windSpeedKmh: number | null;
  }>;
  externalWeatherReports?: ExternalWeatherReport[];
  extensionGuidance?: ExtensionGuidanceItem[];
}

export interface SprayDecisionResult {
  outcome: SprayDecisionOutcome;
  reasonCode: SprayReasonCode;
  evaluatedAt: string;
  farmTimezone: string;
  proposedSprayDate: string;
  summary: string;
  reasons: string[];
  harvestAnalysis: {
    isReadyForHarvest: boolean | null;
    phiDays: number | null;
    phiCountingConvention: PhiCountingConvention | null;
    earliestPermissibleHarvestDate: string | null;
    expectedHarvestDate: string | null;
    spoilageDeadlineDate: string | null;
    hasPhiConflict: boolean;
    postHarvestNote: string | null;
  };
  weatherAnalysis: {
    requiredDryWindowHours: number | null;
    dryWindowEndIso: string | null;
    expectedRainfallInDryWindowMm: number | null;
    maxRainProbabilityInDryWindowPct: number | null;
    firstRainAt: string | null;
    maxWindSpeedInWindowKmh: number | null;
    forecastDisagreements: string[];
    weatherDataQuality: {
      status: QualityStatus | "unavailable";
      freshness: DataFreshness | "unknown";
      missingVariables: WeatherVariableName[];
      missingHoursInDryWindow: number;
    };
  };
  provenance: {
    officialLabelRestrictions: {
      verified: boolean;
      sourceType: LabelSourceType | "missing";
      sourceReference: string | null;
      publishedOrUpdatedAt: string | null;
      retrievedAt: string | null;
      phiDays: number | null;
      requiredDryWindowHours: number | null;
      reiHours: number | null;
      maxWindSpeedKmh: number | null;
    };
    extensionGuidance: ExtensionGuidanceItem[];
    weatherSources: Array<{
      provider: string;
      fetchedAt: string;
      forecastIssuedAt: string | null;
      freshness: DataFreshness;
    }>;
    farmerReportedInformation: {
      usedForConditionalCalculation: boolean;
      notes: string[];
    };
  };
  missingInformation: string[];
  followUpQuestions: string[];
  disclaimer: string;
}
