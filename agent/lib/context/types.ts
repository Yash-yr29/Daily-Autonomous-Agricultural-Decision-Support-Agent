import type { ParsedPlantingDateResult } from '../irrigation/types.ts';
import type { FarmLocation } from '../weather/types.ts';

export type ContextProvenance = 'farmer_reported' | 'geocoding_confirmed';

export interface ContextConflict {
  field: string;
  previousValue: string;
  newValue: string;
  detectedAt: string;
  note: string;
}

export interface CropPlotRecord {
  plotId: string;
  cropRaw: string;
  sowingDateRaw?: string | null;
  parsedSowingDate?: ParsedPlantingDateResult | null;
  soilCondition?: 'dry' | 'moist' | 'wet' | 'standing_water' | 'not_sure';
  rootZoneCondition?: 'dry' | 'moist' | 'not_checked';
  maturityStatus?: 'ready' | 'approaching' | 'not_ready' | 'not_sure';
  lastSprayDate?: string | null;
  phiDays?: number | null;
  phiProvenance?: 'farmer_reported' | 'verified_label' | null;
  phiCountingConvention?: 'elapsed_calendar_days' | 'clear_days' | null;
  provenance: 'farmer_reported';
  conflicts: ContextConflict[];
  updatedAt: string;
}

export interface FarmRecord {
  farmId: string;
  label: string;
  location: FarmLocation | null;
  locationConfirmed: boolean;
  locationConfirmedAt: string | null;
  locationProvenance: ContextProvenance | null;
  waterAvailability?: 'available' | 'unavailable' | 'unknown';
  crops: CropPlotRecord[];
  updatedAt: string;
}

export const FARMER_CONTEXT_SCHEMA_VERSION = 1;

export type AdviceSkill = 'irrigation' | 'spray' | 'harvest' | 'mandi';

export type AdviceOutcomeStatus =
  | 'pending_feedback'
  | 'confirmed'
  | 'did_not_follow'
  | 'partially_followed'
  | 'outcome_uncertain';

export interface AdviceOutcomeRecord {
  adviceId: string;
  skill: AdviceSkill;
  farmId?: string | null;
  plotId?: string | null;
  cropRaw?: string | null;
  dateIst?: string;
  recommendation: string;
  decisionStatus: string;
  evidenceSummary: string;
  dataFreshness?: string | null;
  recommendedAt: string;
  outcomeStatus: AdviceOutcomeStatus;
  farmerReportedOutcome?: string | null;
  outcomeReportedAt?: string | null;
}

export interface FarmerContext {
  schemaVersion: number;
  farmerId: string;
  preferredLanguage?: string;
  activeFarmId?: string | null;
  farms: FarmRecord[];
  adviceHistory?: AdviceOutcomeRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface FarmerContextStore {
  get(farmerId: string): Promise<FarmerContext | undefined>;
  set(context: FarmerContext): Promise<void>;
  delete(farmerId: string): Promise<void>;
}
