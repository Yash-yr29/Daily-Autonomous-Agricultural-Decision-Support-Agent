import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
  convertPriceToInrPerKg,
  deduplicateAndDetectConflicts,
  normalizeAndValidateMandiRecord,
  normalizeCommodityName,
  normalizeOptionalText,
  parseRawPrice,
  parseStrictDdmmyyyyToIsoDate,
  type RawDataGovMandiRecord,
} from "../agent/lib/market/index.ts";

// MOCK MANDI RECORDS BASED ON VERIFIED DATA.GOV.IN SCHEMA — NOT LIVE DATA
const RETRIEVED_AT = "2026-12-11T17:05:00+05:30";
const PROVIDER_UPDATED_AT = "2026-12-11T17:00:46Z";

function createMockRawRecord(
  overrides: Partial<RawDataGovMandiRecord> = {},
): RawDataGovMandiRecord {
  return {
    state: "Maharashtra",
    district: "Nashik",
    market: "Lasalgaon(Niphad) ",
    commodity: "Onion",
    variety: "Red",
    grade: "Local",
    arrival_date: "11/12/2026",
    min_price: 1060,
    max_price: 2200,
    modal_price: 2100,
    ...overrides,
  };
}

describe("Phase M1.1: Mandi Data Foundation", () => {
  it("normalizes and validates a valid Maharashtra onion record with whitespace trimming", () => {
    const res = normalizeAndValidateMandiRecord(createMockRawRecord(), {
      retrievedAt: RETRIEVED_AT,
      providerUpdatedAt: PROVIDER_UPDATED_AT,
    });

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.market, "Lasalgaon(Niphad)");
      assert.equal(res.value.commodity, "onion");
      assert.equal(res.value.arrivalDate, "2026-12-11");
      assert.equal(res.value.retrievedAt, RETRIEVED_AT);
      assert.equal(res.value.providerUpdatedAt, PROVIDER_UPDATED_AT);
      assert.equal(res.value.rawUnit, "INR/quintal");
      assert.equal(res.value.rawMinPrice, 1060);
      assert.equal(res.value.rawMaxPrice, 2200);
      assert.equal(res.value.rawModalPrice, 2100);
      assert.equal(res.value.minPriceInrPerKg, 10.6);
      assert.equal(res.value.maxPriceInrPerKg, 22);
      assert.equal(res.value.modalPriceInrPerKg, 21);
      assert.equal(
        res.value.source.resourceId,
        DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
      );
    }
  });

  it("trims and collapses whitespace across administrative and commodity strings", () => {
    assert.equal(
      normalizeOptionalText("  APMC  Ratnagiri  (Nachane)  "),
      "APMC Ratnagiri (Nachane)",
    );
    assert.equal(normalizeOptionalText("   "), null);
    assert.equal(normalizeCommodityName("  Tomatoes "), "tomato");
    assert.equal(normalizeCommodityName("  ONION "), "onion");
  });

  it("strictly parses DD/MM/YYYY dates, handles leap years, and rejects impossible dates", () => {
    assert.equal(parseStrictDdmmyyyyToIsoDate("11/12/2026"), "2026-12-11");
    assert.equal(parseStrictDdmmyyyyToIsoDate("29/02/2024"), "2024-02-29"); // valid leap year
    assert.equal(parseStrictDdmmyyyyToIsoDate("29/02/2025"), null); // non-leap year
    assert.equal(parseStrictDdmmyyyyToIsoDate("31/04/2026"), null); // April has 30 days
    assert.equal(parseStrictDdmmyyyyToIsoDate("32/12/2026"), null);
    assert.equal(parseStrictDdmmyyyyToIsoDate("2026-12-11"), null); // wrong format
    assert.equal(parseStrictDdmmyyyyToIsoDate("12/13/2026"), null); // month 13

    const badDateRec = normalizeAndValidateMandiRecord(
      createMockRawRecord({ arrival_date: "29/02/2025" }),
      { retrievedAt: RETRIEVED_AT },
    );
    assert.equal(badDateRec.ok, false);
    if (!badDateRec.ok) {
      assert.ok(badDateRec.errors.some((e) => e.field === "record.arrival_date"));
    }
  });

  it("converts INR/quintal to INR/kg accurately while preserving null", () => {
    assert.equal(convertPriceToInrPerKg(2550, "INR/quintal"), 25.5);
    assert.equal(convertPriceToInrPerKg(800, "INR/quintal"), 8);
    assert.equal(convertPriceToInrPerKg(1234, "INR/quintal"), 12.34);
    assert.equal(convertPriceToInrPerKg(null, "INR/quintal"), null);
    assert.equal(convertPriceToInrPerKg(undefined, "INR/quintal"), null);
  });

  it("preserves null and missing markers without turning them into zero", () => {
    assert.deepEqual(parseRawPrice(null), { ok: true, value: null });
    assert.deepEqual(parseRawPrice(""), { ok: true, value: null });
    assert.deepEqual(parseRawPrice("NR"), { ok: true, value: null });
    assert.deepEqual(parseRawPrice("-"), { ok: true, value: null });

    const partial = normalizeAndValidateMandiRecord(
      createMockRawRecord({
        min_price: null,
        max_price: "NR",
        modal_price: "1500",
      }),
      { retrievedAt: RETRIEVED_AT },
    );
    assert.equal(partial.ok, true);
    if (partial.ok) {
      assert.equal(partial.value.rawMinPrice, null);
      assert.equal(partial.value.minPriceInrPerKg, null);
      assert.equal(partial.value.rawMaxPrice, null);
      assert.equal(partial.value.maxPriceInrPerKg, null);
      assert.equal(partial.value.rawModalPrice, 1500);
      assert.equal(partial.value.modalPriceInrPerKg, 15);
    }

    const allMissing = normalizeAndValidateMandiRecord(
      createMockRawRecord({ min_price: null, max_price: null, modal_price: null }),
      { retrievedAt: RETRIEVED_AT },
    );
    assert.equal(allMissing.ok, false);
  });

  it("rejects malformed, non-finite, and negative prices", () => {
    assert.equal(parseRawPrice("12.3.4").ok, false);
    assert.equal(parseRawPrice("abc").ok, false);
    assert.equal(parseRawPrice(Number.NaN).ok, false);
    assert.equal(parseRawPrice(Number.POSITIVE_INFINITY).ok, false);
    assert.equal(parseRawPrice(-100).ok, false);
    assert.equal(parseRawPrice("-50").ok, false);

    const bad = normalizeAndValidateMandiRecord(
      createMockRawRecord({ min_price: -10, modal_price: "not-a-number" }),
      { retrievedAt: RETRIEVED_AT },
    );
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.ok(bad.errors.some((e) => e.field === "record.min_price"));
      assert.ok(bad.errors.some((e) => e.field === "record.modal_price"));
    }
  });

  it("rejects inconsistent price ranges (min > modal, modal > max, min > max)", () => {
    const minOverModal = normalizeAndValidateMandiRecord(
      createMockRawRecord({ min_price: 2200, modal_price: 2000, max_price: 2500 }),
      { retrievedAt: RETRIEVED_AT },
    );
    assert.equal(minOverModal.ok, false);

    const modalOverMax = normalizeAndValidateMandiRecord(
      createMockRawRecord({ min_price: 1000, modal_price: 2600, max_price: 2500 }),
      { retrievedAt: RETRIEVED_AT },
    );
    assert.equal(modalOverMax.ok, false);

    const minOverMax = normalizeAndValidateMandiRecord(
      createMockRawRecord({ min_price: 2600, modal_price: null, max_price: 2500 }),
      { retrievedAt: RETRIEVED_AT },
    );
    assert.equal(minOverMax.ok, false);
  });

  it("deduplicates exact duplicate records and preserves conflicting records separately", () => {
    const r1 = normalizeAndValidateMandiRecord(createMockRawRecord(), {
      retrievedAt: RETRIEVED_AT,
    });
    const r1Dup = normalizeAndValidateMandiRecord(
      createMockRawRecord({ market: "  Lasalgaon(Niphad)  ", commodity: "onion" }),
      { retrievedAt: RETRIEVED_AT },
    );
    const tomato1 = normalizeAndValidateMandiRecord(
      createMockRawRecord({
        district: "Ratnagiri",
        market: "APMC Ratnagiri (Nachane)",
        commodity: "Tomato",
        variety: "Other",
        min_price: 800,
        max_price: 1200,
        modal_price: 1000,
      }),
      { retrievedAt: RETRIEVED_AT },
    );
    const tomatoConflict = normalizeAndValidateMandiRecord(
      createMockRawRecord({
        district: "Ratnagiri",
        market: "APMC Ratnagiri (Nachane)",
        commodity: "Tomato",
        variety: "Other",
        min_price: 900,
        max_price: 1400,
        modal_price: 1150,
      }),
      { retrievedAt: RETRIEVED_AT },
    );

    assert.ok(r1.ok && r1Dup.ok && tomato1.ok && tomatoConflict.ok);
    const dedup = deduplicateAndDetectConflicts([
      r1.value,
      r1Dup.value,
      tomato1.value,
      tomatoConflict.value,
    ]);

    assert.equal(dedup.exactDuplicateCount, 1);
    assert.equal(dedup.uniqueRecords.length, 1);
    assert.equal(dedup.uniqueRecords[0].commodity, "onion");
    assert.equal(dedup.conflicts.length, 1);
    assert.equal(dedup.conflicts[0].records.length, 2);
  });
});
