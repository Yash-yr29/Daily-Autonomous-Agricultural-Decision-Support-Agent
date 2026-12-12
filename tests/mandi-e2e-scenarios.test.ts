import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeGetMandiPrices } from "../agent/tools/get_mandi_prices.ts";

// OFFLINE DETERMINISTIC E2E SCENARIO FIXTURES — NO LIVE NETWORK CALLS
function makeEnvelope(
  records: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
) {
  return new Response(
    JSON.stringify({
      status: "ok",
      total: records.length,
      count: records.length,
      limit: "100",
      offset: "0",
      updated_date: "2026-12-11T06:00:00Z",
      records,
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("Phase M1.5: Mandi End-to-End Deterministic Scenarios", () => {
  const now = new Date("2026-12-11T04:00:00Z"); // 2026-12-11 09:30 IST
  const fakeEnv = { DATA_GOV_IN_API_KEY: "M15_SECRET_KEY_DO_NOT_LEAK" };

  it("A1–A4: handles Maharashtra Tomato/Onion and Bihar Wheat/Rice/Dhan queries accurately", async () => {
    const cases = [
      {
        input: { commodity: "Tomato", state: "Maharashtra" },
        expectedFilterCommodity: "Tomato",
        record: {
          state: "Maharashtra",
          district: "Nashik",
          market: "Pimpalgaon",
          commodity: "Tomato",
          variety: "Hybrid",
          grade: "FAQ",
          arrival_date: "11/12/2026",
          min_price: "1800",
          max_price: "2400",
          modal_price: "2100",
        },
        expectedModalInrPerKg: 21,
      },
      {
        input: { commodity: "Onion", state: "Maharashtra" },
        expectedFilterCommodity: "Onion",
        record: {
          state: "Maharashtra",
          district: "Nashik",
          market: "Lasalgaon",
          commodity: "Onion",
          variety: "Red",
          grade: "FAQ",
          arrival_date: "11/12/2026",
          min_price: "1600",
          max_price: "2200",
          modal_price: "1900",
        },
        expectedModalInrPerKg: 19,
      },
      {
        input: { commodity: "Wheat", state: "Bihar" },
        expectedFilterCommodity: "Wheat",
        record: {
          state: "Bihar",
          district: "Patna",
          market: "Patna",
          commodity: "Wheat",
          variety: "Dara",
          grade: "FAQ",
          arrival_date: "11/12/2026",
          min_price: "2400",
          max_price: "2600",
          modal_price: "2500",
        },
        expectedModalInrPerKg: 25,
      },
      {
        input: { commodity: "Rice", state: "Bihar" },
        expectedFilterCommodity: "Rice",
        record: {
          state: "Bihar",
          district: "Rohtas",
          market: "Sasaram",
          commodity: "Rice",
          variety: "Common",
          grade: "FAQ",
          arrival_date: "11/12/2026",
          min_price: "3000",
          max_price: "3400",
          modal_price: "3200",
        },
        expectedModalInrPerKg: 32,
      },
      {
        input: { commodity: "dhan", state: "Bihar" },
        expectedFilterCommodity: "Paddy(Common)",
        record: {
          state: "Bihar",
          district: "Rohtas",
          market: "Sasaram",
          commodity: "Paddy(Common)",
          variety: "Common",
          grade: "FAQ",
          arrival_date: "11/12/2026",
          min_price: "2100",
          max_price: "2300",
          modal_price: "2200",
        },
        expectedModalInrPerKg: 22,
      },
    ];

    for (const c of cases) {
      let seenCommodityFilter = "";
      const res = await executeGetMandiPrices(c.input, {
        now,
        env: fakeEnv,
        fetchImpl: async (url) => {
          seenCommodityFilter =
            new URL(String(url)).searchParams.get("filters[commodity]") ?? "";
          return makeEnvelope([c.record]);
        },
      });

      assert.equal(seenCommodityFilter, c.expectedFilterCommodity);
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.intelligence.summary.averageModalInrPerKg, c.expectedModalInrPerKg);
        assert.equal(res.intelligence.latestReportingDate, "2026-12-11");
        assert.equal(res.intelligence.dataQuality.freshness, "fresh");
        assert.match(res.intelligence.disclaimer, /not a guaranteed selling price/i);
      }
    }
  });

  it("B1–B4: handles no matching records, missing modal price, missing variety/grade, and stale dates", async () => {
    // B1: No matching records
    const empty = await executeGetMandiPrices(
      { commodity: "Rice", state: "Bihar" },
      { now, env: fakeEnv, fetchImpl: async () => makeEnvelope([]) },
    );
    assert.equal(empty.ok, true);
    if (empty.ok) {
      assert.equal(empty.intelligence.validRecordsCount, 0);
      assert.ok(empty.intelligence.signals.some((s) => s.id === "NO_MATCHING_RECORDS"));
    }

    // B2 & B3: Missing modal price & missing variety/grade
    const incomplete = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra" },
      {
        now,
        env: fakeEnv,
        fetchImpl: async () =>
          makeEnvelope([
            {
              state: "Maharashtra",
              district: "Pune",
              market: "Pune",
              commodity: "Tomato",
              variety: null,
              grade: null,
              arrival_date: "11/12/2026",
              min_price: "1500",
              max_price: "2000",
              modal_price: null,
            },
          ]),
      },
    );
    assert.equal(incomplete.ok, true);
    if (incomplete.ok) {
      assert.equal(incomplete.intelligence.isDirectlyComparable, false);
      assert.equal(incomplete.intelligence.summary.averageModalInrPerKg, null);
      assert.equal(incomplete.intelligence.dataQuality.missingVarietyOrGradeCount, 1);
      assert.ok(incomplete.intelligence.signals.some((s) => s.id === "NO_COMPARABLE_RECORDS"));
    }

    // B4: Stale reporting date (6 days old)
    const stale = await executeGetMandiPrices(
      { commodity: "Wheat", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        fetchImpl: async () =>
          makeEnvelope([
            {
              state: "Bihar",
              district: "Patna",
              market: "Patna",
              commodity: "Wheat",
              variety: "Dara",
              grade: "FAQ",
              arrival_date: "05/12/2026",
              min_price: "2400",
              max_price: "2600",
              modal_price: "2500",
            },
          ]),
      },
    );
    assert.equal(stale.ok, true);
    if (stale.ok) {
      assert.equal(stale.intelligence.dataQuality.freshness, "stale");
      assert.ok(stale.intelligence.signals.some((s) => s.id === "STALE_MARKET_DATA"));
    }
  });

  it("C1–C5: handles conflicts, duplicates, partial pagination, mixed dates, and incomparable varieties/grades", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Onion", state: "Maharashtra" },
      {
        now,
        env: fakeEnv,
        maxRecords: 5,
        fetchImpl: async () =>
          makeEnvelope(
            [
              // Non-conflicting record on 11/12/2026
              {
                state: "Maharashtra",
                district: "Pune",
                market: "Pune",
                commodity: "Onion",
                variety: "Red",
                grade: "FAQ",
                arrival_date: "11/12/2026",
                min_price: "1700",
                max_price: "2300",
                modal_price: "2000",
              },
              // Exact duplicate pair
              {
                state: "Maharashtra",
                district: "Nashik",
                market: "Lasalgaon",
                commodity: "Onion",
                variety: "Red",
                grade: "FAQ",
                arrival_date: "11/12/2026",
                min_price: "1600",
                max_price: "2200",
                modal_price: "1900",
              },
              {
                state: "Maharashtra",
                district: "Nashik",
                market: "Lasalgaon",
                commodity: "Onion",
                variety: "Red",
                grade: "FAQ",
                arrival_date: "11/12/2026",
                min_price: "1600",
                max_price: "2200",
                modal_price: "1900",
              },
              // Conflicting modal price on same key
              {
                state: "Maharashtra",
                district: "Nashik",
                market: "Lasalgaon",
                commodity: "Onion",
                variety: "Red",
                grade: "FAQ",
                arrival_date: "11/12/2026",
                min_price: "1700",
                max_price: "2400",
                modal_price: "2100",
              },
              // Different reporting date + different variety
              {
                state: "Maharashtra",
                district: "Pune",
                market: "Pune",
                commodity: "Onion",
                variety: "White",
                grade: "FAQ",
                arrival_date: "10/12/2026",
                min_price: "1800",
                max_price: "2400",
                modal_price: "2100",
              },
            ],
            { total: 20, count: 5 },
          ),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.intelligence.dataQuality.exactDuplicateCount, 1);
      assert.equal(res.intelligence.dataQuality.conflictCount, 1);
      assert.equal(res.intelligence.dataQuality.isPartial, true);
      assert.equal(res.intelligence.dataQuality.partialReason, "RECORD_LIMIT_REACHED");
      assert.equal(res.intelligence.dataQuality.mixedDatesDetected, true);
      assert.equal(res.intelligence.isDirectlyComparable, false);
      assert.equal(res.intelligence.summary.averageModalInrPerKg, null);
      assert.deepEqual(res.intelligence.ranking, []);
      assert.ok(res.intelligence.signals.some((s) => s.id === "CONFLICTING_MARKET_RECORDS"));
      assert.ok(res.intelligence.signals.some((s) => s.id === "PARTIAL_PROVIDER_FETCH"));
      assert.ok(res.intelligence.signals.some((s) => s.id === "MIXED_REPORTING_DATES"));
      assert.ok(res.intelligence.signals.some((s) => s.id === "MULTIPLE_COMPARISON_GROUPS"));
    }
  });

  it("D1–D3: rejects missing crop/state and unsupported commodity/state without network calls", async () => {
    let called = false;
    const mockFetch: typeof fetch = async () => {
      called = true;
      return makeEnvelope([]);
    };

    const missingCrop = await executeGetMandiPrices(
      { state: "Bihar" },
      { env: fakeEnv, fetchImpl: mockFetch },
    );
    assert.equal(missingCrop.ok, false);
    if (!missingCrop.ok) assert.equal(missingCrop.errorCode, "MISSING_COMMODITY");

    const missingState = await executeGetMandiPrices(
      { commodity: "Wheat" },
      { env: fakeEnv, fetchImpl: mockFetch },
    );
    assert.equal(missingState.ok, false);
    if (!missingState.ok) assert.equal(missingState.errorCode, "MISSING_STATE");

    const badCrop = await executeGetMandiPrices(
      { commodity: "Cotton", state: "Maharashtra" },
      { env: fakeEnv, fetchImpl: mockFetch },
    );
    assert.equal(badCrop.ok, false);
    if (!badCrop.ok) assert.equal(badCrop.errorCode, "UNSUPPORTED_COMMODITY");

    const badState = await executeGetMandiPrices(
      { commodity: "Wheat", state: "Punjab" },
      { env: fakeEnv, fetchImpl: mockFetch },
    );
    assert.equal(badState.ok, false);
    if (!badState.ok) assert.equal(badState.errorCode, "UNSUPPORTED_STATE");

    assert.equal(called, false);
  });

  it("E1–E5: handles missing key, timeout, HTTP error, API-level error, and malformed JSON without leaking secrets", async () => {
    const assertNoSecret = (obj: unknown) => {
      const serialized = JSON.stringify(obj);
      assert.equal(serialized.includes("M15_SECRET_KEY_DO_NOT_LEAK"), false);
      assert.equal(serialized.includes("api-key"), false);
    };

    // E1: Missing key
    const missingKey = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra" },
      { env: {}, fetchImpl: async () => makeEnvelope([]) },
    );
    assert.equal(missingKey.ok, false);
    if (!missingKey.ok) assert.equal(missingKey.errorCode, "MISSING_API_KEY");
    assertNoSecret(missingKey);

    // E2: Timeout
    const timeout = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra" },
      {
        env: fakeEnv,
        timeoutMs: 10,
        fetchImpl: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      },
    );
    assert.equal(timeout.ok, false);
    if (!timeout.ok) assert.equal(timeout.errorCode, "TIMEOUT");
    assertNoSecret(timeout);

    // E3: HTTP failure
    const httpErr = await executeGetMandiPrices(
      { commodity: "Onion", state: "Maharashtra" },
      {
        env: fakeEnv,
        fetchImpl: async () => new Response("internal error", { status: 503 }),
      },
    );
    assert.equal(httpErr.ok, false);
    if (!httpErr.ok) assert.equal(httpErr.errorCode, "HTTP_ERROR");
    assertNoSecret(httpErr);

    // E4: API-level error despite HTTP 200
    const apiErr = await executeGetMandiPrices(
      { commodity: "Wheat", state: "Bihar" },
      {
        env: fakeEnv,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ status: "error", message: "Query error" }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    assert.equal(apiErr.ok, false);
    if (!apiErr.ok) assert.equal(apiErr.errorCode, "API_ERROR");
    assertNoSecret(apiErr);

    // E5: Malformed JSON
    const malformed = await executeGetMandiPrices(
      { commodity: "Rice", state: "Bihar" },
      {
        env: fakeEnv,
        fetchImpl: async () =>
          new Response("{not-valid-json", { status: 200 }),
      },
    );
    assert.equal(malformed.ok, false);
    if (!malformed.ok) assert.equal(malformed.errorCode, "INVALID_JSON");
    assertNoSecret(malformed);
  });
});
