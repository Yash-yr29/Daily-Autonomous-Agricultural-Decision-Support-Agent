/**
 * Multi-Source Mandi Price Orchestrator (Phase M1.6 + M1.7).
 *
 * Coordinates controlled fallback & benchmark retrieval:
 * - Primary: `9ef84268-d588-465a-a308-a864a43d0070` (today's rolling snapshot)
 * - Secondary: `35985678-0d79-46b4-9ed6-6f13308a1d24` (variety-wise recent dates T-1..T-3 IST)
 * - M1.7 Benchmark: When local-state search has no usable records after T-1..T-3,
 *   queries neighbouring states first, then national (all states) on `35985678-...`
 *   using exact Arrival_Date filters without mixing dates or local/external observations.
 */

import { getNeighbouringStates } from "../geography.ts";
import {
  DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
  type MandiPriceRecord,
} from "../types.ts";
import { deduplicateAndDetectConflicts } from "../validate.ts";
import {
  fetchDataGovMandiPrices,
  type DataGovMandiClientOptions,
  type DataGovMandiQuery,
} from "./data-gov-in.ts";
import { fetchDataGovVarietyMandiPrices } from "./data-gov-in-variety.ts";
import {
  DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
  type MandiBenchmarkMetadata,
  type MandiOrchestratorResult,
  type MandiProviderMetadata,
} from "./types.ts";

function getIstDateParts(now: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);

  return {
    year: Number(parts.find((p) => p.type === "year")?.value ?? "1970"),
    month: Number(parts.find((p) => p.type === "month")?.value ?? "01"),
    day: Number(parts.find((p) => p.type === "day")?.value ?? "01"),
  };
}

export function getIstOffsetCalendarDates(
  now: Date,
  offsets: readonly number[] = [1, 2, 3],
): Array<{ ddmmyyyy: string; isoDate: string }> {
  const { year, month, day } = getIstDateParts(now);
  return offsets.map((offsetDays) => {
    const dt = new Date(Date.UTC(year, month - 1, day - offsetDays));
    const y = String(dt.getUTCFullYear()).padStart(4, "0");
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dt.getUTCDate()).padStart(2, "0");
    return {
      ddmmyyyy: `${d}/${m}/${y}`,
      isoDate: `${y}-${m}-${d}`,
    };
  });
}

function emptyBenchmark(localDataAvailable: boolean): MandiBenchmarkMetadata {
  return {
    localDataAvailable,
    benchmarkAvailable: false,
    benchmarkType: null,
    benchmarkStates: [],
    benchmarkRecords: [],
    benchmarkDeduplication: null,
    benchmarkProviderMetadata: null,
    benchmarkReportingDates: [],
    benchmarkSourceResourceId: null,
    benchmarkAttemptedStates: [],
    benchmarkAttemptedDates: [],
    benchmarkError: null,
  };
}

function combineProviderMetadata(
  items: MandiProviderMetadata[],
): MandiProviderMetadata {
  const first = items[0]!;
  return {
    resourceId: first.resourceId,
    retrievedAt: first.retrievedAt,
    providerUpdatedAt: first.providerUpdatedAt,
    totalAvailable: items.reduce((sum, m) => sum + m.totalAvailable, 0),
    fetchedRawCount: items.reduce((sum, m) => sum + m.fetchedRawCount, 0),
    rejectedRecordCount: items.reduce((sum, m) => sum + m.rejectedRecordCount, 0),
    rejectedReasons: items.flatMap((m) => m.rejectedReasons),
    pagesFetched: items.reduce((sum, m) => sum + m.pagesFetched, 0),
    isPartial: items.some((m) => m.isPartial),
    partialReason: items.find((m) => m.partialReason !== null)?.partialReason ?? null,
  };
}

export interface MultiSourceMandiOptions extends DataGovMandiClientOptions {
  primaryFetchImpl?: DataGovMandiClientOptions["fetchImpl"];
  secondaryFetchImpl?: DataGovMandiClientOptions["fetchImpl"];
}

export async function fetchMandiPricesWithFallback(
  query: DataGovMandiQuery = {},
  options: MultiSourceMandiOptions = {},
): Promise<MandiOrchestratorResult> {
  const now = options.now ?? new Date();
  const primaryOptions: DataGovMandiClientOptions = {
    ...options,
    now,
    fetchImpl: options.primaryFetchImpl ?? options.fetchImpl,
  };
  const secondaryOptions: DataGovMandiClientOptions = {
    ...options,
    now,
    fetchImpl: options.secondaryFetchImpl ?? options.fetchImpl,
  };

  // 1. Always query Primary (9ef84268-...) first.
  const primary = await fetchDataGovMandiPrices(query, primaryOptions);

  // Never silently fall back on primary errors (auth, timeout, HTTP, JSON, API error).
  if (!primary.ok) {
    return {
      ok: false,
      error: primary.error,
      fallback: {
        sourceResourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
        fallbackUsed: false,
        fallbackReason: null,
        fallbackAttemptedDates: [],
        selectedFallbackDate: null,
      },
      benchmark: null,
    };
  }

  // Never silently fall back if primary returned records (even if rejected during normalization).
  if (primary.metadata.fetchedRawCount > 0) {
    return {
      ok: true,
      records: primary.records,
      deduplication: primary.deduplication,
      metadata: primary.metadata,
      fallback: {
        sourceResourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
        fallbackUsed: false,
        fallbackReason: null,
        fallbackAttemptedDates: [],
        selectedFallbackDate: null,
      },
      benchmark: emptyBenchmark(primary.records.length > 0),
    };
  }

  // 2. Primary succeeded with zero records: sequentially try T-1, T-2, T-3 (IST) for local state.
  const candidateDates = getIstOffsetCalendarDates(now, [1, 2, 3]);
  const attemptedIsoDates: string[] = [];
  let lastEmptySecondary: Extract<
    Awaited<ReturnType<typeof fetchDataGovVarietyMandiPrices>>,
    { ok: true }
  > | null = null;

  for (const candidate of candidateDates) {
    attemptedIsoDates.push(candidate.isoDate);

    // Secondary uses ONLY verified API filters: State, Commodity, Arrival_Date.
    const secondary = await fetchDataGovVarietyMandiPrices(
      {
        state: query.state,
        commodity: query.commodity,
        arrivalDateDdmmyyyy: candidate.ddmmyyyy,
      },
      secondaryOptions,
    );

    if (!secondary.ok) {
      return {
        ok: false,
        error: secondary.error,
        fallback: {
          sourceResourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
          fallbackUsed: true,
          fallbackReason: `PRIMARY_EMPTY_SECONDARY_FAILED_ON_${candidate.isoDate}`,
          fallbackAttemptedDates: attemptedIsoDates,
          selectedFallbackDate: null,
        },
        benchmark: null,
      };
    }

    const hasValidNormalizedRecords =
      secondary.records.length > 0 || secondary.deduplication.conflicts.length > 0;

    if (hasValidNormalizedRecords) {
      return {
        ok: true,
        records: secondary.records,
        deduplication: secondary.deduplication,
        metadata: secondary.metadata,
        fallback: {
          sourceResourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
          fallbackUsed: true,
          fallbackReason: "PRIMARY_RETURNED_ZERO_RECORDS",
          fallbackAttemptedDates: attemptedIsoDates,
          selectedFallbackDate: candidate.isoDate,
        },
        benchmark: emptyBenchmark(true),
      };
    }

    lastEmptySecondary = secondary;
  }

  // 3. M1.7 Regional & National Benchmark: only when local-state has no usable records after T-1..T-3.
  const localStateLower = (query.state ?? "").trim().toLowerCase();
  const neighbours = query.state ? getNeighbouringStates(query.state) : [];
  const benchmarkAttemptedStates: string[] = [];
  const benchmarkAttemptedDates: string[] = [];

  // 3a. Search geographically neighbouring states first (date by date, never mixing dates).
  if (neighbours.length > 0) {
    for (const candidate of candidateDates) {
      if (!benchmarkAttemptedDates.includes(candidate.isoDate)) {
        benchmarkAttemptedDates.push(candidate.isoDate);
      }

      const dateRecords: MandiPriceRecord[] = [];
      const dateMeta: MandiProviderMetadata[] = [];

      for (const neighbourState of neighbours) {
        if (!benchmarkAttemptedStates.includes(neighbourState)) {
          benchmarkAttemptedStates.push(neighbourState);
        }

        const neighbourRes = await fetchDataGovVarietyMandiPrices(
          {
            state: neighbourState,
            commodity: query.commodity,
            arrivalDateDdmmyyyy: candidate.ddmmyyyy,
          },
          secondaryOptions,
        );

        if (!neighbourRes.ok) {
          return {
            ok: false,
            error: neighbourRes.error,
            fallback: {
              sourceResourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
              fallbackUsed: true,
              fallbackReason: "PRIMARY_AND_T1_TO_T3_EMPTY",
              fallbackAttemptedDates: attemptedIsoDates,
              selectedFallbackDate: null,
            },
            benchmark: {
              ...emptyBenchmark(false),
              benchmarkAttemptedStates,
              benchmarkAttemptedDates,
              benchmarkError: neighbourRes.error,
            },
          };
        }

        dateMeta.push(neighbourRes.metadata);
        if (neighbourRes.records.length > 0) {
          dateRecords.push(...neighbourRes.records);
        }
      }

      if (dateRecords.length > 0) {
        const dedup = deduplicateAndDetectConflicts(dateRecords);
        const statesFound = Array.from(
          new Set(dedup.uniqueRecords.map((r) => r.state)),
        );
        const datesFound = Array.from(
          new Set(dedup.uniqueRecords.map((r) => r.arrivalDate)),
        );
        return {
          ok: true,
          records: [],
          deduplication: (lastEmptySecondary ?? primary).deduplication,
          metadata: (lastEmptySecondary ?? primary).metadata,
          fallback: {
            sourceResourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
            fallbackUsed: true,
            fallbackReason: "PRIMARY_AND_T1_TO_T3_EMPTY",
            fallbackAttemptedDates: attemptedIsoDates,
            selectedFallbackDate: null,
          },
          benchmark: {
            localDataAvailable: false,
            benchmarkAvailable: true,
            benchmarkType: "neighbouring_state",
            benchmarkStates: statesFound,
            benchmarkRecords: dedup.uniqueRecords,
            benchmarkDeduplication: dedup,
            benchmarkProviderMetadata: combineProviderMetadata(dateMeta),
            benchmarkReportingDates: datesFound,
            benchmarkSourceResourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
            benchmarkAttemptedStates,
            benchmarkAttemptedDates,
            benchmarkError: null,
          },
        };
      }
    }
  }

  // 3b. Search national (other Indian states) only if no neighbouring-state benchmark was found.
  for (const candidate of candidateDates) {
    if (!benchmarkAttemptedDates.includes(candidate.isoDate)) {
      benchmarkAttemptedDates.push(candidate.isoDate);
    }

    const nationalRes = await fetchDataGovVarietyMandiPrices(
      {
        commodity: query.commodity,
        arrivalDateDdmmyyyy: candidate.ddmmyyyy,
      },
      secondaryOptions,
    );

    if (!nationalRes.ok) {
      return {
        ok: false,
        error: nationalRes.error,
        fallback: {
          sourceResourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
          fallbackUsed: true,
          fallbackReason: "PRIMARY_AND_T1_TO_T3_EMPTY",
          fallbackAttemptedDates: attemptedIsoDates,
          selectedFallbackDate: null,
        },
        benchmark: {
          ...emptyBenchmark(false),
          benchmarkAttemptedStates,
          benchmarkAttemptedDates,
          benchmarkError: nationalRes.error,
        },
      };
    }

    const externalRecords = nationalRes.records.filter(
      (r) => r.state.trim().toLowerCase() !== localStateLower,
    );

    if (externalRecords.length > 0) {
      const dedup = deduplicateAndDetectConflicts(externalRecords);
      const statesFound = Array.from(
        new Set(dedup.uniqueRecords.map((r) => r.state)),
      );
      const datesFound = Array.from(
        new Set(dedup.uniqueRecords.map((r) => r.arrivalDate)),
      );
      return {
        ok: true,
        records: [],
        deduplication: (lastEmptySecondary ?? primary).deduplication,
        metadata: (lastEmptySecondary ?? primary).metadata,
        fallback: {
          sourceResourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
          fallbackUsed: true,
          fallbackReason: "PRIMARY_AND_T1_TO_T3_EMPTY",
          fallbackAttemptedDates: attemptedIsoDates,
          selectedFallbackDate: null,
        },
        benchmark: {
          localDataAvailable: false,
          benchmarkAvailable: true,
          benchmarkType: "national",
          benchmarkStates: statesFound,
          benchmarkRecords: dedup.uniqueRecords,
          benchmarkDeduplication: dedup,
          benchmarkProviderMetadata: nationalRes.metadata,
          benchmarkReportingDates: datesFound,
          benchmarkSourceResourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
          benchmarkAttemptedStates,
          benchmarkAttemptedDates,
          benchmarkError: null,
        },
      };
    }
  }

  // 4. No usable records locally or in regional/national benchmarks.
  const emptyResult = lastEmptySecondary ?? primary;
  return {
    ok: true,
    records: [],
    deduplication: emptyResult.deduplication,
    metadata: emptyResult.metadata,
    fallback: {
      sourceResourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
      fallbackUsed: true,
      fallbackReason: "PRIMARY_AND_T1_TO_T3_EMPTY",
      fallbackAttemptedDates: attemptedIsoDates,
      selectedFallbackDate: null,
    },
    benchmark: {
      ...emptyBenchmark(false),
      benchmarkAttemptedStates,
      benchmarkAttemptedDates,
    },
  };
}
