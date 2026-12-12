import type {
  FarmLocation,
  HourlyForecastPoint,
  NormalizedWeatherBundle,
} from "../weather/types.ts";
import type { WeatherBrief } from "../weather/intelligence.ts";

/**
 * M3.1 & M3.2 — Farmer-First Irrigation Data Foundation & Decision Engine Types.
 *
 * Design principles:
 * - Farmers provide simple, observable inputs (crop, planting/transplanting date,
 *   optional soil feel, optional field overview, optional water availability).
 * - Farmers are NEVER required to provide soil pH, field capacity, wilting point,
 *   root-zone depth, Kc, or ET0.
 * - All scientific references, regional calendars, estimated growth stages, and
 *   farmer-reported observations carry explicit provenance labels.
 */

export type SupportedIrrigationCrop = "tomato" | "onion" | "wheat" | "rice_paddy";

export type SupportedIrrigationState = "maharashtra" | "bihar";

export type PlantingMethod = "sowing" | "transplanting" | "not_sure";

export type FarmerSoilCondition =
  | "dry"
  | "moist"
  | "wet"
  | "standing_water"
  | "not_sure";

export type FarmerWaterAvailability =
  | "available"
  | "unavailable"
  | "unknown"
  | "adequate"
  | "limited"
  | "scarce"
  | "not_sure";

/**
 * Provenance classification for irrigation inputs, calendars, and coefficients.
 */
export type IrrigationDataProvenance =
  | "verified_regional"
  | "scientific_reference"
  | "estimated"
  | "farmer_reported"
  | "unknown";

/**
 * Simple farmer-facing input model for irrigation support.
 */
export interface FarmerIrrigationInput {
  /** Preserves the farmer's original crop wording (e.g., "Dhan", "Paddy", "Tomato"). */
  cropRaw: string;
  /** Normalized supported crop identifier, or null if unsupported/unrecognized. */
  crop: SupportedIrrigationCrop | null;
  /** Optional variety name if the farmer knows it. */
  variety?: string | null;
  /** Planting or transplanting date in strict YYYY-MM-DD format. */
  plantingDate: string;
  /** Whether the crop was sown or transplanted (optional). */
  plantingMethod?: PlantingMethod;
  /** Simple observable soil condition reported by the farmer (optional). */
  soilCondition?: FarmerSoilCondition;
  /** Optional natural-language field overview from the farmer. */
  fieldOverview?: string | null;
  /** Optional water availability reported by the farmer. */
  waterAvailability?: FarmerWaterAvailability;
  /** Preserves original state input when provided. */
  stateRaw?: string | null;
  /** Normalized supported state identifier, or null if outside covered states. */
  state?: SupportedIrrigationState | null;
  /** Optional district name. */
  district?: string | null;
}

export interface RangeNumber {
  min: number;
  max: number;
}

export type CropGrowthStage =
  | "initial"
  | "development"
  | "mid_season"
  | "late_season";

export type KcValueProvenance = "fao56_tabulated" | "fao56_interpolated_estimate";

export interface CropStageDurationReference {
  stage: CropGrowthStage;
  /** Typical duration range in days for this stage (reference only). */
  durationDays: RangeNumber;
  /** FAO-56 crop coefficient range (not a locally calibrated constant). */
  kcRange: RangeNumber;
  /** Distinguishes directly tabulated FAO-56 Table 12 values from interpolated development-stage estimates. */
  kcProvenance: KcValueProvenance;
  /** Exact FAO-56 chapter/table citation or interpolation note. */
  fao56Reference: string;
  /** Optional water-management distinction (e.g. flooded vs. drained paddy). */
  managementNotes?: string;
  notes: string;
}

export interface CropCoefficientReference {
  crop: SupportedIrrigationCrop;
  displayName: string;
  referenceSource: string;
  provenance: "scientific_reference";
  stages: readonly CropStageDurationReference[];
  totalCycleDays: RangeNumber;
}

export type PlantingDatePrecision =
  | "exact"
  | "relative_days"
  | "approximate"
  | "unknown"
  | "ambiguous"
  | "invalid";

export interface ParsedPlantingDateResult {
  raw: string;
  precision: PlantingDatePrecision;
  /** Resolved YYYY-MM-DD only when precision is "exact" or "relative_days"; null otherwise. */
  exactYmd: string | null;
  /** Bounded date range for approximate inputs; null otherwise. */
  rangeYmd: { earliest: string; latest: string } | null;
  isApproximate: boolean;
  clarificationNeeded: boolean;
  timeZone: string;
  asOfDate: string;
  notes: string[];
}

export interface EstimatedCropStageResult {
  crop: SupportedIrrigationCrop;
  plantingDate: string;
  plantingDatePrecision?: PlantingDatePrecision;
  isApproximate?: boolean;
  plantingMethod: PlantingMethod;
  asOfDate: string;
  daysSincePlanting: number | null;
  estimatedStage: CropGrowthStage | null;
  kcRange: RangeNumber | null;
  kcProvenance: KcValueProvenance | null;
  provenance: "estimated";
  /** Explicit safeguard: calendar age alone never establishes confirmed crop maturity. */
  ageAloneDoesNotEstablishMaturity: true;
  uncertaintyNotes: string[];
}

export type CroppingSeasonName =
  | "kharif"
  | "late_kharif"
  | "rabi"
  | "summer"
  | "boro";

export interface RegionalSeasonWindow {
  state: SupportedIrrigationState;
  crop: SupportedIrrigationCrop;
  season: CroppingSeasonName;
  seasonLabel: string;
  /** 1-based calendar months (1 = Jan .. 12 = Dec) typical for sowing/transplanting. */
  plantingMonths: readonly number[];
  plantingWindowLabel: string;
  typicalCycleDays: RangeNumber;
  provenance: "verified_regional" | "scientific_reference" | "estimated";
  /** Explicit source or basis for this calendar entry; never fabricates official citations. */
  sourceReference: string;
  notes: string;
}

export type SeasonalValidationStatus =
  | "consistent"
  | "unusual_needs_confirmation"
  | "calendar_unavailable";

export interface SeasonalValidationResult {
  status: SeasonalValidationStatus;
  cropRaw: string;
  crop: SupportedIrrigationCrop | null;
  stateRaw: string | null;
  state: SupportedIrrigationState | null;
  plantingDate: string;
  plantingMonth: number | null;
  matchedSeasons: RegionalSeasonWindow[];
  availableRegionalSeasons: RegionalSeasonWindow[];
  provenance: IrrigationDataProvenance;
  confirmationRequired: boolean;
  advisoryMessage: string;
}

// ============================================================================
// M3.2 — Irrigation Water-Balance & Decision Engine Types
// ============================================================================

/**
 * Simple below-surface feel check reported by the farmer (no probes/numbers).
 */
export type RootZoneCondition = "dry" | "moist" | "not_checked";

/**
 * Plain-language paddy water management practice.
 */
export type PaddyWaterPractice =
  | "continuous_flooding"
  | "awd_intermittent"
  | "rainfed"
  | "not_sure";

export type FarmerRainfallReport =
  | "RAINING"
  | "RECENT_RAIN"
  | "NOT_RAINING"
  | "UNKNOWN";

export type IrrigationDecisionOutcome =
  | "IRRIGATION_RECOMMENDED"
  | "WAIT_AND_REASSESS"
  | "CONDITIONAL_OPPORTUNITY"
  | "INSUFFICIENT_INFORMATION"
  | "EXCESS_WATER_CONCERN";

export type IrrigationConflictCode =
  | "CONFLICT_FARMER_RAIN_VS_DRY_SOIL"
  | "CONFLICT_FARMER_NO_RAIN_VS_PROVIDER_CURRENT"
  | "CONFLICT_PREVIOUS_HOUR_FORECAST_DERIVED_VS_FARMER"
  | "UPCOMING_FORECAST_RAIN_HOLD"
  | "CONFLICT_RECENT_IRRIGATION_VS_DRY_SOIL"
  | "SUBSURFACE_MOISTURE_PRESENT";

export interface IrrigationEvidencePoint {
  provenance:
    | "forecast_derived"
    | "provider_reported"
    | "forecast"
    | "farmer_reported";
  timestamp: string | null;
  summary: string;
}

export interface IrrigationConflictDetail {
  code: IrrigationConflictCode;
  streamA: IrrigationEvidencePoint;
  streamB: IrrigationEvidencePoint;
  summary: string;
}

export type WaterBalanceCoverage = "complete" | "partial" | "missing";

export type EffectiveKcProvenance =
  | KcValueProvenance
  | "unknown_stage_envelope";

export interface HourlyWaterBalanceWindow {
  windowStart: string;
  windowEnd: string;
  expectedHours: number;
  coveredEt0Hours: number;
  missingEt0Hours: number;
  et0Coverage: WaterBalanceCoverage;
  isPartial: boolean;
  /** Sum of non-null hourly ET0 (mm) over [windowStart, windowEnd), or null if 0 covered hours. */
  et0SumMm: number | null;
  /** Estimated ETc = ET0 * Kc range (mm) over the same window, or null if ET0 is missing. */
  etcRangeMm: RangeNumber | null;
  /** Sum of non-null hourly precipitation (mm) over the exact same [windowStart, windowEnd). */
  expectedRainfallMm: number | null;
  maxRainProbabilityPct: number | null;
  rainfallMissingHours: number;
  atmosphericDemandOnly: true;
  isSoilWaterDeficit: false;
  effectiveRainfallUncertain: true;
}

export interface DailyInformationalWaterBalance {
  windowStart: string;
  windowEnd: string;
  dayCount: number;
  coveredEt0Days: number;
  missingEt0Days: number;
  et0Coverage: WaterBalanceCoverage;
  et0SumMm: number | null;
  etcRangeMm: RangeNumber | null;
  expectedRainfallMm: number | null;
  provenance: "informational_estimate";
  satisfiesHourlyEt0Requirement: false;
  atmosphericDemandOnly: true;
  isSoilWaterDeficit: false;
  effectiveRainfallUncertain: true;
}

export interface IrrigationWaterBalanceSummary {
  crop: SupportedIrrigationCrop;
  kcRange: RangeNumber;
  kcProvenance: EffectiveKcProvenance;
  hourly24h: HourlyWaterBalanceWindow | null;
  dailyInformational: DailyInformationalWaterBalance | null;
  previousHourEstimate: {
    precipitationMm: number | null;
    precipitationProbabilityPct: number | null;
    validAt: string | null;
    provenance: "forecast_derived";
  } | null;
  currentProviderObservation: {
    rainfallMm: number | null;
    observedAt: string | null;
    provenance: "provider_reported";
  } | null;
  warnings: string[];
}

export interface IrrigationDecisionInput {
  farmerInput: FarmerIrrigationInput;
  /** Simple below-surface moisture check by the farmer (no probes/numbers). */
  rootZoneCondition?: RootZoneCondition;
  /** Optional plain-language paddy water management practice. */
  paddyPractice?: PaddyWaterPractice;
  /** Whether farmer recently irrigated the field. */
  recentIrrigationReported?: boolean;
  recentIrrigationNote?: string | null;
  farmerReportedRainfall?: FarmerRainfallReport;
  /** Must be true for confirmed farm location; temporary GPS alone is never sufficient. */
  locationConfirmed: boolean;
  location?: FarmLocation | null;
  weatherBundle?: NormalizedWeatherBundle | null;
  weatherBrief?: WeatherBrief | null;
  /** Model-derived past_hours=1 point from Open-Meteo (provenance: forecast_derived). */
  previousHourForecastDerived?: HourlyForecastPoint | null;
  now?: Date;
  timeZone?: string;
}

export interface IrrigationExplanation {
  knownFacts: string[];
  estimatedItems: string[];
  missingItems: string[];
  decisionRationale: string;
  nextChecksForFarmer: string[];
}

export interface IrrigationDecisionResult {
  outcome: IrrigationDecisionOutcome;
  precedenceRule: string;
  locationConfirmed: boolean;
  crop: SupportedIrrigationCrop | null;
  cropRaw: string;
  plantingDateInfo?: ParsedPlantingDateResult | null;
  seasonalValidation: SeasonalValidationResult | null;
  estimatedStage: EstimatedCropStageResult | null;
  waterBalance: IrrigationWaterBalanceSummary | null;
  conflicts: IrrigationConflictDetail[];
  explanation: IrrigationExplanation;
  warnings: string[];
  evaluatedAt: string;
  asOfDate: string;
}
