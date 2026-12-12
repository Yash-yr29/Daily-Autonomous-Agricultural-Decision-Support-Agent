/**
 * data.gov.in Variety-wise Historical/Recent Mandi Price Provider Adapter (Phase M1.6).
 *
 * Resource ID: `35985678-0d79-46b4-9ed6-6f13308a1d24`
 * ("Variety-wise Daily Market Prices Data of Commodity")
 *
 * Safeguards:
 * - Always requires an exact DD/MM/YYYY `arrivalDateDdmmyyyy` filter (never unbounded).
 * - Uses ONLY verified secondary API filters: `filters[State]`, `filters[Commodity]`, `filters[Arrival_Date]`.
 * - Maps TitleCase fields into M1.1 RawDataGovMandiRecord and reuses M1.1 normalization/deduplication.
 * - Preserves records with missing modal price (never fabricates prices).
 * - Never logs or exposes API key or request URL.
 */

import { z } from "zod";
import { parseStrictDdmmyyyyToIsoDate } from "../normalize.ts";
import {
  DATA_GOV_IN_MANDI_ATTRIBUTION,
  type MandiPriceRecord,
  type RawDataGovMandiRecord,
} from "../types.ts";
import {
  deduplicateAndDetectConflicts,
  normalizeAndValidateMandiRecord,
} from "../validate.ts";
import type {
  DataGovMandiClientOptions,
  DataGovMandiErrorCode,
  RejectedMandiRecord,
} from "./data-gov-in.ts";
import {
  DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
  type MandiProviderFetchResult,
} from "./types.ts";

const DATA_GOV_IN_BASE_URL = "https://api.data.gov.in/resource";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_MAX_RECORDS = 1_000;

export interface DataGovVarietyMandiQuery {
  state?: string;
  commodity?: string;
  /** Required exact calendar date in DD/MM/YYYY format. */
  arrivalDateDdmmyyyy: string;
}

const RawVarietyRecordSchema = z.object({
  State: z.string().nullable().optional(),
  District: z.string().nullable().optional(),
  Market: z.string().nullable().optional(),
  Commodity: z.string().nullable().optional(),
  Variety: z.string().nullable().optional(),
  Grade: z.string().nullable().optional(),
  Arrival_Date: z.string().nullable().optional(),
  Min_Price: z.union([z.number(), z.string()]).nullable().optional(),
  Max_Price: z.union([z.number(), z.string()]).nullable().optional(),
  Modal_Price: z.union([z.number(), z.string()]).nullable().optional(),
  Commodity_Code: z.union([z.number(), z.string()]).nullable().optional(),
});

const VarietyEnvelopeSchema = z.object({
  status: z.string().optional(),
  message: z.string().optional(),
  error: z.unknown().optional(),
  total: z.coerce.number().int().nonnegative().optional(),
  count: z.coerce.number().int().nonnegative().optional(),
  limit: z.union([z.string(), z.number()]).optional(),
  offset: z.union([z.string(), z.number()]).optional(),
  updated_date: z.string().nullable().optional(),
  records: z.array(RawVarietyRecordSchema).optional(),
});

function formatCommodityFilter(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "tomato" || lower === "tomatoes") return "Tomato";
  if (lower === "onion" || lower === "onions") return "Onion";
  if (lower === "wheat") return "Wheat";
  if (lower === "rice") return "Rice";
  if (
    lower === "paddy" ||
    lower === "dhan" ||
    lower === "paddy (dhan)" ||
    lower === "paddy(dhan)" ||
    lower === "paddy(common)"
  ) {
    return "Paddy(Common)";
  }
  if (
    lower === "paddy(dhan)(common)" ||
    lower === "paddy (dhan) (common)"
  ) {
    return "Paddy(Dhan)(Common)";
  }
  return trimmed;
}

function buildVarietyRequestUrl(
  query: DataGovVarietyMandiQuery,
  apiKey: string,
  offset: number,
  limit: number,
): string {
  const params = new URLSearchParams({
    "api-key": apiKey,
    format: "json",
    offset: String(offset),
    limit: String(limit),
    "filters[Arrival_Date]": query.arrivalDateDdmmyyyy.trim(),
  });
  // Only verified secondary API filters: State, Commodity, Arrival_Date.
  if (query.state?.trim()) {
    params.set("filters[State]", query.state.trim());
  }
  if (query.commodity?.trim()) {
    params.set("filters[Commodity]", formatCommodityFilter(query.commodity));
  }
  return `${DATA_GOV_IN_BASE_URL}/${DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID}?${params.toString()}`;
}

export async function fetchDataGovVarietyMandiPrices(
  query: DataGovVarietyMandiQuery,
  options: DataGovMandiClientOptions = {},
): Promise<MandiProviderFetchResult> {
  const env = options.env ?? process.env;
  const apiKey = (options.apiKey ?? env.DATA_GOV_IN_API_KEY ?? "").trim();

  if (!apiKey) {
    return {
      ok: false,
      error: {
        code: "MISSING_API_KEY",
        userMessage:
          "Mandi price service is not configured (missing DATA_GOV_IN_API_KEY).",
        diagnostics: { resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID },
      },
    };
  }

  const parsedDate = parseStrictDdmmyyyyToIsoDate(query.arrivalDateDdmmyyyy);
  if (!parsedDate) {
    return {
      ok: false,
      error: {
        code: "INVALID_INPUT",
        userMessage:
          "Historical mandi fallback requires a valid exact arrivalDate in DD/MM/YYYY format.",
        diagnostics: { resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID },
      },
    };
  }

  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (
    !Number.isInteger(pageSize) ||
    pageSize <= 0 ||
    !Number.isInteger(maxPages) ||
    maxPages <= 0 ||
    !Number.isInteger(maxRecords) ||
    maxRecords <= 0
  ) {
    return {
      ok: false,
      error: {
        code: "INVALID_INPUT",
        userMessage: "Pagination limits must be positive integers.",
        diagnostics: { resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID },
      },
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const retrievedAt = (options.now ?? new Date()).toISOString();

  const rawRecords: Array<z.infer<typeof RawVarietyRecordSchema>> = [];
  let pagesFetched = 0;
  let offset = 0;
  let expectedTotal: number | null = null;
  let expectedUpdatedDate: string | null = null;
  let isPartial = false;
  let partialReason: "PAGE_LIMIT_REACHED" | "RECORD_LIMIT_REACHED" | null = null;

  while (true) {
    const remainingCapacity = maxRecords - rawRecords.length;
    const limit = Math.min(pageSize, remainingCapacity);
    const requestUrl = buildVarietyRequestUrl(query, apiKey, offset, limit);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(requestUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const isAbort =
        (err instanceof Error && err.name === "AbortError") ||
        controller.signal.aborted;
      return {
        ok: false,
        error: {
          code: isAbort ? "TIMEOUT" : "NETWORK_ERROR",
          userMessage: isAbort
            ? "Mandi price service request timed out."
            : "Unable to reach the mandi price service.",
          diagnostics: {
            resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
            pagesFetched,
          },
        },
      };
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const code: DataGovMandiErrorCode =
        response.status === 401 || response.status === 403
          ? "AUTH_ERROR"
          : response.status === 429
            ? "RATE_LIMITED"
            : "HTTP_ERROR";
      const userMessage =
        code === "AUTH_ERROR"
          ? "Mandi price service rejected authentication credentials."
          : code === "RATE_LIMITED"
            ? "Mandi price service rate limit reached. Please try again shortly."
            : "Mandi price service returned an unsuccessful response.";
      return {
        ok: false,
        error: {
          code,
          userMessage,
          diagnostics: {
            httpStatus: response.status,
            resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
            pagesFetched,
          },
        },
      };
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      return {
        ok: false,
        error: {
          code: "INVALID_JSON",
          userMessage: "Mandi price service returned unreadable data.",
          diagnostics: {
            httpStatus: response.status,
            resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
            pagesFetched,
          },
        },
      };
    }

    const parsed = VarietyEnvelopeSchema.safeParse(rawJson);
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: "INVALID_RESPONSE",
          userMessage: "Mandi price service returned an unexpected response structure.",
          diagnostics: {
            httpStatus: response.status,
            resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
            pagesFetched,
            issues: parsed.error.issues.map((issue) => ({
              field: issue.path.join(".") || "response",
              message: issue.message,
            })),
          },
        },
      };
    }

    const envelope = parsed.data;
    if (
      envelope.error !== undefined ||
      (envelope.status !== undefined && envelope.status.toLowerCase() !== "ok")
    ) {
      return {
        ok: false,
        error: {
          code: "API_ERROR",
          userMessage: "Mandi price service reported an API error.",
          diagnostics: {
            httpStatus: response.status,
            resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
            pagesFetched,
          },
        },
      };
    }

    if (!Array.isArray(envelope.records) || envelope.total === undefined) {
      return {
        ok: false,
        error: {
          code: "INVALID_RESPONSE",
          userMessage:
            "Mandi price response is missing required records or total metadata.",
          diagnostics: {
            httpStatus: response.status,
            resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
            pagesFetched,
          },
        },
      };
    }

    const pageUpdatedDate = envelope.updated_date ?? null;
    if (envelope.offset !== undefined) {
      const returnedOffset = Number(envelope.offset);
      if (!Number.isInteger(returnedOffset) || returnedOffset !== offset) {
        return {
          ok: false,
          error: {
            code: "INCONSISTENT_PAGINATION",
            userMessage:
              "Mandi price service returned an unexpected pagination offset.",
            diagnostics: {
              httpStatus: response.status,
              resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
              pagesFetched,
            },
          },
        };
      }
    }

    if (pagesFetched === 0) {
      expectedTotal = envelope.total;
      expectedUpdatedDate = pageUpdatedDate;
    } else if (
      envelope.total !== expectedTotal ||
      pageUpdatedDate !== expectedUpdatedDate
    ) {
      return {
        ok: false,
        error: {
          code: "INCONSISTENT_PAGINATION",
          userMessage:
            "Mandi dataset changed mid-pagination; snapshot cannot be safely combined.",
          diagnostics: {
            httpStatus: response.status,
            resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
            pagesFetched,
          },
        },
      };
    }

    pagesFetched++;
    rawRecords.push(...envelope.records);
    offset += envelope.records.length;

    const totalAvailable = expectedTotal ?? 0;
    const reachedEnd =
      envelope.records.length === 0 || offset >= totalAvailable;

    if (reachedEnd) {
      isPartial = false;
      partialReason = null;
      break;
    }

    if (rawRecords.length >= maxRecords) {
      isPartial = true;
      partialReason = "RECORD_LIMIT_REACHED";
      break;
    }

    if (pagesFetched >= maxPages) {
      isPartial = true;
      partialReason = "PAGE_LIMIT_REACHED";
      break;
    }
  }

  const validRecords: MandiPriceRecord[] = [];
  const rejectedReasons: RejectedMandiRecord[] = [];

  rawRecords.forEach((raw, index) => {
    const mapped: RawDataGovMandiRecord = {
      state: raw.State,
      district: raw.District,
      market: raw.Market,
      commodity: raw.Commodity,
      variety: raw.Variety,
      grade: raw.Grade,
      arrival_date: raw.Arrival_Date,
      min_price: raw.Min_Price,
      max_price: raw.Max_Price,
      modal_price: raw.Modal_Price,
    };

    const res = normalizeAndValidateMandiRecord(mapped, {
      retrievedAt,
      providerUpdatedAt: expectedUpdatedDate,
      source: {
        provider: "data.gov.in",
        resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
        attribution: DATA_GOV_IN_MANDI_ATTRIBUTION,
      },
    });
    if (res.ok) {
      validRecords.push(res.value);
    } else {
      rejectedReasons.push({ index, issues: res.errors });
    }
  });

  const deduplication = deduplicateAndDetectConflicts(validRecords);

  return {
    ok: true,
    records: deduplication.uniqueRecords,
    deduplication,
    metadata: {
      resourceId: DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
      retrievedAt,
      providerUpdatedAt: expectedUpdatedDate,
      totalAvailable: expectedTotal ?? 0,
      fetchedRawCount: rawRecords.length,
      rejectedRecordCount: rejectedReasons.length,
      rejectedReasons,
      pagesFetched,
      isPartial,
      partialReason,
    },
  };
}
