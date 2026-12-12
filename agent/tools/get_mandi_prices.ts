import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  buildMandiPriceIntelligence,
  fetchMandiPricesWithFallback,
  type DataGovMandiClientOptions,
  type MandiIntelligenceQuery,
  type MandiPriceIntelligence,
} from "../lib/market/index.ts";

const inputSchema = z.object({
  commodity: z
    .string()
    .optional()
    .describe(
      "Crop/commodity name (supports Tomato, Onion, Wheat, Rice, or Paddy/Dhan).",
    ),
  state: z
    .string()
    .optional()
    .describe("Indian state name (supports Maharashtra or Bihar)."),
  district: z.string().optional().describe("Optional district filter."),
  market: z.string().optional().describe("Optional APMC/market name filter."),
  variety: z
    .string()
    .optional()
    .describe("Optional variety filter applied locally to fetched records."),
  grade: z
    .string()
    .optional()
    .describe("Optional grade filter applied locally to fetched records."),
  arrivalDate: z
    .string()
    .optional()
    .describe("Optional reporting date filter (YYYY-MM-DD) applied locally."),
  sortOrder: z
    .enum(["desc", "asc"])
    .optional()
    .describe("Ranking sort order by modal price (default: desc)."),
});

const marketPointSchema = z.object({
  rank: z.number(),
  market: z.string(),
  district: z.string(),
  state: z.string(),
  commodity: z.string(),
  variety: z.string(),
  grade: z.string(),
  modalPriceInrPerKg: z.number(),
  minPriceInrPerKg: z.number().nullable(),
  maxPriceInrPerKg: z.number().nullable(),
  arrivalDate: z.string(),
});

const comparableGroupSchema = z.object({
  groupKey: z.string(),
  commodity: z.string(),
  arrivalDate: z.string(),
  variety: z.string(),
  grade: z.string(),
  marketCount: z.number(),
  recordCount: z.number(),
  averageModalInrPerKg: z.number(),
  medianModalInrPerKg: z.number(),
  lowestModalMarket: marketPointSchema,
  highestModalMarket: marketPointSchema,
  modalSpreadInrPerKg: z.number(),
  ranking: z.array(marketPointSchema),
});

const mandiOutputIntelligenceSchema = z.object({
  generatedAt: z.string(),
  query: z.object({
    commodity: z.string().optional(),
    state: z.string().optional(),
    district: z.string().optional(),
    market: z.string().optional(),
    variety: z.string().optional(),
    grade: z.string().optional(),
    arrivalDate: z.string().optional(),
    sortOrder: z.enum(["desc", "asc"]).optional(),
  }),
  latestReportingDate: z.string().nullable(),
  distinctReportingDates: z.array(z.string()),
  latestDateAgeDays: z.number().nullable(),
  marketCount: z.number(),
  validRecordsCount: z.number(),
  isDirectlyComparable: z.boolean(),
  limitations: z.array(z.string()),
  comparableGroups: z.array(comparableGroupSchema),
  ranking: z.array(marketPointSchema),
  summary: z.object({
    minReportedPriceInrPerKg: z.number().nullable(),
    maxReportedPriceInrPerKg: z.number().nullable(),
    averageModalInrPerKg: z.number().nullable(),
    medianModalInrPerKg: z.number().nullable(),
    lowestModalMarket: marketPointSchema.nullable(),
    highestModalMarket: marketPointSchema.nullable(),
    modalSpreadInrPerKg: z.number().nullable(),
  }),
  dataQuality: z.object({
    status: z.enum(["high", "moderate", "low", "insufficient"]),
    freshness: z.enum(["fresh", "recent", "stale", "unknown"]),
    totalAvailable: z.number().nullable(),
    totalRecordsReceived: z.number(),
    validRecordsCount: z.number(),
    rejectedRecordCount: z.number(),
    rejectedReasonSummary: z.array(
      z.object({
        field: z.string(),
        message: z.string(),
        count: z.number(),
      }),
    ),
    missingVarietyOrGradeCount: z.number(),
    exactDuplicateCount: z.number(),
    conflictCount: z.number(),
    mixedDatesDetected: z.boolean(),
    reportingDateCoverage: z.array(z.string()),
    isPartial: z.boolean(),
    partialReason: z.string().nullable(),
    sourceResourceId: z.string(),
    fallbackUsed: z.boolean(),
    fallbackReason: z.string().nullable(),
    fallbackAttemptedDates: z.array(z.string()),
    selectedFallbackDate: z.string().nullable(),
    retrievedAt: z.string(),
    providerUpdatedAt: z.string().nullable(),
    reasons: z.array(z.string()),
    missingFields: z.array(z.string()),
  }),
  conflicts: z.array(
    z.object({
      key: z.string(),
      arrivalDate: z.string(),
      market: z.string(),
      commodity: z.string(),
      variety: z.string().nullable(),
      grade: z.string().nullable(),
      modalPricesInrPerKg: z.array(z.number().nullable()),
      recordCount: z.number(),
    }),
  ),
  signals: z.array(
    z.object({
      id: z.enum([
        "NO_MATCHING_RECORDS",
        "NO_COMPARABLE_RECORDS",
        "MULTIPLE_COMPARISON_GROUPS",
        "STALE_MARKET_DATA",
        "ANOMALOUS_FUTURE_DATE",
        "PARTIAL_PROVIDER_FETCH",
        "CONFLICTING_MARKET_RECORDS",
        "MIXED_REPORTING_DATES",
        "HIGH_PRICE_SPREAD",
      ]),
      severity: z.enum(["info", "advisory", "warning"]),
      explanation: z.string(),
    }),
  ),
  insights: z.array(z.string()),
  attribution: z.string(),
  disclaimer: z.string(),
});

const benchmarkRecordSchema = z.object({
  state: z.string(),
  district: z.string(),
  market: z.string(),
  commodity: z.string(),
  variety: z.string().nullable(),
  grade: z.string().nullable(),
  arrivalDate: z.string(),
  minPriceInrPerKg: z.number().nullable(),
  maxPriceInrPerKg: z.number().nullable(),
  modalPriceInrPerKg: z.number().nullable(),
  unit: z.literal("INR/kg"),
});

const benchmarkSchema = z.object({
  localDataAvailable: z.boolean(),
  benchmarkAvailable: z.boolean(),
  benchmarkType: z.enum(["neighbouring_state", "national"]).nullable(),
  benchmarkStates: z.array(z.string()),
  benchmarkRecords: z.array(benchmarkRecordSchema),
  benchmarkReportingDates: z.array(z.string()),
  benchmarkSourceResourceId: z.string().nullable(),
  benchmarkAttemptedStates: z.array(z.string()),
  benchmarkAttemptedDates: z.array(z.string()),
  benchmarkRetrievedAt: z.string().nullable(),
  benchmarkIsDirectlyComparable: z.boolean().nullable(),
  benchmarkAverageModalInrPerKg: z.number().nullable(),
  benchmarkLimitations: z.array(z.string()),
  benchmarkDisclaimer: z.string().nullable(),
});

const outputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    intelligence: mandiOutputIntelligenceSchema,
    benchmark: benchmarkSchema,
  }),
  z.object({
    ok: z.literal(false),
    errorCode: z.string(),
    message: z.string(),
  }),
]);

export type GetMandiPricesInput = z.infer<typeof inputSchema>;
export type GetMandiPricesOutput = z.infer<typeof outputSchema>;

export interface GetMandiPricesDeps {
  fetchImpl?: DataGovMandiClientOptions["fetchImpl"];
  primaryFetchImpl?: DataGovMandiClientOptions["fetchImpl"];
  secondaryFetchImpl?: DataGovMandiClientOptions["fetchImpl"];
  timeoutMs?: number;
  now?: Date;
  apiKey?: string;
  env?: Record<string, string | undefined>;
  pageSize?: number;
  maxPages?: number;
  maxRecords?: number;
}

function normalizeSupportedCommodity(raw: string | undefined):
  | {
      ok: true;
      value:
        | "Tomato"
        | "Onion"
        | "Wheat"
        | "Rice"
        | "Paddy(Common)"
        | "Paddy(Dhan)(Common)";
    }
  | { ok: false; errorCode: "MISSING_COMMODITY" | "UNSUPPORTED_COMMODITY"; message: string } {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return {
      ok: false,
      errorCode: "MISSING_COMMODITY",
      message:
        "Crop/commodity is required. Ask the farmer which crop they want prices for (currently Tomato, Onion, Wheat, Rice, or Paddy/Dhan).",
    };
  }
  const lower = trimmed.toLowerCase();
  if (lower === "tomato" || lower === "tomatoes") {
    return { ok: true, value: "Tomato" };
  }
  if (lower === "onion" || lower === "onions") {
    return { ok: true, value: "Onion" };
  }
  if (lower === "wheat") {
    return { ok: true, value: "Wheat" };
  }
  if (lower === "rice") {
    return { ok: true, value: "Rice" };
  }
  if (
    lower === "paddy" ||
    lower === "dhan" ||
    lower === "paddy (dhan)" ||
    lower === "paddy(dhan)" ||
    lower === "paddy(common)"
  ) {
    return { ok: true, value: "Paddy(Common)" };
  }
  if (
    lower === "paddy(dhan)(common)" ||
    lower === "paddy (dhan) (common)"
  ) {
    return { ok: true, value: "Paddy(Dhan)(Common)" };
  }
  return {
    ok: false,
    errorCode: "UNSUPPORTED_COMMODITY",
    message: `Commodity "${trimmed}" is not supported yet. Currently Tomato, Onion, Wheat, Rice, and Paddy (Dhan) are supported.`,
  };
}

function normalizeSupportedState(raw: string | undefined):
  | { ok: true; value: "Maharashtra" | "Bihar" }
  | { ok: false; errorCode: "MISSING_STATE" | "UNSUPPORTED_STATE"; message: string } {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return {
      ok: false,
      errorCode: "MISSING_STATE",
      message:
        "State is required. Ask the farmer which state they are in (currently Maharashtra or Bihar is supported).",
    };
  }
  const lower = trimmed.toLowerCase();
  if (lower === "maharashtra") {
    return { ok: true, value: "Maharashtra" };
  }
  if (lower === "bihar") {
    return { ok: true, value: "Bihar" };
  }
  return {
    ok: false,
    errorCode: "UNSUPPORTED_STATE",
    message: `State "${trimmed}" is not supported yet. Currently only Maharashtra and Bihar are supported.`,
  };
}

function isValidIsoCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function cleanOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function summarizeRejectedReasons(
  rejectedReasons: MandiPriceIntelligence["dataQuality"]["rejectedReasons"],
): Array<{ field: string; message: string; count: number }> {
  const counts = new Map<string, { field: string; message: string; count: number }>();
  for (const item of rejectedReasons) {
    for (const issue of item.issues) {
      const key = `${issue.field}::${issue.message}`;
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { field: issue.field, message: issue.message, count: 1 });
      }
    }
  }
  return Array.from(counts.values()).sort(
    (a, b) =>
      b.count - a.count ||
      a.field.localeCompare(b.field) ||
      a.message.localeCompare(b.message),
  );
}

export async function executeGetMandiPrices(
  input: GetMandiPricesInput,
  deps: GetMandiPricesDeps = {},
): Promise<GetMandiPricesOutput> {
  const commodityCheck = normalizeSupportedCommodity(input.commodity);
  if (!commodityCheck.ok) {
    return {
      ok: false,
      errorCode: commodityCheck.errorCode,
      message: commodityCheck.message,
    };
  }

  const stateCheck = normalizeSupportedState(input.state);
  if (!stateCheck.ok) {
    return {
      ok: false,
      errorCode: stateCheck.errorCode,
      message: stateCheck.message,
    };
  }

  const arrivalDate = cleanOptional(input.arrivalDate);
  if (arrivalDate !== undefined && !isValidIsoCalendarDate(arrivalDate)) {
    return {
      ok: false,
      errorCode: "INVALID_INPUT",
      message: "arrivalDate must be a valid calendar date in YYYY-MM-DD format.",
    };
  }

  const district = cleanOptional(input.district);
  const market = cleanOptional(input.market);
  const variety = cleanOptional(input.variety);
  const grade = cleanOptional(input.grade);

  // Only pass verified API filters (state, commodity, district, market) to primary;
  // secondary fallback uses only verified filters (State, Commodity, Arrival_Date).
  // variety, grade, and arrivalDate are applied locally in buildMandiPriceIntelligence.
  const fetchResult = await fetchMandiPricesWithFallback(
    {
      commodity: commodityCheck.value,
      state: stateCheck.value,
      district,
      market,
    },
    {
      fetchImpl: deps.fetchImpl,
      primaryFetchImpl: deps.primaryFetchImpl,
      secondaryFetchImpl: deps.secondaryFetchImpl,
      timeoutMs: deps.timeoutMs,
      now: deps.now,
      apiKey: deps.apiKey,
      env: deps.env ?? process.env,
      pageSize: deps.pageSize,
      maxPages: deps.maxPages,
      maxRecords: deps.maxRecords,
    },
  );

  if (!fetchResult.ok) {
    return {
      ok: false,
      errorCode: fetchResult.error.code,
      message: fetchResult.error.userMessage,
    };
  }

  const intelligenceQuery: MandiIntelligenceQuery = {
    commodity: commodityCheck.value,
    state: stateCheck.value,
    ...(district ? { district } : {}),
    ...(market ? { market } : {}),
    ...(variety ? { variety } : {}),
    ...(grade ? { grade } : {}),
    ...(arrivalDate ? { arrivalDate } : {}),
    ...(input.sortOrder ? { sortOrder: input.sortOrder } : {}),
  };

  const intelligence = buildMandiPriceIntelligence(
    fetchResult.records,
    intelligenceQuery,
    {
      now: deps.now,
      totalAvailable: fetchResult.metadata.totalAvailable,
      fetchedRawCount: fetchResult.metadata.fetchedRawCount,
      exactDuplicateCount: fetchResult.deduplication.exactDuplicateCount,
      conflicts: fetchResult.deduplication.conflicts,
      rejectedRecordCount: fetchResult.metadata.rejectedRecordCount,
      rejectedReasons: fetchResult.metadata.rejectedReasons,
      isPartial: fetchResult.metadata.isPartial,
      partialReason: fetchResult.metadata.partialReason,
    },
  );

  const benchmarkInfo = fetchResult.benchmark;
  const benchmarkIntelligence =
    benchmarkInfo.benchmarkAvailable && benchmarkInfo.benchmarkRecords.length > 0
      ? buildMandiPriceIntelligence(
          benchmarkInfo.benchmarkRecords,
          {
            commodity: commodityCheck.value,
            ...(variety ? { variety } : {}),
            ...(grade ? { grade } : {}),
            ...(arrivalDate ? { arrivalDate } : {}),
            ...(input.sortOrder ? { sortOrder: input.sortOrder } : {}),
          },
          {
            now: deps.now,
            totalAvailable: benchmarkInfo.benchmarkProviderMetadata?.totalAvailable,
            fetchedRawCount: benchmarkInfo.benchmarkProviderMetadata?.fetchedRawCount,
            exactDuplicateCount:
              benchmarkInfo.benchmarkDeduplication?.exactDuplicateCount ?? 0,
            conflicts: benchmarkInfo.benchmarkDeduplication?.conflicts ?? [],
            rejectedRecordCount:
              benchmarkInfo.benchmarkProviderMetadata?.rejectedRecordCount ?? 0,
            rejectedReasons:
              benchmarkInfo.benchmarkProviderMetadata?.rejectedReasons ?? [],
            isPartial: benchmarkInfo.benchmarkProviderMetadata?.isPartial ?? false,
            partialReason:
              benchmarkInfo.benchmarkProviderMetadata?.partialReason ?? null,
          },
        )
      : null;

  return {
    ok: true,
    intelligence: {
      generatedAt: intelligence.generatedAt,
      query: intelligence.query,
      latestReportingDate: intelligence.latestReportingDate,
      distinctReportingDates: intelligence.distinctReportingDates,
      latestDateAgeDays: intelligence.latestDateAgeDays,
      marketCount: intelligence.marketCount,
      validRecordsCount: intelligence.validRecordsCount,
      isDirectlyComparable: intelligence.isDirectlyComparable,
      limitations: intelligence.limitations,
      comparableGroups: intelligence.comparableGroups,
      ranking: intelligence.ranking,
      summary: intelligence.summary,
      dataQuality: {
        status: intelligence.dataQuality.status,
        freshness: intelligence.dataQuality.freshness,
        totalAvailable: intelligence.dataQuality.totalAvailable,
        totalRecordsReceived: intelligence.dataQuality.totalRecordsReceived,
        validRecordsCount: intelligence.dataQuality.validRecordsCount,
        rejectedRecordCount: intelligence.dataQuality.rejectedRecordCount,
        rejectedReasonSummary: summarizeRejectedReasons(
          intelligence.dataQuality.rejectedReasons,
        ),
        missingVarietyOrGradeCount:
          intelligence.dataQuality.missingVarietyOrGradeCount,
        exactDuplicateCount: intelligence.dataQuality.exactDuplicateCount,
        conflictCount: intelligence.dataQuality.conflictCount,
        mixedDatesDetected: intelligence.dataQuality.mixedDatesDetected,
        reportingDateCoverage: intelligence.dataQuality.reportingDateCoverage,
        isPartial: intelligence.dataQuality.isPartial,
        partialReason: intelligence.dataQuality.partialReason,
        sourceResourceId: fetchResult.fallback.sourceResourceId,
        fallbackUsed: fetchResult.fallback.fallbackUsed,
        fallbackReason: fetchResult.fallback.fallbackReason,
        fallbackAttemptedDates: fetchResult.fallback.fallbackAttemptedDates,
        selectedFallbackDate: fetchResult.fallback.selectedFallbackDate,
        retrievedAt: fetchResult.metadata.retrievedAt,
        providerUpdatedAt: fetchResult.metadata.providerUpdatedAt,
        reasons: intelligence.dataQuality.reasons,
        missingFields: intelligence.dataQuality.missingFields,
      },
      conflicts: intelligence.conflicts.map((conflict) => ({
        key: conflict.key,
        arrivalDate: conflict.arrivalDate,
        market: conflict.market,
        commodity: conflict.commodity,
        variety: conflict.variety,
        grade: conflict.grade,
        modalPricesInrPerKg: conflict.records.map((r) => r.modalPriceInrPerKg),
        recordCount: conflict.records.length,
      })),
      signals: intelligence.signals,
      insights: intelligence.insights,
      attribution: intelligence.attribution,
      disclaimer: intelligence.disclaimer,
    },
    benchmark: {
      localDataAvailable: benchmarkInfo.localDataAvailable,
      benchmarkAvailable: benchmarkInfo.benchmarkAvailable,
      benchmarkType: benchmarkInfo.benchmarkType,
      benchmarkStates: benchmarkInfo.benchmarkStates,
      benchmarkRecords: benchmarkInfo.benchmarkRecords.slice(0, 20).map((r) => ({
        state: r.state,
        district: r.district,
        market: r.market,
        commodity: r.commodity,
        variety: r.variety,
        grade: r.grade,
        arrivalDate: r.arrivalDate,
        minPriceInrPerKg: r.minPriceInrPerKg,
        maxPriceInrPerKg: r.maxPriceInrPerKg,
        modalPriceInrPerKg: r.modalPriceInrPerKg,
        unit: "INR/kg" as const,
      })),
      benchmarkReportingDates: benchmarkInfo.benchmarkReportingDates,
      benchmarkSourceResourceId: benchmarkInfo.benchmarkSourceResourceId,
      benchmarkAttemptedStates: benchmarkInfo.benchmarkAttemptedStates,
      benchmarkAttemptedDates: benchmarkInfo.benchmarkAttemptedDates,
      benchmarkRetrievedAt:
        benchmarkInfo.benchmarkProviderMetadata?.retrievedAt ?? null,
      benchmarkIsDirectlyComparable:
        benchmarkIntelligence?.isDirectlyComparable ?? null,
      benchmarkAverageModalInrPerKg:
        benchmarkIntelligence?.summary.averageModalInrPerKg ?? null,
      benchmarkLimitations: benchmarkIntelligence?.limitations ?? [],
      benchmarkDisclaimer: benchmarkInfo.benchmarkAvailable
        ? "External-state reference prices only (not local-state prices, not guaranteed selling prices, and not a recommendation for interstate transport without full cost/quality verification)."
        : null,
    },
  };
}

export default defineTool({
  description:
    "Fetch and analyze daily mandi prices (in INR/kg) for Tomato, Onion, Wheat, Rice, or Dhan/Paddy in Maharashtra or Bihar from data.gov.in. Applies variety, grade, and arrivalDate filters locally, enforces strict comparability, and preserves freshness, partial-fetch, rejected-record, and conflict warnings.",
  inputSchema,
  outputSchema,
  async execute(input) {
    return executeGetMandiPrices(input);
  },
});
