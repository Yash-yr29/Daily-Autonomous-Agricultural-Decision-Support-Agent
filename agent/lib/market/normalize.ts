/**
 * Pure normalization utilities for mandi market data (Phase M1.1).
 *
 * - Trims and collapses whitespace (e.g., trailing spaces on APMC market names).
 * - Converts INR/quintal to INR/kg by dividing by 100.
 * - Strictly parses DD/MM/YYYY calendar dates without JS Date rollover.
 * - Never coerces missing, empty, or malformed prices into 0.
 */

import type { MandiPriceUnit, SupportedCommodity } from "./types.ts";

const DDMMYYYY_REGEX = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const NUMERIC_STRING_REGEX = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

export type ParsedPriceResult =
  | { ok: true; value: number | null }
  | { ok: false; reason: string };

export function normalizeOptionalText(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  const collapsed = value.trim().replace(/\s+/g, " ");
  return collapsed.length > 0 ? collapsed : null;
}

export function normalizeCommodityName(
  value: string | null | undefined,
): SupportedCommodity | null {
  const cleaned = normalizeOptionalText(value);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === "tomato" || lower === "tomatoes") return "tomato";
  if (lower === "onion" || lower === "onions") return "onion";
  return lower;
}

/**
 * Strictly parses `DD/MM/YYYY` into `YYYY-MM-DD`, rejecting impossible calendar dates
 * (e.g. `29/02/2025`, `31/04/2026`, `32/12/2026`).
 */
export function parseStrictDdmmyyyyToIsoDate(
  raw: string | null | undefined,
): string | null {
  const cleaned = normalizeOptionalText(raw);
  if (!cleaned) return null;

  const match = DDMMYYYY_REGEX.exec(cleaned);
  if (!match) return null;

  const day = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const year = Number.parseInt(match[3], 10);

  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1900) {
    return null;
  }

  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Parses a raw provider price value (`number`, numeric `string`, or missing marker).
 * Missing markers (`null`, `undefined`, `""`, `"NA"`, `"NR"`, `"-"`) return `null`.
 * Malformed, non-finite, or negative values return `{ ok: false, reason }`.
 */
export function parseRawPrice(
  raw: number | string | null | undefined,
): ParsedPriceResult {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }

  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return { ok: false, reason: `Price must be finite (received ${String(raw)}).` };
    }
    if (raw < 0) {
      return { ok: false, reason: `Price cannot be negative (received ${raw}).` };
    }
    return { ok: true, value: raw };
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (
      trimmed === "" ||
      trimmed.toUpperCase() === "NA" ||
      trimmed.toUpperCase() === "NR" ||
      trimmed === "-"
    ) {
      return { ok: true, value: null };
    }
    if (!NUMERIC_STRING_REGEX.test(trimmed)) {
      return { ok: false, reason: `Malformed price string "${raw}".` };
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return { ok: false, reason: `Non-finite price string "${raw}".` };
    }
    if (parsed < 0) {
      return { ok: false, reason: `Price cannot be negative (received ${parsed}).` };
    }
    return { ok: true, value: parsed };
  }

  return { ok: false, reason: "Unsupported price value type." };
}

function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Converts a validated non-negative price into INR/kg while preserving `null`.
 */
export function convertPriceToInrPerKg(
  value: number | null | undefined,
  unit: MandiPriceUnit = "INR/quintal",
): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid non-negative price for conversion: ${String(value)}`);
  }
  switch (unit) {
    case "INR/quintal":
      return roundTo(value / 100, 2);
    case "INR/kg":
      return roundTo(value, 2);
  }
}
