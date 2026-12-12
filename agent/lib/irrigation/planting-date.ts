import type { ParsedPlantingDateResult } from "./types.ts";

const YMD_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface ParsedYmdDate {
  year: number;
  month: number;
  day: number;
  utcMs: number;
}

/**
 * Strictly parse YYYY-MM-DD calendar dates and reject impossible dates (e.g. Feb 30).
 */
export function parseStrictYmdDate(value: string): ParsedYmdDate | null {
  const trimmed = value.trim();
  const match = YMD_PATTERN.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day, utcMs };
}

export function formatUtcMsToYmd(utcMs: number): string {
  const dt = new Date(utcMs);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDaysToYmd(ymd: string, deltaDays: number): string | null {
  const parsed = parseStrictYmdDate(ymd);
  if (!parsed) return null;
  return formatUtcMsToYmd(parsed.utcMs + deltaDays * 86_400_000);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatYmdParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function inferMostRecentYearForMonth(
  month: number,
  asOf: ParsedYmdDate,
): { year: number; ambiguous: boolean } {
  if (month < asOf.month) {
    return { year: asOf.year, ambiguous: false };
  }
  if (month > asOf.month) {
    return { year: asOf.year - 1, ambiguous: false };
  }
  return { year: asOf.year, ambiguous: false };
}

/**
 * Deterministic parser for farmer-friendly planting dates.
 *
 * Uses an explicit `asOfDate` (YYYY-MM-DD in `timeZone`, defaulting to Asia/Kolkata)
 * and never reads the system clock directly.
 */
export function parseFarmerPlantingDate(
  rawInput: string | null | undefined,
  asOfDate: string,
  timeZone = "Asia/Kolkata",
): ParsedPlantingDateResult {
  const raw = rawInput ?? "";
  const trimmed = raw.trim();
  const asOfParsed = parseStrictYmdDate(asOfDate);

  if (!asOfParsed) {
    return {
      raw,
      precision: "invalid",
      exactYmd: null,
      rangeYmd: null,
      isApproximate: false,
      clarificationNeeded: true,
      timeZone,
      asOfDate,
      notes: [`Evaluation reference date "${asOfDate}" is not a valid YYYY-MM-DD date.`],
    };
  }

  // 1. Unknown / empty
  if (
    trimmed.length === 0 ||
    /^(unknown|not\s+sure|unsure|no\s+idea|i\s+don'?t\s+(remember|know)|don'?t\s+(remember|know)|do\s+not\s+(remember|know)|cannot\s+remember|can'?t\s+remember)/i.test(
      trimmed,
    )
  ) {
    return {
      raw,
      precision: "unknown",
      exactYmd: null,
      rangeYmd: null,
      isApproximate: false,
      clarificationNeeded: false,
      timeZone,
      asOfDate,
      notes: ["Planting date was not provided or is unknown to the farmer."],
    };
  }

  // 2. Strict YYYY-MM-DD (exact or impossible)
  if (YMD_PATTERN.test(trimmed)) {
    const parsedExact = parseStrictYmdDate(trimmed);
    if (!parsedExact) {
      return {
        raw,
        precision: "invalid",
        exactYmd: null,
        rangeYmd: null,
        isApproximate: false,
        clarificationNeeded: true,
        timeZone,
        asOfDate,
        notes: [`"${trimmed}" is not a valid calendar date.`],
      };
    }
    return {
      raw,
      precision: "exact",
      exactYmd: trimmed,
      rangeYmd: null,
      isApproximate: false,
      clarificationNeeded: false,
      timeZone,
      asOfDate,
      notes: [],
    };
  }

  // 3. Ambiguous numeric formats without 4-digit year (e.g. "10/11", "10-11")
  if (/^\d{1,2}[/-]\d{1,2}$/.test(trimmed)) {
    return {
      raw,
      precision: "ambiguous",
      exactYmd: null,
      rangeYmd: null,
      isApproximate: false,
      clarificationNeeded: true,
      timeZone,
      asOfDate,
      notes: [
        `Date "${trimmed}" is ambiguous (day/month order and year are unclear). Please clarify with the month name or YYYY-MM-DD.`,
      ],
    };
  }

  const lower = trimmed.toLowerCase().replace(/\s+/g, " ");

  // 4. Relative days / weeks (with optional approximate modifier)
  const relMatch =
    /^(?:i\s+(?:planted|sowed|transplanted)\s+)?(?:(about|around|approx(?:\.|imately)?|roughly|nearly)\s+)?(\d+)\s+(day|days|week|weeks)\s+ago\.?$/i.exec(
      lower,
    );
  if (relMatch) {
    const approxMod = relMatch[1];
    const count = Number(relMatch[2]);
    const unit = relMatch[3];
    if (!Number.isFinite(count) || count < 0 || count > 3650) {
      return {
        raw,
        precision: "invalid",
        exactYmd: null,
        rangeYmd: null,
        isApproximate: false,
        clarificationNeeded: true,
        timeZone,
        asOfDate,
        notes: [`Relative planting offset "${trimmed}" is out of plausible range.`],
      };
    }
    const deltaDays = unit.startsWith("week") ? count * 7 : count;
    const centerYmd = addDaysToYmd(asOfDate, -deltaDays);
    if (!centerYmd) {
      return {
        raw,
        precision: "invalid",
        exactYmd: null,
        rangeYmd: null,
        isApproximate: false,
        clarificationNeeded: true,
        timeZone,
        asOfDate,
        notes: [`Could not resolve relative date "${trimmed}".`],
      };
    }

    if (approxMod) {
      const margin = unit.startsWith("week") ? 3 : 2;
      const earliest = addDaysToYmd(centerYmd, -margin)!;
      const latest = addDaysToYmd(centerYmd, margin)!;
      return {
        raw,
        precision: "approximate",
        exactYmd: null,
        rangeYmd: { earliest, latest },
        isApproximate: true,
        clarificationNeeded: false,
        timeZone,
        asOfDate,
        notes: [
          `Approximate relative date "${trimmed}" resolved to range ${earliest} to ${latest} (${timeZone}, as of ${asOfDate}).`,
        ],
      };
    }

    return {
      raw,
      precision: "relative_days",
      exactYmd: centerYmd,
      rangeYmd: null,
      isApproximate: false,
      clarificationNeeded: false,
      timeZone,
      asOfDate,
      notes: [
        `Relative date "${trimmed}" resolved deterministically to ${centerYmd} (${timeZone}, as of ${asOfDate}).`,
      ],
    };
  }

  // 5. Week-of-month expressions: "first/second/third/fourth/last week of <Month> [YYYY]"
  const weekMatch =
    /(?:^|\b)(first|1st|second|2nd|third|3rd|fourth|4th|last)\s+week(?:\s+of)?\s+([a-z]+)(?:\s+(\d{4}))?\b/i.exec(
      lower,
    );
  if (weekMatch) {
    const weekWord = weekMatch[1];
    const monthNum = MONTH_NAMES[weekMatch[2]];
    const explicitYear = weekMatch[3] ? Number(weekMatch[3]) : null;
    if (!monthNum) {
      return {
        raw,
        precision: "ambiguous",
        exactYmd: null,
        rangeYmd: null,
        isApproximate: false,
        clarificationNeeded: true,
        timeZone,
        asOfDate,
        notes: [`Could not identify month in "${trimmed}".`],
      };
    }
    const year = explicitYear ?? inferMostRecentYearForMonth(monthNum, asOfParsed).year;
    const maxDay = daysInMonth(year, monthNum);
    let startDay = 1;
    let endDay = 7;
    if (weekWord === "second" || weekWord === "2nd") {
      startDay = 8;
      endDay = 14;
    } else if (weekWord === "third" || weekWord === "3rd") {
      startDay = 15;
      endDay = 21;
    } else if (
      weekWord === "fourth" ||
      weekWord === "4th" ||
      weekWord === "last"
    ) {
      startDay = 22;
      endDay = maxDay;
    }
    const earliest = formatYmdParts(year, monthNum, startDay);
    const latest = formatYmdParts(year, monthNum, endDay);
    return {
      raw,
      precision: "approximate",
      exactYmd: null,
      rangeYmd: { earliest, latest },
      isApproximate: true,
      clarificationNeeded: false,
      timeZone,
      asOfDate,
      notes: [
        `Approximate week-of-month input "${trimmed}" mapped to ${earliest}–${latest}.`,
      ],
    };
  }

  // Ambiguous week without month: e.g. "first week", "last week"
  if (/\b(first|1st|second|2nd|third|3rd|fourth|4th|last)\s+week\b/i.test(lower)) {
    return {
      raw,
      precision: "ambiguous",
      exactYmd: null,
      rangeYmd: null,
      isApproximate: false,
      clarificationNeeded: true,
      timeZone,
      asOfDate,
      notes: [
        `"${trimmed}" does not specify which month. Please clarify the month.`,
      ],
    };
  }

  // 6. "mid <Month> [YYYY]"
  const midMonthMatch =
    /\b(?:mid|middle\s+of)\s+([a-z]+)(?:\s+(\d{4}))?\b/i.exec(lower);
  if (midMonthMatch) {
    const monthNum = MONTH_NAMES[midMonthMatch[1]];
    const explicitYear = midMonthMatch[2] ? Number(midMonthMatch[2]) : null;
    if (monthNum) {
      const year = explicitYear ?? inferMostRecentYearForMonth(monthNum, asOfParsed).year;
      const earliest = formatYmdParts(year, monthNum, 11);
      const latest = formatYmdParts(year, monthNum, 20);
      return {
        raw,
        precision: "approximate",
        exactYmd: null,
        rangeYmd: { earliest, latest },
        isApproximate: true,
        clarificationNeeded: false,
        timeZone,
        asOfDate,
        notes: [
          `Approximate mid-month input "${trimmed}" mapped to ${earliest}–${latest}.`,
        ],
      };
    }
  }

  // 7. "[around/about] <DD> <Month> [YYYY]" or "[around/about] <Month> <DD> [YYYY]"
  const dayMonthMatch =
    /(?:(about|around|approx(?:\.|imately)?|roughly)\s+)?(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?\b/i.exec(
      lower,
    );
  const monthDayMatch = !dayMonthMatch
    ? /(?:(about|around|approx(?:\.|imately)?|roughly)\s+)?([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{4}))?\b/i.exec(
        lower,
      )
    : null;

  if (dayMonthMatch || monthDayMatch) {
    const approxMod = dayMonthMatch ? dayMonthMatch[1] : monthDayMatch![1];
    const dayNum = Number(dayMonthMatch ? dayMonthMatch[2] : monthDayMatch![3]);
    const monthWord = dayMonthMatch ? dayMonthMatch[3] : monthDayMatch![2];
    const explicitYearStr = dayMonthMatch ? dayMonthMatch[4] : monthDayMatch![4];
    const monthNum = MONTH_NAMES[monthWord];

    if (monthNum) {
      let year: number;
      if (explicitYearStr) {
        year = Number(explicitYearStr);
      } else {
        // If same month and day is strictly after asOf.day without explicit year,
        // it is ambiguous whether the farmer means ~1 year ago or a future date.
        if (monthNum === asOfParsed.month && dayNum > asOfParsed.day) {
          return {
            raw,
            precision: "ambiguous",
            exactYmd: null,
            rangeYmd: null,
            isApproximate: false,
            clarificationNeeded: true,
            timeZone,
            asOfDate,
            notes: [
              `Date "${trimmed}" without a year is later in the current month than ${asOfDate}; please confirm the year or exact date.`,
            ],
          };
        }
        year = inferMostRecentYearForMonth(monthNum, asOfParsed).year;
      }

      const candidateYmd = formatYmdParts(year, monthNum, dayNum);
      if (!parseStrictYmdDate(candidateYmd)) {
        return {
          raw,
          precision: "invalid",
          exactYmd: null,
          rangeYmd: null,
          isApproximate: false,
          clarificationNeeded: true,
          timeZone,
          asOfDate,
          notes: [`"${trimmed}" does not resolve to a valid calendar date.`],
        };
      }

      if (approxMod) {
        const earliest = addDaysToYmd(candidateYmd, -3)!;
        const latest = addDaysToYmd(candidateYmd, 3)!;
        return {
          raw,
          precision: "approximate",
          exactYmd: null,
          rangeYmd: { earliest, latest },
          isApproximate: true,
          clarificationNeeded: false,
          timeZone,
          asOfDate,
          notes: [
            `Approximate date "${trimmed}" mapped to range ${earliest}–${latest}.`,
          ],
        };
      }

      return {
        raw,
        precision: "exact",
        exactYmd: candidateYmd,
        rangeYmd: null,
        isApproximate: false,
        clarificationNeeded: false,
        timeZone,
        asOfDate,
        notes: explicitYearStr ? [] : [`Inferred year ${year} relative to ${asOfDate}.`],
      };
    }
  }

  return {
    raw,
    precision: "ambiguous",
    exactYmd: null,
    rangeYmd: null,
    isApproximate: false,
    clarificationNeeded: true,
    timeZone,
    asOfDate,
    notes: [
      `Could not unambiguously parse planting date "${trimmed}". Please provide YYYY-MM-DD, days ago, or month/week.`,
    ],
  };
}
