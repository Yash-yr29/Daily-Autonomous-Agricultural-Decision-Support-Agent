import type { ParsedPlantingDateResult } from '../irrigation/types.ts';

export type SupportedHarvestCrop = 'tomato' | 'onion' | 'wheat' | 'rice' | 'paddy';

export type SupportedHarvestState = 'maharashtra' | 'bihar';

export type HarvestSeason = 'kharif' | 'late_kharif' | 'rabi' | 'summer' | 'boro';

export type HarvestCalendarProvenance = 'verified_regional' | 'estimated';

export type HarvestConfidence = 'high' | 'medium' | 'low';

export type HarvestOperationType =
  | 'harvesting'
  | 'threshing'
  | 'onion_curing'
  | 'drying'
  | 'storage';

export type HarvestOutcome =
  | 'HARVEST_NOW'
  | 'HARVEST_WINDOW_APPROACHING'
  | 'WAIT_FOR_BETTER_WEATHER'
  | 'WEATHER_RISK_WARNING'
  | 'CROP_MATURITY_UNCONFIRMED'
  | 'INSUFFICIENT_INFORMATION'
  | 'ACTIVE_PHI_RESTRICTION'
  | 'PHI_EXPIRY_UNKNOWN';

export type FarmerMaturityStatus = 'ready' | 'approaching' | 'not_ready' | 'not_sure';

export type MaturityAssessmentStatus =
  | 'farmer_reported_ready'
  | 'farmer_reported_approaching'
  | 'farmer_reported_not_ready'
  | 'age_estimated_window'
  | 'unconfirmed'
  | 'conflicting_evidence';

export type DurationBasis = 'days_after_sowing' | 'days_after_transplanting';

export interface RegionalHarvestWindow {
  state: SupportedHarvestState;
  crop: Exclude<SupportedHarvestCrop, 'rice'>;
  season: HarvestSeason;
  seasonLabel: string;
  /** 1-indexed calendar months (1=Jan..12=Dec), or null if not supported. */
  harvestMonths: readonly number[] | null;
  harvestWindowLabel: string;
  /** Expected cycle duration; omitted when unsupported. */
  expectedDurationDays?: { min: number; max: number };
  durationBasis?: DurationBasis;
  maturityIndicators: readonly string[];
  regionalExceptions: readonly string[];
  provenance: HarvestCalendarProvenance;
  sourceReference: string;
  confidence: HarvestConfidence;
  confidenceRationale: string;
}

export interface HarvestInput {
  crop: string;
  state?: string;
  sowingDate?: string;
  approximateAgeDays?: number;
  farmerMaturityStatus?: FarmerMaturityStatus;
  maturityObservations?: string;
  asOfDate?: Date;
  lastSprayDate?: string | null;
  phiDays?: number | null;
  phiProvenance?: 'farmer_reported' | 'verified_label' | null;
  phiCountingConvention?: 'elapsed_calendar_days' | 'clear_days' | null;
}

export interface SeasonalPlausibilityResult {
  status: 'plausible' | 'outside_typical_window' | 'unknown';
  matchedWindows: readonly RegionalHarvestWindow[];
  note: string;
  provenance: 'estimated';
  confidence: HarvestConfidence;
}

export interface MaturityAssessment {
  status: MaturityAssessmentStatus;
  farmerReportedStatus: FarmerMaturityStatus | null;
  farmerObservations: string | null;
  parsedSowingDate: ParsedPlantingDateResult | null;
  sowingDerivedAgeDays: number | null;
  farmerReportedAgeDays: number | null;
  futureSowingDateDetected: boolean;
  sowingDateClarificationNeeded: boolean;
  ageConflictDetected: boolean;
  ageConflictNote: string | null;
  maturityConflictDetected: boolean;
  maturityConflictNote: string | null;
  matchedSeasons: readonly RegionalHarvestWindow[];
  seasonalPlausibility?: SeasonalPlausibilityResult;
  notes: readonly string[];
}

export interface OperationWeatherCapabilities {
  canAssessGrainMoisture: false;
  canAssessSoilTrafficability: false;
  canGuaranteeDrying: false;
}

export interface OperationWeatherAssessment {
  operation: HarvestOperationType;
  suitability: 'favourable' | 'caution' | 'unfavourable' | 'insufficient_data';
  summary: string;
  capabilities: OperationWeatherCapabilities;
}

export interface HarvestDecisionResult {
  outcome: HarvestOutcome;
  confidence: HarvestConfidence;
  crop: SupportedHarvestCrop | null;
  cropRaw: string;
  requiresPaddyClarification: boolean;
  followUpQuestion: string | null;
  maturityAssessment: MaturityAssessment | null;
  operationAssessments: readonly OperationWeatherAssessment[];
  reasons: readonly string[];
  missingInformation: readonly string[];
  phiAssessment?: {
    status: 'none' | 'active_restriction' | 'expiry_unknown' | 'expired';
    phiDays: number | null;
    phiProvenance: 'farmer_reported' | 'verified_label' | null;
    phiVerified: boolean;
    phiCountingConvention: 'elapsed_calendar_days' | 'clear_days' | null;
    lastSprayDate: string | null;
    earliestPermissibleHarvestDate: string | null;
  };
}
