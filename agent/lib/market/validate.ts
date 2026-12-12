/**
 * Deterministic validation, normalization pipeline, and duplicate/conflict detection
 * for mandi price records (Phase M1.1).
 */

import { parseTimestampMs, type ValidationIssue, type ValidationResult } from "../weather/validate.ts";
import {
  convertPriceToInrPerKg,
  normalizeCommodityName,
  normalizeOptionalText,
  parseRawPrice,
  parseStrictDdmmyyyyToIsoDate,
} from "./normalize.ts";
import {
  DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
  DATA_GOV_IN_MANDI_ATTRIBUTION,
  type MandiDeduplicationResult,
  type MandiPriceRecord,
  type MandiRecordConflict,
  type MandiSourceMetadata,
  type RawDataGovMandiRecord,
} from "./types.ts";

export interface NormalizeRecordMetadata {
  retrievedAt: string;
  providerUpdatedAt?: string | null;
  source?: MandiSourceMetadata;
}

function pushError(
  errors: ValidationIssue[],
  field: string,
  message: string,
): void {
  errors.push({ field, message });
}

export function normalizeAndValidateMandiRecord(
  raw: RawDataGovMandiRecord,
  metadata: NormalizeRecordMetadata,
): ValidationResult<MandiPriceRecord> {
  const errors: ValidationIssue[] = [];

  const state = normalizeOptionalText(raw.state);
  const district = normalizeOptionalText(raw.district);
  const market = normalizeOptionalText(raw.market);
  const commodity = normalizeCommodityName(raw.commodity);
  const variety = normalizeOptionalText(raw.variety);
  const grade = normalizeOptionalText(raw.grade);

  if (!state) pushError(errors, "record.state", "State is required.");
  if (!district) pushError(errors, "record.district", "District is required.");
  if (!market) pushError(errors, "record.market", "Market/APMC name is required.");
  if (!commodity) pushError(errors, "record.commodity", "Commodity is required.");

  const arrivalDate = parseStrictDdmmyyyyToIsoDate(raw.arrival_date);
  if (!arrivalDate) {
    pushError(
      errors,
      "record.arrival_date",
      `arrival_date "${String(raw.arrival_date)}" must be a valid DD/MM/YYYY calendar date.`,
    );
  }

  parseTimestampMs(metadata.retrievedAt, "metadata.retrievedAt", errors);
  const providerUpdatedAt = metadata.providerUpdatedAt ?? null;
  if (providerUpdatedAt !== null) {
    parseTimestampMs(providerUpdatedAt, "metadata.providerUpdatedAt", errors);
  }

  const minParsed = parseRawPrice(raw.min_price);
  if (!minParsed.ok) pushError(errors, "record.min_price", minParsed.reason);

  const maxParsed = parseRawPrice(raw.max_price);
  if (!maxParsed.ok) pushError(errors, "record.max_price", maxParsed.reason);

  const modalParsed = parseRawPrice(raw.modal_price);
  if (!modalParsed.ok) pushError(errors, "record.modal_price", modalParsed.reason);

  const rawMinPrice = minParsed.ok ? minParsed.value : null;
  const rawMaxPrice = maxParsed.ok ? maxParsed.value : null;
  const rawModalPrice = modalParsed.ok ? modalParsed.value : null;

  if (
    minParsed.ok &&
    maxParsed.ok &&
    modalParsed.ok &&
    rawMinPrice === null &&
    rawMaxPrice === null &&
    rawModalPrice === null
  ) {
    pushError(
      errors,
      "record.prices",
      "At least one of min_price, max_price, or modal_price must be present.",
    );
  }

  if (rawMinPrice !== null && rawMaxPrice !== null && rawMinPrice > rawMaxPrice) {
    pushError(
      errors,
      "record.min_price",
      `min_price (${rawMinPrice}) cannot exceed max_price (${rawMaxPrice}).`,
    );
  }
  if (rawMinPrice !== null && rawModalPrice !== null && rawMinPrice > rawModalPrice) {
    pushError(
      errors,
      "record.modal_price",
      `modal_price (${rawModalPrice}) cannot be less than min_price (${rawMinPrice}).`,
    );
  }
  if (rawModalPrice !== null && rawMaxPrice !== null && rawModalPrice > rawMaxPrice) {
    pushError(
      errors,
      "record.modal_price",
      `modal_price (${rawModalPrice}) cannot exceed max_price (${rawMaxPrice}).`,
    );
  }

  if (errors.length > 0 || !state || !district || !market || !commodity || !arrivalDate) {
    return { ok: false, errors };
  }

  const source: MandiSourceMetadata = metadata.source ?? {
    provider: "data.gov.in",
    resourceId: DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
    attribution: DATA_GOV_IN_MANDI_ATTRIBUTION,
  };

  return {
    ok: true,
    value: {
      state,
      district,
      market,
      commodity,
      variety,
      grade,
      minPriceInrPerKg: convertPriceToInrPerKg(rawMinPrice, "INR/quintal"),
      maxPriceInrPerKg: convertPriceToInrPerKg(rawMaxPrice, "INR/quintal"),
      modalPriceInrPerKg: convertPriceToInrPerKg(rawModalPrice, "INR/quintal"),
      rawUnit: "INR/quintal",
      rawMinPrice,
      rawMaxPrice,
      rawModalPrice,
      arrivalDate,
      retrievedAt: metadata.retrievedAt,
      providerUpdatedAt,
      source,
    },
  };
}

function buildRecordIdentityKey(record: MandiPriceRecord): string {
  return [
    record.state.toLowerCase(),
    record.district.toLowerCase(),
    record.market.toLowerCase(),
    record.commodity.toLowerCase(),
    (record.variety ?? "").toLowerCase(),
    (record.grade ?? "").toLowerCase(),
    record.arrivalDate,
  ].join("|");
}

function hasIdenticalPrices(a: MandiPriceRecord, b: MandiPriceRecord): boolean {
  return (
    a.rawMinPrice === b.rawMinPrice &&
    a.rawMaxPrice === b.rawMaxPrice &&
    a.rawModalPrice === b.rawModalPrice
  );
}

/**
 * Deduplicates exact duplicate records while preserving conflicting records
 * (same market/commodity/variety/grade/date with differing prices) without silently merging.
 */
export function deduplicateAndDetectConflicts(
  records: MandiPriceRecord[],
): MandiDeduplicationResult {
  const grouped = new Map<string, MandiPriceRecord[]>();

  for (const rec of records) {
    const key = buildRecordIdentityKey(rec);
    const list = grouped.get(key);
    if (list) {
      list.push(rec);
    } else {
      grouped.set(key, [rec]);
    }
  }

  const uniqueRecords: MandiPriceRecord[] = [];
  const conflicts: MandiRecordConflict[] = [];
  let exactDuplicateCount = 0;

  for (const [key, group] of grouped.entries()) {
    const first = group[0];
    let hasConflict = false;
    const distinctPriceRecords: MandiPriceRecord[] = [first];

    for (let i = 1; i < group.length; i++) {
      const candidate = group[i];
      const matchesExisting = distinctPriceRecords.some((existing) =>
        hasIdenticalPrices(existing, candidate),
      );
      if (matchesExisting) {
        exactDuplicateCount++;
      } else {
        hasConflict = true;
        distinctPriceRecords.push(candidate);
      }
    }

    if (hasConflict) {
      conflicts.push({
        key,
        arrivalDate: first.arrivalDate,
        market: first.market,
        commodity: first.commodity,
        variety: first.variety,
        grade: first.grade,
        records: distinctPriceRecords,
      });
    } else {
      uniqueRecords.push(first);
    }
  }

  return {
    uniqueRecords,
    exactDuplicateCount,
    conflicts,
  };
}
