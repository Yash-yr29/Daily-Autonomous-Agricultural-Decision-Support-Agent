import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMandiPriceIntelligence,
  evaluateMandiFreshness,
  normalizeAndValidateMandiRecord,
  type MandiPriceRecord,
} from "../agent/lib/market/index.ts";

// MOCK RECORDS FOR OFFLINE INTELLIGENCE TESTS — NOT LIVE DATA
function makeRecord(
  market: string,
  district: string,
  commodity: string,
  arrivalDateDdMmYyyy: string,
  modalQuintal: number | null,
  variety: string | null = "Red",
  grade: string | null = "Local",
  minQuintal: number | null = modalQuintal !== null ? modalQuintal - 200 : 800,
  maxQuintal: number | null = modalQuintal !== null ? modalQuintal + 200 : 1200,
): MandiPriceRecord {
  const res = normalizeAndValidateMandiRecord(
    {
      state: "Maharashtra",
      district,
      market,
      commodity,
      variety,
      grade,
      arrival_date: arrivalDateDdMmYyyy,
      min_price: minQuintal,
      max_price: maxQuintal,
      modal_price: modalQuintal,
    },
    { retrievedAt: "2026-12-11T17:05:00+05:30" },
  );
  assert.equal(res.ok, true);
  if (!res.ok) throw new Error("Invalid mock record");
  return res.value;
}

describe("Phase M1.3: Mandi Price Intelligence Engine", () => {
  const now = new Date("2026-12-11T12:00:00.000Z"); // 17:30 IST on 2026-12-11

  it("1-2. computes accurate price summaries and average modal price for a single comparable group", () => {
    const records = [
      makeRecord("Lasalgaon", "Nashik", "Onion", "11/12/2026", 2100), // 21
      makeRecord("Pimpalgaon", "Nashik", "Onion", "11/12/2026", 2700), // 27
      makeRecord("Kalyan", "Thane", "Onion", "11/12/2026", 2400), // 24
    ];

    const intel = buildMandiPriceIntelligence(
      records,
      { commodity: "onion", state: "Maharashtra" },
      { now, totalAvailable: 3, fetchedRawCount: 3 },
    );

    assert.equal(intel.isDirectlyComparable, true);
    assert.equal(intel.marketCount, 3);
    assert.equal(intel.validRecordsCount, 3);
    assert.equal(intel.summary.minReportedPriceInrPerKg, 19);
    assert.equal(intel.summary.maxReportedPriceInrPerKg, 29);
    assert.equal(intel.summary.averageModalInrPerKg, 24);
    assert.equal(intel.summary.medianModalInrPerKg, 24);
    assert.equal(intel.summary.modalSpreadInrPerKg, 6);
    assert.equal(intel.dataQuality.totalAvailable, 3);
    assert.equal(intel.dataQuality.totalRecordsReceived, 3);
    assert.ok(intel.insights.length >= 1);
  });

  it("3. does not mix different reporting dates into a single average or combined ranking", () => {
    const records = [
      makeRecord("Lasalgaon", "Nashik", "Onion", "11/12/2026", 2100),
      makeRecord("OldMarket", "Pune", "Onion", "09/12/2026", 4000),
    ];

    const intel = buildMandiPriceIntelligence(records, { commodity: "onion" }, { now });
    assert.equal(intel.isDirectlyComparable, false);
    assert.equal(intel.summary.averageModalInrPerKg, null);
    assert.equal(intel.ranking.length, 0);
    assert.equal(intel.comparableGroups.length, 2);
    assert.ok(intel.signals.some((s) => s.id === "MIXED_REPORTING_DATES"));
    assert.ok(intel.signals.some((s) => s.id === "MULTIPLE_COMPARISON_GROUPS"));
  });

  it("4. separates different varieties and grades into distinct comparison groups", () => {
    const records = [
      makeRecord("Lasalgaon", "Nashik", "Onion", "11/12/2026", 2100, "Red", "Local"),
      makeRecord("Pune", "Pune", "Onion", "11/12/2026", 2800, "White", "FAQ"),
    ];

    const intel = buildMandiPriceIntelligence(records, { commodity: "onion" }, { now });
    assert.equal(intel.isDirectlyComparable, false);
    assert.equal(intel.summary.averageModalInrPerKg, null);
    assert.equal(intel.ranking.length, 0);
    assert.equal(intel.comparableGroups.length, 2);

    // Selecting a specific variety + grade enables strict comparison
    const redOnly = buildMandiPriceIntelligence(
      records,
      { commodity: "onion", variety: "Red", grade: "Local" },
      { now },
    );
    assert.equal(redOnly.isDirectlyComparable, true);
    assert.equal(redOnly.summary.averageModalInrPerKg, 21);
  });

  it("5-6. ranks highest-to-lowest by default and breaks tied modal prices deterministically", () => {
    const records = [
      makeRecord("ZetaMandi", "Pune", "Onion", "11/12/2026", 2400),
      makeRecord("AlphaMandi", "Nashik", "Onion", "11/12/2026", 2400),
      makeRecord("TopMandi", "Nashik", "Onion", "11/12/2026", 2800),
    ];

    const desc = buildMandiPriceIntelligence(records, { commodity: "onion" }, { now });
    assert.deepEqual(
      desc.ranking.map((r) => [r.rank, r.market, r.modalPriceInrPerKg]),
      [
        [1, "TopMandi", 28],
        [2, "AlphaMandi", 24],
        [3, "ZetaMandi", 24],
      ],
    );

    const asc = buildMandiPriceIntelligence(
      records,
      { commodity: "onion", sortOrder: "asc" },
      { now },
    );
    assert.deepEqual(
      asc.ranking.map((r) => r.market),
      ["AlphaMandi", "ZetaMandi", "TopMandi"],
    );
  });

  it("7. excludes records missing modal price, variety, or grade from strict comparison", () => {
    const records = [
      makeRecord("Valid1", "Nashik", "Tomato", "11/12/2026", 1200, "Hybrid", "FAQ"),
      makeRecord("Valid2", "Pune", "Tomato", "11/12/2026", 1400, "Hybrid", "FAQ"),
      makeRecord("NoModal", "Satara", "Tomato", "11/12/2026", null, "Hybrid", "FAQ"),
      makeRecord("NoVariety", "Solapur", "Tomato", "11/12/2026", 1500, null, "FAQ"),
    ];

    const intel = buildMandiPriceIntelligence(records, { commodity: "tomato" }, { now });
    assert.equal(intel.ranking.length, 2);
    assert.equal(intel.dataQuality.missingVarietyOrGradeCount, 1);
    assert.ok(intel.limitations.some((l) => l.includes("lack variety or grade")));
    assert.ok(intel.limitations.some((l) => l.includes("lack modal_price")));
  });

  it("8-9. evaluates freshness boundaries (0, 1, 2, 3, 4 days), missing, and future dates", () => {
    assert.deepEqual(evaluateMandiFreshness("2026-12-11", now), {
      freshness: "fresh",
      ageDays: 0,
      isFuture: false,
    });
    assert.deepEqual(evaluateMandiFreshness("2026-12-10", now), {
      freshness: "fresh",
      ageDays: 1,
      isFuture: false,
    });
    assert.deepEqual(evaluateMandiFreshness("2026-12-09", now), {
      freshness: "recent",
      ageDays: 2,
      isFuture: false,
    });
    assert.deepEqual(evaluateMandiFreshness("2026-12-08", now), {
      freshness: "recent",
      ageDays: 3,
      isFuture: false,
    });
    assert.deepEqual(evaluateMandiFreshness("2026-12-07", now), {
      freshness: "stale",
      ageDays: 4,
      isFuture: false,
    });
    assert.deepEqual(evaluateMandiFreshness(null, now), {
      freshness: "unknown",
      ageDays: null,
      isFuture: false,
    });

    const futureRec = makeRecord("FutureMandi", "Pune", "Onion", "15/12/2026", 2000);
    const intel = buildMandiPriceIntelligence([futureRec], {}, { now });
    assert.equal(intel.dataQuality.freshness, "unknown");
    assert.equal(intel.dataQuality.status, "low");
    assert.ok(intel.signals.some((s) => s.id === "ANOMALOUS_FUTURE_DATE"));
  });

  it("10-12. preserves partial results, rejected reasons, duplicates, and conflicts separately", () => {
    const rec = makeRecord("Pune", "Pune", "Tomato", "11/12/2026", 1200);
    const intel = buildMandiPriceIntelligence(
      [rec],
      { commodity: "tomato" },
      {
        now,
        totalAvailable: 50,
        fetchedRawCount: 10,
        exactDuplicateCount: 2,
        rejectedRecordCount: 1,
        rejectedReasons: [
          { index: 3, issues: [{ field: "record.min_price", message: "Negative price" }] },
        ],
        isPartial: true,
        partialReason: "PAGE_LIMIT_REACHED",
        conflicts: [
          {
            key: "maharashtra|pune|pune|tomato|red|local|2026-12-11",
            arrivalDate: "2026-12-11",
            market: "Pune",
            commodity: "tomato",
            variety: "Red",
            grade: "Local",
            records: [rec, makeRecord("Pune", "Pune", "Tomato", "11/12/2026", 1500)],
          },
        ],
      },
    );

    assert.equal(intel.dataQuality.totalAvailable, 50);
    assert.equal(intel.dataQuality.totalRecordsReceived, 10);
    assert.equal(intel.dataQuality.validRecordsCount, 1);
    assert.equal(intel.dataQuality.rejectedRecordCount, 1);
    assert.equal(intel.dataQuality.rejectedReasons.length, 1);
    assert.equal(intel.dataQuality.exactDuplicateCount, 2);
    assert.equal(intel.dataQuality.conflictCount, 1);
    assert.equal(intel.dataQuality.isPartial, true);
    assert.equal(intel.dataQuality.partialReason, "PAGE_LIMIT_REACHED");
    assert.ok(intel.signals.some((s) => s.id === "PARTIAL_PROVIDER_FETCH"));
    assert.ok(intel.signals.some((s) => s.id === "CONFLICTING_MARKET_RECORDS"));
  });

  it("13-15. handles empty datasets, no comparable records, and deterministic output", () => {
    const empty = buildMandiPriceIntelligence([], { commodity: "onion" }, { now });
    assert.equal(empty.validRecordsCount, 0);
    assert.equal(empty.dataQuality.status, "insufficient");
    assert.ok(empty.signals.some((s) => s.id === "NO_MATCHING_RECORDS"));

    const noComparable = buildMandiPriceIntelligence(
      [makeRecord("Pune", "Pune", "Onion", "11/12/2026", 2100, null, null)],
      { commodity: "onion" },
      { now },
    );
    assert.equal(noComparable.isDirectlyComparable, false);
    assert.ok(noComparable.signals.some((s) => s.id === "NO_COMPARABLE_RECORDS"));

    const sample = [
      makeRecord("Lasalgaon", "Nashik", "Onion", "11/12/2026", 2100),
      makeRecord("Pimpalgaon", "Nashik", "Onion", "11/12/2026", 2700),
    ];
    assert.deepEqual(
      buildMandiPriceIntelligence(sample, { commodity: "onion" }, { now }),
      buildMandiPriceIntelligence(sample, { commodity: "onion" }, { now }),
    );
  });
});
