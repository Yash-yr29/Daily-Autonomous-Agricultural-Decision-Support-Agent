/**
 * Normalized Mandi Price Intelligence types (Phase M1.1 — Data Foundation).
 *
 * Verified primary data source:
 * - data.gov.in Resource ID: `9ef84268-d588-465a-a308-a864a43d0070`
 *   ("Current Daily Price of Various Commodities from Various Markets (Mandi)")
 * - Historical archive (documented only, NOT integrated in M1):
 *   `35985678-0d79-46b4-9ed6-6f13308a1d24` ("Variety-wise Daily Market Prices Data of Commodity")
 */

export const DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID =
  "9ef84268-d588-465a-a308-a864a43d0070" as const;

export const DATA_GOV_IN_MANDI_ATTRIBUTION =
  "Source: AGMARKNET via data.gov.in (OGDL-India)" as const;

export type SupportedCommodity = "tomato" | "onion" | (string & {});

export type MandiPriceUnit = "INR/quintal" | "INR/kg";

export type MandiPriceFreshness = "fresh" | "recent" | "stale" | "unknown";

export type MandiQualityStatus = "high" | "moderate" | "low" | "insufficient";

export interface RawDataGovMandiRecord {
  state?: string | null;
  district?: string | null;
  market?: string | null;
  commodity?: string | null;
  variety?: string | null;
  grade?: string | null;
  arrival_date?: string | null;
  min_price?: number | string | null;
  max_price?: number | string | null;
  modal_price?: number | string | null;
}

export interface MandiSourceMetadata {
  provider: "data.gov.in";
  resourceId: string;
  attribution: string;
}

export interface MandiPriceRecord {
  state: string;
  district: string;
  market: string;
  commodity: SupportedCommodity;
  variety: string | null;
  grade: string | null;
  /** Normalized minimum price in INR per kg, or null if unavailable. */
  minPriceInrPerKg: number | null;
  /** Normalized maximum price in INR per kg, or null if unavailable. */
  maxPriceInrPerKg: number | null;
  /** Normalized modal (most common) price in INR per kg, or null if unavailable. */
  modalPriceInrPerKg: number | null;
  /** Original unit reported by provider. */
  rawUnit: "INR/quintal";
  /** Original minimum price in rawUnit, or null if unavailable. */
  rawMinPrice: number | null;
  /** Original maximum price in rawUnit, or null if unavailable. */
  rawMaxPrice: number | null;
  /** Original modal price in rawUnit, or null if unavailable. */
  rawModalPrice: number | null;
  /** Reporting / arrival calendar date in YYYY-MM-DD format (kept separate from retrieval time). */
  arrivalDate: string;
  /** ISO-8601 timestamp with timezone when this record was retrieved from the provider. */
  retrievedAt: string;
  /** ISO-8601 timestamp when the provider resource was last updated, if reported. */
  providerUpdatedAt: string | null;
  source: MandiSourceMetadata;
}

export interface MandiRecordConflict {
  key: string;
  arrivalDate: string;
  market: string;
  commodity: SupportedCommodity;
  variety: string | null;
  grade: string | null;
  records: MandiPriceRecord[];
}

export interface MandiDeduplicationResult {
  uniqueRecords: MandiPriceRecord[];
  exactDuplicateCount: number;
  conflicts: MandiRecordConflict[];
}

export interface MandiDataQuality {
  status: MandiQualityStatus;
  freshness: MandiPriceFreshness;
  reasons: string[];
  missingFields: string[];
  exactDuplicateCount: number;
  conflictCount: number;
  mixedDatesDetected: boolean;
}
