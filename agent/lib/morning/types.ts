import type { HarvestDecisionResult } from '../harvest/types.ts';
import type { IrrigationDecisionResult } from '../irrigation/types.ts';
import type {
  FarmerSprayInstructions,
  HarvestScheduleInput,
  SprayScheduleResult,
  SprayUrgency,
} from '../spray/index.ts';
import type { DataFreshness, NormalizedWeatherBundle } from '../weather/types.ts';

export type CrossSkillConflictCode =
  | 'HARVEST_PHI_CONFLICT'
  | 'SPRAY_WEATHER_RISK'
  | 'HARVEST_WEATHER_RISK'
  | 'STANDING_WATER_CONCERN'
  | 'IRRIGATION_UNCERTAIN_EVIDENCE'
  | 'HARVEST_URGENCY_STALE_MANDI'
  | 'FARMER_CONTEXT_CONFLICT';

export interface CrossSkillConflict {
  code: CrossSkillConflictCode;
  severity: 'critical' | 'warning' | 'info';
  farmId: string;
  plotId?: string;
  cropRaw?: string;
  message: string;
}

export interface SpraySchedulePlotInput {
  pesticideName?: string | null;
  urgency?: SprayUrgency | null;
  instructions: FarmerSprayInstructions;
  harvest?: HarvestScheduleInput;
}

export interface SprayPlotContext {
  /** Remaining Pre-Harvest Interval days from an explicitly supplied label, if any. */
  activePhiRemainingDays?: number;
  sprayStatus?: 'DO_NOT_SPRAY' | 'WAIT_AND_RECHECK' | 'CONDITIONS_SATISFIED' | 'UNKNOWN';
  spraySummary?: string;
}

export interface MandiBriefSummary {
  cropRaw: string;
  state: string;
  status: 'available' | 'unavailable' | 'skipped';
  modalInrPerKg: number | null;
  arrivalDate: string | null;
  isBenchmark: boolean;
  isStale: boolean;
  note: string;
}

export interface CropPlotBriefing {
  plotId: string;
  cropRaw: string;
  irrigation: IrrigationDecisionResult | null;
  harvest: HarvestDecisionResult | null;
  spray: SprayPlotContext | null;
  sprayResult?: SprayScheduleResult | null;
  mandi: MandiBriefSummary | null;
}

export interface FarmBriefing {
  farmId: string;
  label: string;
  locationConfirmed: boolean;
  weatherStatus: NormalizedWeatherBundle['quality']['status'] | 'unavailable';
  weatherFreshness: DataFreshness;
  weatherErrorCode?: string;
  plots: CropPlotBriefing[];
  conflicts: CrossSkillConflict[];
  missingInformation: string[];
}

export interface MorningBriefingResult {
  farmerId: string;
  generatedAt: string;
  dateIst: string;
  farms: FarmBriefing[];
  conflicts: CrossSkillConflict[];
  followUpQuestion: string | null;
  formattedText: string;
  chunks: string[];
}
