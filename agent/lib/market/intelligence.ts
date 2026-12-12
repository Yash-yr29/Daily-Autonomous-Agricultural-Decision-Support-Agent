/**
 * Deterministic Mandi Price Intelligence Engine (Phase M1.3).
 *
 * - Evaluates freshness in IST (`Asia/Kolkata`) calendar days from `arrivalDate`.
 * - Enforces strict comparability: identical `commodity`, `arrivalDate`, non-null `variety`,
 *   non-null `grade`, and non-null `modalPriceInrPerKg`.
 * - Never averages or ranks across multiple incomparable groups.
 * - Preserves distinct provenance counts (`totalAvailable`, `totalRecordsReceived`,
 *   `validRecordsCount`, `rejectedRecordCount`, `exactDuplicateCount`, `conflicts`).
 * - Factual insights only: no selling recommendations, predictions, or invented costs.
 */

import type { ValidationIssue } from "../weather/validate.ts";
import type { RejectedMandiRecord } from "./providers/data-gov-in.ts";
import {
  DATA_GOV_IN_MANDI_ATTRIBUTION,
  type MandiDataQuality,
  type MandiPriceFreshness,
  type MandiPriceRecord,
  type MandiQualityStatus,
  type MandiRecordConflict,
} from "./types.ts";

export interface MandiIntelligenceQuery {
  commodity?: string;
  state?: string;
  district?: string;
  market?: string;
  variety?: string;
  grade?: string;
  arrivalDate?: string;
  sortOrder?: "desc" | "asc";
}

export interface MandiIntelligenceOptions {
  now?: Date;
  totalAvailable?: number;
  fetchedRawCount?: number;
  exactDuplicateCount?: number;
  conflicts?: MandiRecordConflict[];
  rejectedRecordCount?: number;
  rejectedReasons?: RejectedMandiRecord[];
  isPartial?: boolean;
  partialReason?: string | null;
  highSpreadThresholdInrPerKg?: number;
}

export type MandiSignalId =
  | "NO_MATCHING_RECORDS"
  | "NO_COMPARABLE_RECORDS"
  | "MULTIPLE_COMPARISON_GROUPS"
  | "STALE_MARKET_DATA"
  | "ANOMALOUS_FUTURE_DATE"
  | "PARTIAL_PROVIDER_FETCH"
  | "CONFLICTING_MARKET_RECORDS"
  | "MIXED_REPORTING_DATES"
  | "HIGH_PRICE_SPREAD";

export interface MandiPriceSignal {
  id: MandiSignalId;
  severity: "info" | "advisory" | "warning";
  explanation: string;
}

export interface MandiMarketPoint {
  rank: number;
  market: string;
  district: string;
  state: string;
  commodity: string;
  variety: string;
  grade: string;
  modalPriceInrPerKg: number;
  minPriceInrPerKg: number | null;
  maxPriceInrPerKg: number | null;
  arrivalDate: string;
}

export interface ComparableMandiGroup {
  groupKey: string;
  commodity: string;
  arrivalDate: string;
  variety: string;
  grade: string;
  marketCount: number;
  recordCount: number;
  averageModalInrPerKg: number;
  medianModalInrPerKg: number;
  lowestModalMarket: MandiMarketPoint;
  highestModalMarket: MandiMarketPoint;
  modalSpreadInrPerKg: number;
  ranking: MandiMarketPoint[];
}

export interface MandiDataQualityExtended extends MandiDataQuality {
  totalAvailable: number | null;
  totalRecordsReceived: number;
  validRecordsCount: number;
  rejectedRecordCount: number;
  rejectedReasons: Array<{ index: number; issues: ValidationIssue[] }>;
  missingVarietyOrGradeCount: number;
  reportingDateCoverage: string[];
  isPartial: boolean;
  partialReason: string | null;
}

export interface MandiPriceIntelligence {
  generatedAt: string;
  query: MandiIntelligenceQuery;
  latestReportingDate: string | null;
  distinctReportingDates: string[];
  latestDateAgeDays: number | null;
  marketCount: number;
  validRecordsCount: number;
  records: MandiPriceRecord[];
  isDirectlyComparable: boolean;
  limitations: string[];
  comparableGroups: ComparableMandiGroup[];
  ranking: MandiMarketPoint[];
  summary: {
    minReportedPriceInrPerKg: number | null;
    maxReportedPriceInrPerKg: number | null;
    averageModalInrPerKg: number | null;
    medianModalInrPerKg: number | null;
    lowestModalMarket: MandiMarketPoint | null;
    highestModalMarket: MandiMarketPoint | null;
    modalSpreadInrPerKg: number | null;
  };
  dataQuality: MandiDataQualityExtended;
  conflicts: MandiRecordConflict[];
  signals: MandiPriceSignal[];
  insights: string[];
  attribution: string;
  disclaimer: string;
}

const DEFAULT_HIGH_SPREAD_INR_PER_KG = 5;

function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function getIstDateString(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

function calendarDaysBetween(olderYmd: string, newerYmd: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(olderYmd) || !/^\d{4}-\d{2}-\d{2}$/.test(newerYmd)) {
    return null;
  }
  const olderMs = Date.parse(`${olderYmd}T00:00:00Z`);
  const newerMs = Date.parse(`${newerYmd}T00:00:00Z`);
  if (!Number.isFinite(olderMs) || !Number.isFinite(newerMs)) return null;
  return Math.round((newerMs - olderMs) / 86_400_000);
}

export function evaluateMandiFreshness(
  arrivalDate: string | null,
  now: Date = new Date(),
): { freshness: MandiPriceFreshness; ageDays: number | null; isFuture: boolean } {
  if (!arrivalDate) {
    return { freshness: "unknown", ageDays: null, isFuture: false };
  }
  const istToday = getIstDateString(now);
  const ageDays = calendarDaysBetween(arrivalDate, istToday);
  if (ageDays === null) {
    return { freshness: "unknown", ageDays: null, isFuture: false };
  }
  if (ageDays < 0) {
    return { freshness: "unknown", ageDays, isFuture: true };
  }
  if (ageDays <= 1) return { freshness: "fresh", ageDays, isFuture: false };
  if (ageDays <= 3) return { freshness: "recent", ageDays, isFuture: false };
  return { freshness: "stale", ageDays, isFuture: false };
}

function matchesFilter(value: string | null, filter: string | undefined): boolean {
  if (!filter || filter.trim() === "") return true;
  if (!value) return false;
  const f = filter.trim().toLowerCase();
  const v = value.trim().toLowerCase();
  return v === f || v.includes(f);
}

function computeMedian(sortedAscValues: number[]): number | null {
  if (sortedAscValues.length === 0) return null;
  const mid = Math.floor(sortedAscValues.length / 2);
  if (sortedAscValues.length % 2 === 1) return sortedAscValues[mid];
  return roundTo((sortedAscValues[mid - 1] + sortedAscValues[mid]) / 2);
}

function comparePoints(
  a: MandiMarketPoint,
  b: MandiMarketPoint,
  sortOrder: "desc" | "asc",
): number {
  const diff =
    sortOrder === "asc"
      ? a.modalPriceInrPerKg - b.modalPriceInrPerKg
      : b.modalPriceInrPerKg - a.modalPriceInrPerKg;
  if (diff !== 0) return diff;
  const marketCmp = a.market.localeCompare(b.market);
  if (marketCmp !== 0) return marketCmp;
  return a.district.localeCompare(b.district);
}

export function buildMandiPriceIntelligence(
  records: MandiPriceRecord[],
  query: MandiIntelligenceQuery = {},
  options: MandiIntelligenceOptions = {},
): MandiPriceIntelligence {
  const now = options.now ?? new Date();
  const generatedAt = now.toISOString();
  const sortOrder = query.sortOrder ?? "desc";
  const highSpreadThreshold =
    options.highSpreadThresholdInrPerKg ?? DEFAULT_HIGH_SPREAD_INR_PER_KG;

  const filtered = records.filter(
    (r) =>
      matchesFilter(r.commodity, query.commodity) &&
      matchesFilter(r.state, query.state) &&
      matchesFilter(r.district, query.district) &&
      matchesFilter(r.market, query.market) &&
      matchesFilter(r.variety, query.variety) &&
      matchesFilter(r.grade, query.grade) &&
      (!query.arrivalDate || r.arrivalDate === query.arrivalDate),
  );

  const filteredConflicts = (options.conflicts ?? []).filter(
    (c) =>
      matchesFilter(c.commodity, query.commodity) &&
      matchesFilter(c.market, query.market) &&
      matchesFilter(c.variety, query.variety) &&
      matchesFilter(c.grade, query.grade) &&
      (!query.arrivalDate || c.arrivalDate === query.arrivalDate) &&
      c.records.some(
        (r) =>
          matchesFilter(r.state, query.state) &&
          matchesFilter(r.district, query.district),
      ),
  );

  const distinctReportingDates = Array.from(
    new Set(filtered.map((r) => r.arrivalDate)),
  ).sort((a, b) => b.localeCompare(a));

  const latestReportingDate = distinctReportingDates[0] ?? null;
  const mixedDatesDetected = distinctReportingDates.length > 1;
  const { freshness, ageDays, isFuture } = evaluateMandiFreshness(
    latestReportingDate,
    now,
  );
  const hasAnyFutureDate =
    isFuture ||
    filtered.some((r) => evaluateMandiFreshness(r.arrivalDate, now).isFuture);

  // Isolate strictly comparable records: non-null variety, grade, and modalPriceInrPerKg
  const groupMap = new Map<string, MandiPriceRecord[]>();
  let missingVarietyOrGradeCount = 0;
  let missingModalCount = 0;

  for (const rec of filtered) {
    if (!rec.variety || !rec.grade) {
      missingVarietyOrGradeCount++;
      continue;
    }
    if (rec.modalPriceInrPerKg === null) {
      missingModalCount++;
      continue;
    }
    const key = [
      rec.commodity.toLowerCase(),
      rec.arrivalDate,
      rec.variety.toLowerCase(),
      rec.grade.toLowerCase(),
    ].join("|");
    const list = groupMap.get(key);
    if (list) list.push(rec);
    else groupMap.set(key, [rec]);
  }

  const comparableGroups: ComparableMandiGroup[] = [];
  for (const [groupKey, groupRecords] of groupMap.entries()) {
    const first = groupRecords[0];
    const pointsAsc = groupRecords
      .map(
        (r): MandiMarketPoint => ({
          rank: 0,
          market: r.market,
          district: r.district,
          state: r.state,
          commodity: r.commodity,
          variety: r.variety!,
          grade: r.grade!,
          modalPriceInrPerKg: r.modalPriceInrPerKg!,
          minPriceInrPerKg: r.minPriceInrPerKg,
          maxPriceInrPerKg: r.maxPriceInrPerKg,
          arrivalDate: r.arrivalDate,
        }),
      )
      .sort((a, b) => comparePoints(a, b, "asc"));

    const lowestModalMarket = { ...pointsAsc[0], rank: 1 };
    const highestModalMarket = { ...pointsAsc[pointsAsc.length - 1], rank: 1 };
    const modalSpreadInrPerKg = roundTo(
      highestModalMarket.modalPriceInrPerKg - lowestModalMarket.modalPriceInrPerKg,
    );
    const sumModal = pointsAsc.reduce((acc, p) => acc + p.modalPriceInrPerKg, 0);
    const averageModalInrPerKg = roundTo(sumModal / pointsAsc.length);
    const medianModalInrPerKg =
      computeMedian(pointsAsc.map((p) => p.modalPriceInrPerKg)) ??
      averageModalInrPerKg;

    const sortedRanking = [...pointsAsc]
      .sort((a, b) => comparePoints(a, b, sortOrder))
      .map((p, idx) => ({ ...p, rank: idx + 1 }));

    const marketCount = new Set(groupRecords.map((r) => r.market.toLowerCase())).size;

    comparableGroups.push({
      groupKey,
      commodity: first.commodity,
      arrivalDate: first.arrivalDate,
      variety: first.variety!,
      grade: first.grade!,
      marketCount,
      recordCount: groupRecords.length,
      averageModalInrPerKg,
      medianModalInrPerKg,
      lowestModalMarket,
      highestModalMarket,
      modalSpreadInrPerKg,
      ranking: sortedRanking,
    });
  }

  // Sort groups newest date first, then largest recordCount
  comparableGroups.sort((a, b) => {
    const dateCmp = b.arrivalDate.localeCompare(a.arrivalDate);
    if (dateCmp !== 0) return dateCmp;
    return b.recordCount - a.recordCount;
  });

  const limitations: string[] = [];
  const signals: MandiPriceSignal[] = [];
  const reasons: string[] = [];
  const insights: string[] = [];

  if (filtered.length === 0) {
    signals.push({
      id: "NO_MATCHING_RECORDS",
      severity: "warning",
      explanation: "No matching mandi price records were found for the requested filters.",
    });
    reasons.push("No matching mandi price records available.");
    limitations.push("No matching mandi records exist for the selected filters.");
  }

  if (hasAnyFutureDate) {
    signals.push({
      id: "ANOMALOUS_FUTURE_DATE",
      severity: "warning",
      explanation: "One or more records carry a future arrivalDate relative to Asia/Kolkata today.",
    });
    reasons.push("Anomalous future arrivalDate detected; freshness classified as unknown.");
    limitations.push("Future arrival dates are anomalous and cannot be treated as reliable current prices.");
  }

  if (freshness === "stale") {
    signals.push({
      id: "STALE_MARKET_DATA",
      severity: "warning",
      explanation: `Latest reporting date (${latestReportingDate}) is ${String(ageDays)} days old; do not treat as today's price.`,
    });
    reasons.push(`Latest mandi report (${latestReportingDate}) is stale (${String(ageDays)} days old).`);
    limitations.push(`Data is stale (${String(ageDays)} calendar days old).`);
  } else if (freshness === "recent") {
    reasons.push(`Latest mandi report (${latestReportingDate}) is ${String(ageDays)} days old.`);
  } else if (freshness === "fresh" && latestReportingDate) {
    reasons.push(`Latest mandi report (${latestReportingDate}) is current.`);
  }

  if (mixedDatesDetected) {
    signals.push({
      id: "MIXED_REPORTING_DATES",
      severity: "info",
      explanation: `Multiple reporting dates (${distinctReportingDates.join(", ")}) were present and are kept in separate comparison groups.`,
    });
    reasons.push("Multiple reporting dates detected; never combined into a single average.");
  }

  if (missingVarietyOrGradeCount > 0) {
    limitations.push(
      `${missingVarietyOrGradeCount} record(s) lack variety or grade metadata and were excluded from strict comparison.`,
    );
  }
  if (missingModalCount > 0) {
    limitations.push(
      `${missingModalCount} record(s) lack modal_price and were excluded from modal-price ranking.`,
    );
  }

  if (options.isPartial) {
    signals.push({
      id: "PARTIAL_PROVIDER_FETCH",
      severity: "advisory",
      explanation: `Provider fetch stopped early (${options.partialReason ?? "limit_reached"}); some markets may be omitted.`,
    });
    reasons.push(`Provider fetch is partial (${options.partialReason ?? "limit_reached"}).`);
    limitations.push(`Provider result is partial (${options.partialReason ?? "limit_reached"}).`);
  }

  if (filteredConflicts.length > 0) {
    signals.push({
      id: "CONFLICTING_MARKET_RECORDS",
      severity: "warning",
      explanation: `${filteredConflicts.length} market/commodity group(s) had conflicting price entries on the same date and were excluded from ranking.`,
    });
    reasons.push(`${filteredConflicts.length} conflicting record group(s) detected.`);
    limitations.push(`${filteredConflicts.length} conflicting price group(s) excluded from ranking.`);
  }

  const singleGroup = comparableGroups.length === 1 ? comparableGroups[0] : null;
  const isDirectlyComparable = singleGroup !== null;

  if (filtered.length > 0 && comparableGroups.length === 0) {
    signals.push({
      id: "NO_COMPARABLE_RECORDS",
      severity: "warning",
      explanation:
        "No records are eligible for strict comparison (missing variety, grade, or modal price).",
    });
    limitations.push("No records met strict comparability requirements.");
  } else if (comparableGroups.length > 1) {
    signals.push({
      id: "MULTIPLE_COMPARISON_GROUPS",
      severity: "info",
      explanation: `${comparableGroups.length} distinct (date, variety, grade) groups exist; a single combined ranking or average is not valid.`,
    });
    limitations.push(
      "Multiple (date, variety, grade) groups exist; combined average and combined ranking are withheld.",
    );
  }

  if (singleGroup && singleGroup.modalSpreadInrPerKg >= highSpreadThreshold) {
    signals.push({
      id: "HIGH_PRICE_SPREAD",
      severity: "info",
      explanation: `Modal price spread across comparable markets on ${singleGroup.arrivalDate} is ₹${singleGroup.modalSpreadInrPerKg}/kg.`,
    });
  }

  // Min/max reported across filtered records (only when single reporting date, else null to avoid mixing dates)
  const sameDateMinPrices =
    !mixedDatesDetected
      ? filtered
          .map((r) => r.minPriceInrPerKg)
          .filter((v): v is number => v !== null)
      : [];
  const sameDateMaxPrices =
    !mixedDatesDetected
      ? filtered
          .map((r) => r.maxPriceInrPerKg)
          .filter((v): v is number => v !== null)
      : [];

  const minReportedPriceInrPerKg =
    sameDateMinPrices.length > 0 ? Math.min(...sameDateMinPrices) : null;
  const maxReportedPriceInrPerKg =
    sameDateMaxPrices.length > 0 ? Math.max(...sameDateMaxPrices) : null;

  // Factual insights (strictly no recommendations, predictions, or profit/cost claims)
  if (singleGroup) {
    if (singleGroup.marketCount >= 2) {
      insights.push(
        `Among ${singleGroup.marketCount} comparable markets for ${singleGroup.commodity} (${singleGroup.variety}, ${singleGroup.grade}) on ${singleGroup.arrivalDate}, highest reported modal price is ₹${singleGroup.highestModalMarket.modalPriceInrPerKg}/kg at ${singleGroup.highestModalMarket.market} (${singleGroup.highestModalMarket.district}) and lowest is ₹${singleGroup.lowestModalMarket.modalPriceInrPerKg}/kg at ${singleGroup.lowestModalMarket.market} (${singleGroup.lowestModalMarket.district}), a difference of ₹${singleGroup.modalSpreadInrPerKg}/kg.`,
      );
    } else {
      insights.push(
        `Single comparable market reported for ${singleGroup.commodity} (${singleGroup.variety}, ${singleGroup.grade}) on ${singleGroup.arrivalDate}: ${singleGroup.highestModalMarket.market} at ₹${singleGroup.highestModalMarket.modalPriceInrPerKg}/kg modal.`,
      );
    }
  } else if (comparableGroups.length > 1) {
    insights.push(
      `${comparableGroups.length} separate (date, variety, grade) groups were found; select a specific variety, grade, and date to compare markets directly.`,
    );
  }
  if (freshness === "stale" && latestReportingDate) {
    insights.push(
      `Latest reporting date (${latestReportingDate}) is stale (${String(ageDays)} days old) and should not be treated as today's price.`,
    );
  }

  const missingFieldsSet = new Set<string>();
  for (const r of filtered) {
    if (r.minPriceInrPerKg === null) missingFieldsSet.add("min_price");
    if (r.maxPriceInrPerKg === null) missingFieldsSet.add("max_price");
    if (r.modalPriceInrPerKg === null) missingFieldsSet.add("modal_price");
    if (r.variety === null) missingFieldsSet.add("variety");
    if (r.grade === null) missingFieldsSet.add("grade");
  }

  const rejectedCount = options.rejectedRecordCount ?? 0;
  let status: MandiQualityStatus = "high";
  if (filtered.length === 0) {
    status = "insufficient";
  } else if (freshness === "stale" || freshness === "unknown" || hasAnyFutureDate) {
    status = "low";
  } else if (
    freshness === "recent" ||
    options.isPartial ||
    filteredConflicts.length > 0 ||
    rejectedCount > 0 ||
    missingVarietyOrGradeCount > 0 ||
    missingModalCount > 0
  ) {
    status = "moderate";
  }

  const marketCount = new Set(filtered.map((r) => r.market.toLowerCase())).size;

  return {
    generatedAt,
    query,
    latestReportingDate,
    distinctReportingDates,
    latestDateAgeDays: ageDays,
    marketCount,
    validRecordsCount: filtered.length,
    records: filtered,
    isDirectlyComparable,
    limitations,
    comparableGroups,
    ranking: singleGroup ? singleGroup.ranking : [],
    summary: {
      minReportedPriceInrPerKg,
      maxReportedPriceInrPerKg,
      averageModalInrPerKg: singleGroup ? singleGroup.averageModalInrPerKg : null,
      medianModalInrPerKg: singleGroup ? singleGroup.medianModalInrPerKg : null,
      lowestModalMarket: singleGroup ? singleGroup.lowestModalMarket : null,
      highestModalMarket: singleGroup ? singleGroup.highestModalMarket : null,
      modalSpreadInrPerKg: singleGroup ? singleGroup.modalSpreadInrPerKg : null,
    },
    dataQuality: {
      status,
      freshness,
      reasons,
      missingFields: Array.from(missingFieldsSet),
      exactDuplicateCount: options.exactDuplicateCount ?? 0,
      conflictCount: filteredConflicts.length,
      mixedDatesDetected,
      totalAvailable: options.totalAvailable ?? null,
      totalRecordsReceived: options.fetchedRawCount ?? records.length,
      validRecordsCount: filtered.length,
      rejectedRecordCount: rejectedCount,
      rejectedReasons: options.rejectedReasons ?? [],
      missingVarietyOrGradeCount,
      reportingDateCoverage: distinctReportingDates,
      isPartial: options.isPartial ?? false,
      partialReason: options.partialReason ?? null,
    },
    conflicts: filteredConflicts,
    signals,
    insights,
    attribution: DATA_GOV_IN_MANDI_ATTRIBUTION,
    disclaimer:
      "Modal prices reflect typical reported auction rates in INR/kg (converted from INR/quintal), not a guaranteed selling price. Transportation, loading/unloading, and quality grading affect actual net realization.",
  };
}
