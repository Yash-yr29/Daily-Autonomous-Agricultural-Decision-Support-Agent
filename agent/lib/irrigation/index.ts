export type {
  SupportedIrrigationCrop,
  SupportedIrrigationState,
  PlantingMethod,
  FarmerSoilCondition,
  FarmerWaterAvailability,
  IrrigationDataProvenance,
  FarmerIrrigationInput,
  RangeNumber,
  CropGrowthStage,
  KcValueProvenance,
  PlantingDatePrecision,
  ParsedPlantingDateResult,
  CropStageDurationReference,
  CropCoefficientReference,
  EstimatedCropStageResult,
  CroppingSeasonName,
  RegionalSeasonWindow,
  SeasonalValidationStatus,
  SeasonalValidationResult,
  RootZoneCondition,
  PaddyWaterPractice,
  FarmerRainfallReport,
  IrrigationDecisionOutcome,
  IrrigationConflictCode,
  IrrigationEvidencePoint,
  IrrigationConflictDetail,
  WaterBalanceCoverage,
  EffectiveKcProvenance,
  HourlyWaterBalanceWindow,
  DailyInformationalWaterBalance,
  IrrigationWaterBalanceSummary,
  IrrigationDecisionInput,
  IrrigationExplanation,
  IrrigationDecisionResult,
} from "./types.ts";

export {
  parseStrictYmdDate,
  formatUtcMsToYmd,
  addDaysToYmd,
  parseFarmerPlantingDate,
  type ParsedYmdDate,
} from "./planting-date.ts";

export {
  normalizeIrrigationCrop,
  normalizeIrrigationState,
  REGIONAL_CROP_CALENDARS,
  checkRegionalCropSeason,
  CROP_COEFFICIENT_REFERENCES,
  lookupCropCoefficientReference,
  estimateCropStageFromPlantingDate,
  estimateCropStageFromParsedPlantingDate,
} from "./crop-calendar.ts";

export {
  selectCropKcForStage,
  computeHourly24hWaterBalance,
  computeDailyInformationalWaterBalance,
  buildIrrigationWaterBalance,
} from "./water-balance.ts";

export { buildIrrigationExplanation } from "./decision-reasons.ts";

export { evaluateIrrigationDecision } from "./engine.ts";
