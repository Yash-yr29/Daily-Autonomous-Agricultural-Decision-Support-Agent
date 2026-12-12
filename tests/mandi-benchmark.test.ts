import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
  getNeighbouringStates,
} from "../agent/lib/market/index.ts";
import { executeGetMandiPrices } from "../agent/tools/get_mandi_prices.ts";

// MOCK DATA.GOV.IN PAYLOADS FOR M1.7 BENCHMARK TESTS — NO LIVE NETWORK CALLS
function makePrimaryResponse(records: Array<Record<string, unknown>>) {
  return new Response(
    JSON.stringify({
      status: "ok",
      total: records.length,
      count: records.length,
      limit: "100",
      offset: "0",
      updated_date: "2026-12-12T03:15:00Z",
      records,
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

describe("Phase M1.7: Regional & National Mandi Price Benchmark", () => {
  const now = new Date("2026-12-12T03:45:00Z"); // 09:15 IST
  const fakeEnv = { DATA_GOV_IN_API_KEY: "M17_SECRET_KEY_DO_NOT_LEAK" };

  it("1. does not run benchmark lookup when local data is available", async () => {
    let secondaryCalls = 0;
    const res = await executeGetMandiPrices(
      { commodity: "Onion", state: "Maharashtra" },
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
      assert.equal(res.benchmark.localDataAvailable, true);
      assert.equal(res.benchmark.benchmarkAvailable, false);
      assert.equal(res.benchmark.benchmarkType, null);
    }
  });

  it("2 & 14. finds neighbouring-state benchmark when local data is absent and never presents it as local data", async () => {
    assert.deepEqual(getNeighbouringStates("Bihar"), [
      "Uttar Pradesh",
      "Jharkhand",
      "West Bengal",
    ]);

    const res = await executeGetMandiPrices(
      { commodity: "Wheat", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async (url) => {
          const u = new URL(String(url));
          const state = u.searchParams.get("filters[State]");
          const date = u.searchParams.get("filters[Arrival_Date]");
          if (state === "Uttar Pradesh" && date === "11/12/2026") {
            return makeSecondaryResponse([
              {
                State: "Uttar Pradesh",
                District: "Varanasi",
                Market: "Varanasi APMC",
                Commodity: "Wheat",
                Variety: "Dara",
                Grade: "FAQ",
                Arrival_Date: "11/12/2026",
                Min_Price: 2400,
                Max_Price: 2600,
                Modal_Price: 2500,
              },
            ]);
          }
          return makeSecondaryResponse([]);
        },
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.intelligence.validRecordsCount, 0);
      assert.equal(res.benchmark.localDataAvailable, false);
      assert.equal(res.benchmark.benchmarkAvailable, true);
      assert.equal(res.benchmark.benchmarkType, "neighbouring_state");
      assert.deepEqual(res.benchmark.benchmarkStates, ["Uttar Pradesh"]);
      assert.deepEqual(res.benchmark.benchmarkReportingDates, ["2026-12-11"]);
      assert.equal(
        res.benchmark.benchmarkSourceResourceId,
        DATA_GOV_IN_VARIETY_MANDI_RESOURCE_ID,
      );
      assert.equal(res.benchmark.benchmarkRecords[0]?.modalPriceInrPerKg, 25);
      assert.equal(res.benchmark.benchmarkRecords[0]?.unit, "INR/kg");
      assert.match(
        res.benchmark.benchmarkDisclaimer ?? "",
        /external-state reference/i,
      );
    }
  });

  it("3. falls back to national benchmark when neighbouring states have no data", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Wheat", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async (url) => {
          const u = new URL(String(url));
          const state = u.searchParams.get("filters[State]");
          const date = u.searchParams.get("filters[Arrival_Date]");
          if (!state && date === "11/12/2026") {
            return makeSecondaryResponse([
              {
                State: "Madhya Pradesh",
                District: "Sehore",
                Market: "Sehore APMC",
                Commodity: "Wheat",
                Variety: "Sharbati",
                Grade: "FAQ",
                Arrival_Date: "11/12/2026",
                Min_Price: 2700,
                Max_Price: 3100,
                Modal_Price: 2900,
              },
            ]);
          }
          return makeSecondaryResponse([]);
        },
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.benchmark.localDataAvailable, false);
      assert.equal(res.benchmark.benchmarkAvailable, true);
      assert.equal(res.benchmark.benchmarkType, "national");
      assert.deepEqual(res.benchmark.benchmarkStates, ["Madhya Pradesh"]);
      assert.equal(res.benchmark.benchmarkRecords[0]?.modalPriceInrPerKg, 29);
    }
  });

  it("4. returns truthful no-data result when no local or benchmark data exists anywhere", async () => {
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
      assert.equal(res.benchmark.localDataAvailable, false);
      assert.equal(res.benchmark.benchmarkAvailable, false);
      assert.equal(res.benchmark.benchmarkType, null);
      assert.deepEqual(res.benchmark.benchmarkRecords, []);
      assert.ok(res.benchmark.benchmarkAttemptedStates.includes("Uttar Pradesh"));
      assert.deepEqual(res.benchmark.benchmarkAttemptedDates, [
        "2026-12-11",
        "2026-12-10",
        "2026-12-09",
      ]);
    }
  });

  it("5–8. enforces strict comparability across dates, varieties/grades, missing modal price, and duplicates/conflicts", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Wheat", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async (url) => {
          const u = new URL(String(url));
          const state = u.searchParams.get("filters[State]");
          const date = u.searchParams.get("filters[Arrival_Date]");
          // T-1 empty; T-2 has mixed varieties & missing modal price & duplicate
          if (state === "Uttar Pradesh" && date === "10/12/2026") {
            return makeSecondaryResponse([
              {
                State: "Uttar Pradesh",
                District: "Varanasi",
                Market: "Varanasi APMC",
                Commodity: "Wheat",
                Variety: "Dara",
                Grade: "FAQ",
                Arrival_Date: "10/12/2026",
                Min_Price: 2400,
                Max_Price: 2600,
                Modal_Price: null, // missing modal price preserved as null
              },
              {
                State: "Uttar Pradesh",
                District: "Lucknow",
                Market: "Lucknow APMC",
                Commodity: "Wheat",
                Variety: "Local",
                Grade: "FAQ",
                Arrival_Date: "10/12/2026",
                Min_Price: 2300,
                Max_Price: 2500,
                Modal_Price: 2400,
              },
              {
                State: "Uttar Pradesh",
                District: "Lucknow",
                Market: "Lucknow APMC",
                Commodity: "Wheat",
                Variety: "Local",
                Grade: "FAQ",
                Arrival_Date: "10/12/2026",
                Min_Price: 2300,
                Max_Price: 2500,
                Modal_Price: 2400, // exact duplicate
              },
            ]);
          }
          if (state === "West Bengal" && date === "10/12/2026") {
            return makeSecondaryResponse([
              {
                State: "West Bengal",
                District: "Bankura",
                Market: "Bankura APMC",
                Commodity: "Wheat",
                Variety: "Sonalika",
                Grade: "FAQ",
                Arrival_Date: "10/12/2026",
                Min_Price: 2500,
                Max_Price: 2700,
                Modal_Price: 2600,
              },
            ]);
          }
          return makeSecondaryResponse([]);
        },
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.benchmark.benchmarkReportingDates, ["2026-12-10"]);
      // Deduplicated to 3 records (1 missing modal + 1 Lucknow + 1 Bankura)
      assert.equal(res.benchmark.benchmarkRecords.length, 3);
      assert.equal(res.benchmark.benchmarkRecords[0]?.modalPriceInrPerKg, null);
      // Different varieties ("Local" vs "Sonalika") -> not directly comparable -> null average
      assert.equal(res.benchmark.benchmarkIsDirectlyComparable, false);
      assert.equal(res.benchmark.benchmarkAverageModalInrPerKg, null);
    }
  });

  it("9 & 13. handles benchmark API failure/timeout safely without leaking secrets", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Wheat", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        timeoutMs: 10,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async (url, init) => {
          const u = new URL(String(url));
          if (u.searchParams.get("filters[State]") === "Uttar Pradesh") {
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              });
            });
          }
          return makeSecondaryResponse([]);
        },
      },
    );

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.errorCode, "TIMEOUT");
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes("M17_SECRET_KEY_DO_NOT_LEAK"), false);
      assert.equal(serialized.includes("api-key"), false);
    }
  });

  it("10. respects bounded pagination limits on benchmark fetches", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Wheat", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        maxRecords: 1,
        pageSize: 1,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async (url) => {
          const u = new URL(String(url));
          if (
            u.searchParams.get("filters[State]") === "Uttar Pradesh" &&
            u.searchParams.get("filters[Arrival_Date]") === "11/12/2026"
          ) {
            return makeSecondaryResponse(
              [
                {
                  State: "Uttar Pradesh",
                  District: "Varanasi",
                  Market: "Varanasi APMC",
                  Commodity: "Wheat",
                  Variety: "Dara",
                  Grade: "FAQ",
                  Arrival_Date: "11/12/2026",
                  Min_Price: 2400,
                  Max_Price: 2600,
                  Modal_Price: 2500,
                },
              ],
              { total: 50, count: 1 },
            );
          }
          return makeSecondaryResponse([]);
        },
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.benchmark.benchmarkRecords.length, 1);
    }
  });

  it("11 & 12. supports all Paddy (Dhan) aliases and keeps Rice strictly separate", async () => {
    const paddyAliases = [
      { input: "Paddy", expectedFilter: "Paddy(Common)" },
      { input: "Dhan", expectedFilter: "Paddy(Common)" },
      { input: "Paddy (Dhan)", expectedFilter: "Paddy(Common)" },
      { input: "Paddy(Common)", expectedFilter: "Paddy(Common)" },
      { input: "Paddy(Dhan)(Common)", expectedFilter: "Paddy(Dhan)(Common)" },
    ];

    for (const alias of paddyAliases) {
      let seenSecondaryFilter = "";
      const res = await executeGetMandiPrices(
        { commodity: alias.input, state: "Bihar" },
        {
          now,
          env: fakeEnv,
          primaryFetchImpl: async () => makePrimaryResponse([]),
          secondaryFetchImpl: async (url) => {
            const u = new URL(String(url));
            seenSecondaryFilter = u.searchParams.get("filters[Commodity]") ?? "";
            if (
              u.searchParams.get("filters[State]") === "West Bengal" &&
              u.searchParams.get("filters[Arrival_Date]") === "11/12/2026"
            ) {
              return makeSecondaryResponse([
                {
                  State: "West Bengal",
                  District: "Bardhaman",
                  Market: "Bardhaman APMC",
                  Commodity: seenSecondaryFilter,
                  Variety: "Common",
                  Grade: "FAQ",
                  Arrival_Date: "11/12/2026",
                  Min_Price: 2100,
                  Max_Price: 2300,
                  Modal_Price: 2200,
                },
              ]);
            }
            return makeSecondaryResponse([]);
          },
        },
      );
      assert.equal(seenSecondaryFilter, alias.expectedFilter);
      assert.equal(res.ok, true);
    }

    // Rice stays strictly "Rice"
    let riceFilter = "";
    await executeGetMandiPrices(
      { commodity: "Rice", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        primaryFetchImpl: async () => makePrimaryResponse([]),
        secondaryFetchImpl: async (url) => {
          riceFilter =
            new URL(String(url)).searchParams.get("filters[Commodity]") ?? "";
          return makeSecondaryResponse([]);
        },
      },
    );
    assert.equal(riceFilter, "Rice");
  });
});
