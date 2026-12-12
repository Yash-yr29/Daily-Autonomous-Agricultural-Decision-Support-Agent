/**
 * data.gov.in Mandi Price Provider Adapter (Phase M1.2).
 *
 * Resource ID: `9ef84268-d588-465a-a308-a864a43d0070`
 * ("Current Daily Price of Various Commodities from Various Markets (Mandi)")
 *
 * Security & Reliability:
 * - Reads `DATA_GOV_IN_API_KEY` from env/options; never logs or exposes key or full URL.
 * - Verifies `total`, `updated_date`, and `offset` consistency across paginated pages.
 * - Distinguishes partial fetches (`PAGE_LIMIT_REACHED` / `RECORD_LIMIT_REACHED`) from complete ones.
 * - Preserves `rejectedRecordCount` + `rejectedReasons` without failing the whole response.
 * - Preserves conflicting price records in `deduplication.conflicts`.
 */

import { z } from "zod";
import type { ValidationIssue } from "../../weather/validate.ts";
import {
  DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
  DATA_GOV_IN_MANDI_ATTRIBUTION,
  type MandiDeduplicationResult,
  type MandiPriceRecord,
  type RawDataGovMandiRecord,
} from "../types.ts";
import {
  deduplicateAndDetectConflicts,
  normalizeAndValidateMandiRecord,
} from "../validate.ts";

const DATA_GOV_IN_BASE_URL = "https://api.data.gov.in/resource";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_MAX_RECORDS = 1_000;

export interface DataGovMandiQuery {
  state?: string;
  commodity?: string;
  district?: string;
  market?: string;
}

export interface DataGovMandiClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  pageSize?: number;
  maxPages?: number;
  maxRecords?: number;
  now?: Date;
  apiKey?: string;
  env?: Record<string, string | undefined>;
}

export type DataGovMandiErrorCode =
  | "MISSING_API_KEY"
  | "INVALID_INPUT"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "AUTH_ERROR"
  | "RATE_LIMITED"
  | "HTTP_ERROR"
  | "INVALID_JSON"
  | "API_ERROR"
  | "INVALID_RESPONSE"
  | "INCONSISTENT_PAGINATION";

export interface DataGovMandiError {
  code: DataGovMandiErrorCode;
  userMessage: string;
  diagnostics?: {
    httpStatus?: number;
    resourceId: string;
    pagesFetched?: number;
    issues?: ValidationIssue[];
  };
}

export interface RejectedMandiRecord {
  index: number;
  issues: ValidationIssue[];
}

export type DataGovMandiFetchResult =
  | {
      ok: true;
      records: MandiPriceRecord[];
      deduplication: MandiDeduplicationResult;
      metadata: {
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
      };
    }
  | {
      ok: false;
      error: DataGovMandiError;
    };

const RawRecordSchema: z.ZodType<RawDataGovMandiRecord> = z.object({
  state: z.string().nullable().optional(),
  district: z.string().nullable().optional(),
  market: z.string().nullable().optional(),
  commodity: z.string().nullable().optional(),
  variety: z.string().nullable().optional(),
  grade: z.string().nullable().optional(),
  arrival_date: z.string().nullable().optional(),
  min_price: z.union([z.number(), z.string()]).nullable().optional(),
  max_price: z.union([z.number(), z.string()]).nullable().optional(),
  modal_price: z.union([z.number(), z.string()]).nullable().optional(),
});

const DataGovEnvelopeSchema = z.object({
  status: z.string().optional(),
  message: z.string().optional(),
  error: z.unknown().optional(),
  total: z.coerce.number().int().nonnegative().optional(),
  count: z.coerce.number().int().nonnegative().optional(),
  limit: z.union([z.string(), z.number()]).optional(),
  offset: z.union([z.string(), z.number()]).optional(),
  updated_date: z.string().nullable().optional(),
  records: z.array(RawRecordSchema).optional(),
});

function formatCommodityFilter(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "tomato" || lower === "tomatoes") return "Tomato";
  if (lower === "onion" || lower === "onions") return "Onion";
  return trimmed;
}

function buildRequestUrl(
  query: DataGovMandiQuery,
  apiKey: string,
  offset: number,
  limit: number,
): string {
  const params = new URLSearchParams({
    "api-key": apiKey,
    format: "json",
    offset: String(offset),
    limit: String(limit),
  });
  if (query.state?.trim()) {
    params.set("filters[state]", query.state.trim());
  }
  if (query.commodity?.trim()) {
    params.set("filters[commodity]", formatCommodityFilter(query.commodity));
  }
  if (query.district?.trim()) {
    params.set("filters[district]", query.district.trim());
  }
  if (query.market?.trim()) {
    params.set("filters[market]", query.market.trim());
  }
  return `${DATA_GOV_IN_BASE_URL}/${DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID}?${params.toString()}`;
}

export async function fetchDataGovMandiPrices(
  query: DataGovMandiQuery = {},
  options: DataGovMandiClientOptions = {},
): Promise<DataGovMandiFetchResult> {
  const env = options.env ?? process.env;
  const apiKey = (options.apiKey ?? env.DATA_GOV_IN_API_KEY ?? "").trim();

  if (!apiKey) {
    return {
      ok: false,
      error: {
        code: "MISSING_API_KEY",
        userMessage:
          "Mandi price service is not configured (missing DATA_GOV_IN_API_KEY).",
        diagnostics: { resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID },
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
        diagnostics: { resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID },
      },
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const retrievedAt = (options.now ?? new Date()).toISOString();

  const rawRecords: RawDataGovMandiRecord[] = [];
  let pagesFetched = 0;
  let offset = 0;
  let expectedTotal: number | null = null;
  let expectedUpdatedDate: string | null = null;
  let isPartial = false;
  let partialReason: "PAGE_LIMIT_REACHED" | "RECORD_LIMIT_REACHED" | null = null;

  while (true) {
    const remainingCapacity = maxRecords - rawRecords.length;
    const limit = Math.min(pageSize, remainingCapacity);
    const requestUrl = buildRequestUrl(query, apiKey, offset, limit);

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
            resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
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
            resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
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
            resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
            pagesFetched,
          },
        },
      };
    }

    const parsed = DataGovEnvelopeSchema.safeParse(rawJson);
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: "INVALID_RESPONSE",
          userMessage: "Mandi price service returned an unexpected response structure.",
          diagnostics: {
            httpStatus: response.status,
            resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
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
            resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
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
            resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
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
              resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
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
            resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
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
    const res = normalizeAndValidateMandiRecord(raw, {
      retrievedAt,
      providerUpdatedAt: expectedUpdatedDate,
      source: {
        provider: "data.gov.in",
        resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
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
      resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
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
