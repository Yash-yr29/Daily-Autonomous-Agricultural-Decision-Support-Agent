import type { MandiDeduplicationResult, MandiPriceRecord } from "../types.ts";
import type {
  DataGovMandiError,
  RejectedMandiRecord,
} from "./data-gov-in.ts";

export const DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID =
  "35985678-0d79-46b4-9ed6-6f13308a1d24" as const;

export interface MandiProviderMetadata {
  resourceId: string;
  retrievedAt: string;
  providerUpdatedAt: string | null;
  totalAvailable: number;
  fetchedRawCount: number;
  rejectedRecordCount: number;
  rejectedReasons: RejectedMandiRecord[];
  pagesFetched: number;
  isPartial: boolean;
  partialReason: "PAGE_LIMIT_REACHED" | "RECORD_LIMIT_REACHED" | null;
}

export type MandiProviderFetchResult =
  | {
      ok: true;
      records: MandiPriceRecord[];
      deduplication: MandiDeduplicationResult;
      metadata: MandiProviderMetadata;
    }
  | {
      ok: false;
      error: DataGovMandiError;
    };

export interface MandiFallbackMetadata {
  sourceResourceId: string;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  fallbackAttemptedDates: string[];
  selectedFallbackDate: string | null;
}

export type MandiBenchmarkType = "neighbouring_state" | "national";

export interface MandiBenchmarkMetadata {
  localDataAvailable: boolean;
  benchmarkAvailable: boolean;
  benchmarkType: MandiBenchmarkType | null;
  benchmarkStates: string[];
  benchmarkRecords: MandiPriceRecord[];
  benchmarkDeduplication: MandiDeduplicationResult | null;
  benchmarkProviderMetadata: MandiProviderMetadata | null;
  benchmarkReportingDates: string[];
  benchmarkSourceResourceId: string | null;
  benchmarkAttemptedStates: string[];
  benchmarkAttemptedDates: string[];
  benchmarkError: DataGovMandiError | null;
}

export type MandiOrchestratorResult =
  | {
      ok: true;
      records: MandiPriceRecord[];
      deduplication: MandiDeduplicationResult;
      metadata: MandiProviderMetadata;
      fallback: MandiFallbackMetadata;
      benchmark: MandiBenchmarkMetadata;
    }
  | {
      ok: false;
      error: DataGovMandiError;
      fallback: MandiFallbackMetadata;
      benchmark: MandiBenchmarkMetadata | null;
    };
