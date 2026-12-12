import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
  DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
  fetchDataGovVarietyMandiPrices,
  fetchMandiPricesWithFallback,
} from "../agent/lib/market/index.ts";
import { executeGetMandiPrices } from "../agent/tools/get_mandi_prices.ts";

// MOCK DATA.GOV.IN PAYLOADS FOR M1.6 OFFLINE TESTS — NO LIVE NETWORK CALLS
function makePrimaryResponse(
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
      updated_date: "2026-12-12T03:15:00Z",
      records,
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function makeSecondaryResponse(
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
      updated_date: "2026-12-11T23:31:55Z",
      records,
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("Phase M1.6: Historical Mandi Fallback & Multi-Source Orchestrator", () => {
  // 2026-12-12 09:15 IST -> T-1 = 11/12/2026, T-2 = 10/12/2026, T-3 = 09/12/2026
  const now = new Date("2026-12-12T03:45:00Z");
  const fakeEnv = { DATA_GOV_IN_API_KEY: "M16_SECRET_KEY_DO_NOT_LEAK" };

  it("1. returns primary immediately when primary has records; secondary is never called", async () => {
    let secondaryCalls = 0;
    const res = await fetchMandiPricesWithFallback(
      { state: "Maharashtra", commodity: "Onion" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () =>
          makePrimaryResponse([
            {
              state: "Maharashtra",
              district: "Nashik",
              market: "Lasalgaon",
              commodity: "Onion",
              variety: "Red",
              grade: "FAQ",
              arrival_date: "12/12/2026",
              min_price: "1800",
              max_price: "2400",
              modal_price: "2100",
            },
          ]),
        secondaryFetchImpl: async () => {
          secondaryCalls++;
          return makeSecondaryResponse([]);
        },
      },
    );

    assert.equal(secondaryCalls, 0);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.fallback.fallbackUsed, false);
      assert.equal(res.fallback.sourceResourceId, DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID);
      assert.equal(res.records.length, 1);
    }
  });

  it("2. falls back to T-1 when primary is empty and stops at T-1", async () => {
    const requestedSecondaryDates: string[] = [];
    const res = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra", district: "Pune" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async (url) => {
          const u = new URL(String(url));
          // Verify only verified secondary filters are sent (no District or Market)
          assert.equal(u.searchParams.get("filters[State]"), "Maharashtra");
          assert.equal(u.searchParams.get("filters[Commodity]"), "Tomato");
          assert.equal(u.searchParams.has("filters[District]"), false);
          assert.equal(u.searchParams.has("filters[Market]"), false);
          const dateParam = u.searchParams.get("filters[Arrival_Date]") ?? "";
          requestedSecondaryDates.push(dateParam);
          return makeSecondaryResponse([
            {
              State: "Maharashtra",
              District: "Pune",
              Market: "Pune(Pimpri) ",
              Commodity: "Tomato",
              Variety: "Hybrid",
              Grade: "FAQ",
              Arrival_Date: "11/12/2026",
              Min_Price: 1000,
              Max_Price: 1600,
              Modal_Price: 1300,
            },
          ]);
        },
      },
    );

    assert.deepEqual(requestedSecondaryDates, ["11/12/2026"]);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.intelligence.latestReportingDate, "2026-12-11");
      assert.equal(res.intelligence.summary.averageModalInrPerKg, 13);
      assert.equal(res.intelligence.dataQuality.fallbackUsed, true);
      assert.equal(
        res.intelligence.dataQuality.sourceResourceId,
        DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
      );
      assert.deepEqual(res.intelligence.dataQuality.fallbackAttemptedDates, [
        "2026-12-11",
      ]);
      assert.equal(res.intelligence.dataQuality.selectedFallbackDate, "2026-12-11");
      assert.equal(
        res.intelligence.dataQuality.providerUpdatedAt,
        "2026-12-11T23:31:55Z",
      );
      assert.equal(
        res.intelligence.dataQuality.retrievedAt,
        now.toISOString(),
      );
    }
  });

  it("3. tries T-2 when T-1 is empty and stops at T-2", async () => {
    const requestedSecondaryDates: string[] = [];
    const res = await fetchMandiPricesWithFallback(
      { state: "Maharashtra", commodity: "Onion" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async (url) => {
          const dateParam =
            new URL(String(url)).searchParams.get("filters[Arrival_Date]") ?? "";
          requestedSecondaryDates.push(dateParam);
          if (dateParam === "10/12/2026") {
            return makeSecondaryResponse([
              {
                State: "Maharashtra",
                District: "Nashik",
                Market: "Lasalgaon",
                Commodity: "Onion",
                Variety: "Red",
                Grade: "FAQ",
                Arrival_Date: "10/12/2026",
                Min_Price: 1500,
                Max_Price: 2100,
                Modal_Price: 1800,
              },
            ]);
          }
          return makeSecondaryResponse([]);
        },
      },
    );

    assert.deepEqual(requestedSecondaryDates, ["11/12/2026", "10/12/2026"]);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.fallback.fallbackUsed, true);
      assert.equal(res.fallback.selectedFallbackDate, "2026-12-10");
      assert.deepEqual(res.fallback.fallbackAttemptedDates, [
        "2026-12-11",
        "2026-12-10",
      ]);
      assert.equal(res.records[0]?.arrivalDate, "2026-12-10");
      assert.equal(res.records[0]?.modalPriceInrPerKg, 18);
    }
  });

  it("4. tries T-3 when T-1 and T-2 are empty", async () => {
    const requestedSecondaryDates: string[] = [];
    const res = await fetchMandiPricesWithFallback(
      { state: "Bihar", commodity: "Wheat" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async (url) => {
          const dateParam =
            new URL(String(url)).searchParams.get("filters[Arrival_Date]") ?? "";
          requestedSecondaryDates.push(dateParam);
          if (dateParam === "09/12/2026") {
            return makeSecondaryResponse([
              {
                State: "Bihar",
                District: "Patna",
                Market: "Patna",
                Commodity: "Wheat",
                Variety: "Dara",
                Grade: "FAQ",
                Arrival_Date: "09/12/2026",
                Min_Price: 2300,
                Max_Price: 2600,
                Modal_Price: 2450,
              },
            ]);
          }
          return makeSecondaryResponse([]);
        },
      },
    );

    assert.deepEqual(requestedSecondaryDates, [
      "11/12/2026",
      "10/12/2026",
      "09/12/2026",
    ]);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.fallback.selectedFallbackDate, "2026-12-09");
      assert.equal(res.records[0]?.modalPriceInrPerKg, 24.5);
    }
  });

  it("5. returns truthful empty result when primary and T-1..T-3 are all empty", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Rice", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async () => makeSecondaryResponse([]),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.intelligence.validRecordsCount, 0);
      assert.equal(res.intelligence.summary.averageModalInrPerKg, null);
      assert.equal(res.intelligence.dataQuality.fallbackUsed, true);
      assert.equal(res.intelligence.dataQuality.selectedFallbackDate, null);
      assert.deepEqual(res.intelligence.dataQuality.fallbackAttemptedDates, [
        "2026-12-11",
        "2026-12-10",
        "2026-12-09",
      ]);
      assert.ok(
        res.intelligence.signals.some((s) => s.id === "NO_MATCHING_RECORDS"),
      );
    }
  });

  it("6–8. never falls back on primary auth error, timeout, or malformed JSON", async () => {
    let secondaryCalls = 0;
    const secondaryFetch: typeof fetch = async () => {
      secondaryCalls++;
      return makeSecondaryResponse([]);
    };

    const authErr = await fetchMandiPricesWithFallback(
      { state: "Maharashtra", commodity: "Onion" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => new Response("Unauthorized", { status: 401 }),
        secondaryFetchImpl: secondaryFetch,
      },
    );
    assert.equal(authErr.ok, false);
    if (!authErr.ok) assert.equal(authErr.error.code, "AUTH_ERROR");

    const timeoutErr = await fetchMandiPricesWithFallback(
      { state: "Maharashtra", commodity: "Onion" },
      {
        now,
        env: fakeEnv,
        timeoutMs: 10,
        primaryFetchImpl: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
        secondaryFetchImpl: secondaryFetch,
      },
    );
    assert.equal(timeoutErr.ok, false);
    if (!timeoutErr.ok) assert.equal(timeoutErr.error.code, "TIMEOUT");

    const badJson = await fetchMandiPricesWithFallback(
      { state: "Maharashtra", commodity: "Onion" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => new Response("{bad", { status: 200 }),
        secondaryFetchImpl: secondaryFetch,
      },
    );
    assert.equal(badJson.ok, false);
    if (!badJson.ok) assert.equal(badJson.error.code, "INVALID_JSON");

    assert.equal(secondaryCalls, 0);
  });

  it("9. never silently falls back when primary returns records that are all rejected", async () => {
    let secondaryCalls = 0;
    const res = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () =>
          makePrimaryResponse([
            {
              state: "Maharashtra",
              district: "Pune",
              market: "Pune",
              commodity: "Tomato",
              variety: "Hybrid",
              grade: "FAQ",
              arrival_date: "31/02/2026", // impossible date -> rejected
              min_price: "1000",
              max_price: "1500",
              modal_price: "1200",
            },
          ]),
        secondaryFetchImpl: async () => {
          secondaryCalls++;
          return makeSecondaryResponse([]);
        },
      },
    );

    assert.equal(secondaryCalls, 0);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.intelligence.dataQuality.fallbackUsed, false);
      assert.equal(res.intelligence.dataQuality.rejectedRecordCount, 1);
      assert.ok(res.intelligence.dataQuality.rejectedReasonSummary.length > 0);
    }
  });

  it("10–14. preserves missing modal price, rejects unbounded secondary queries, and handles duplicates/conflicts without cross-date mixing", async () => {
    // Rejects missing/invalid Arrival_Date before network call (never unbounded)
    let called = false;
    const invalidDate = await fetchDataGovVarietyMandiPrices(
      { state: "Maharashtra", commodity: "Onion", arrivalDateDdmmyyyy: "" },
      {
        env: fakeEnv,
        fetchImpl: async () => {
          called = true;
          return makeSecondaryResponse([]);
        },
      },
    );
    assert.equal(called, false);
    assert.equal(invalidDate.ok, false);
    if (!invalidDate.ok) assert.equal(invalidDate.error.code, "INVALID_INPUT");

    // Preserves record with missing Modal_Price + deduplicates exact dupes + keeps conflicts
    const res = await executeGetMandiPrices(
      { commodity: "Onion", state: "Maharashtra" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async () =>
          makeSecondaryResponse([
            {
              State: "Maharashtra",
              District: "Nashik",
              Market: "Lasalgaon",
              Commodity: "Onion",
              Variety: "Red",
              Grade: "FAQ",
              Arrival_Date: "11/12/2026",
              Min_Price: 1500,
              Max_Price: 2100,
              Modal_Price: null, // valid record, excluded from modal ranking
            },
            {
              State: "Maharashtra",
              District: "Pune",
              Market: "Pune",
              Commodity: "Onion",
              Variety: "Red",
              Grade: "FAQ",
              Arrival_Date: "11/12/2026",
              Min_Price: 1700,
              Max_Price: 2300,
              Modal_Price: 2000,
            },
            {
              State: "Maharashtra",
              District: "Pune",
              Market: "Pune",
              Commodity: "Onion",
              Variety: "Red",
              Grade: "FAQ",
              Arrival_Date: "11/12/2026",
              Min_Price: 1700,
              Max_Price: 2300,
              Modal_Price: 2000, // exact duplicate
            },
          ]),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.intelligence.validRecordsCount, 2);
      assert.equal(res.intelligence.dataQuality.exactDuplicateCount, 1);
      assert.equal(res.intelligence.ranking.length, 1);
      assert.equal(res.intelligence.ranking[0]?.modalPriceInrPerKg, 20);
      assert.deepEqual(res.intelligence.distinctReportingDates, ["2026-12-11"]);
    }
  });

  it("15. preserves API credential secrecy when secondary fallback fails", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async () =>
          new Response("upstream error", { status: 500 }),
      },
    );

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.errorCode, "HTTP_ERROR");
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes("M16_SECRET_KEY_DO_NOT_LEAK"), false);
      assert.equal(serialized.includes("api-key"), false);
    }
  });
});
