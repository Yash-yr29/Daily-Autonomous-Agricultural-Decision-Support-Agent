import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeAdvisorStatus } from "../agent/tools/advisor_status.ts";
import { executeGetMandiPrices } from "../agent/tools/get_mandi_prices.ts";

// MOCK DATA.GOV.IN PAYLOADS FOR OFFLINE TOOL TESTS — NO LIVE NETWORK CALLS
function makeDataGovResponse(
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

describe("Phase M1.4: get_mandi_prices Eve Tool & advisor_status", () => {
  const now = new Date("2026-12-11T04:00:00Z"); // 2026-12-11 09:30 IST
  const fakeEnv = { DATA_GOV_IN_API_KEY: "TEST_SECRET_KEY_123" };

  it("handles Tomato and Onion requests, converts INR/kg, applies local filters, and omits raw records", async () => {
    let capturedUrl = "";
    const resTomato = await executeGetMandiPrices(
      {
        commodity: "tomatoes",
        state: "Maharashtra",
        variety: "Hybrid",
        grade: "FAQ",
        arrivalDate: "2026-12-11",
      },
      {
        now,
        env: fakeEnv,
        fetchImpl: async (input) => {
          capturedUrl = String(input);
          return makeDataGovResponse([
            {
              state: "Maharashtra",
              district: "Nashik",
              market: "Pimpalgaon ",
              commodity: "Tomato",
              variety: "Hybrid",
              grade: "FAQ",
              arrival_date: "11/12/2026",
              min_price: "1800",
              max_price: "2400",
              modal_price: "2100",
            },
            {
              state: "Maharashtra",
              district: "Pune",
              market: "Pune",
              commodity: "Tomato",
              variety: "Local",
              grade: "FAQ",
              arrival_date: "11/12/2026",
              min_price: "1500",
              max_price: "2000",
              modal_price: "1700",
            },
          ]);
        },
      },
    );

    // Must not send unverified variety/grade/arrivalDate filters to data.gov.in
    const parsedUrl = new URL(capturedUrl);
    assert.equal(parsedUrl.searchParams.get("filters[commodity]"), "Tomato");
    assert.equal(parsedUrl.searchParams.get("filters[state]"), "Maharashtra");
    assert.equal(parsedUrl.searchParams.has("filters[variety]"), false);
    assert.equal(parsedUrl.searchParams.has("filters[grade]"), false);
    assert.equal(parsedUrl.searchParams.has("filters[arrival_date]"), false);

    assert.equal(resTomato.ok, true);
    if (resTomato.ok) {
      assert.equal("records" in resTomato.intelligence, false);
      assert.equal(resTomato.intelligence.validRecordsCount, 1);
      assert.equal(resTomato.intelligence.isDirectlyComparable, true);
      assert.equal(resTomato.intelligence.summary.averageModalInrPerKg, 21);
      assert.equal(resTomato.intelligence.dataQuality.freshness, "fresh");
      assert.match(resTomato.intelligence.disclaimer, /not a guaranteed selling price/i);
      assert.ok(resTomato.intelligence.attribution.includes("data.gov.in"));
    }

    const resOnion = await executeGetMandiPrices(
      { commodity: "Onion", state: "maharashtra" },
      {
        now,
        env: fakeEnv,
        fetchImpl: async () =>
          makeDataGovResponse([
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
          ]),
      },
    );

    assert.equal(resOnion.ok, true);
    if (resOnion.ok) {
      assert.equal(resOnion.intelligence.summary.averageModalInrPerKg, 19);
      assert.equal(resOnion.intelligence.ranking[0]?.market, "Lasalgaon");
    }

    const resWheatBihar = await executeGetMandiPrices(
      { commodity: "wheat", state: "bihar" },
      {
        now,
        env: fakeEnv,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          assert.equal(url.searchParams.get("filters[commodity]"), "Wheat");
          assert.equal(url.searchParams.get("filters[state]"), "Bihar");
          return makeDataGovResponse([
            {
              state: "Bihar",
              district: "Patna",
              market: "Patna",
              commodity: "Wheat",
              variety: "Dara",
              grade: "FAQ",
              arrival_date: "11/12/2026",
              min_price: "2400",
              max_price: "2700",
              modal_price: "2550",
            },
          ]);
        },
      },
    );

    assert.equal(resWheatBihar.ok, true);
    if (resWheatBihar.ok) {
      assert.equal(resWheatBihar.intelligence.summary.averageModalInrPerKg, 25.5);
      assert.equal(resWheatBihar.intelligence.ranking[0]?.state, "Bihar");
    }

    const resRiceBihar = await executeGetMandiPrices(
      { commodity: "Rice", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        fetchImpl: async () =>
          makeDataGovResponse([
            {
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
          ]),
      },
    );

    assert.equal(resRiceBihar.ok, true);
    if (resRiceBihar.ok) {
      assert.equal(resRiceBihar.intelligence.summary.averageModalInrPerKg, 32);
      assert.equal(resRiceBihar.intelligence.ranking[0]?.market, "Sasaram");
    }

    const resDhanBihar = await executeGetMandiPrices(
      { commodity: "dhan", state: "Bihar" },
      {
        now,
        env: fakeEnv,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          assert.equal(
            url.searchParams.get("filters[commodity]"),
            "Paddy(Common)",
          );
          return makeDataGovResponse([
            {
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
          ]);
        },
      },
    );

    assert.equal(resDhanBihar.ok, true);
    if (resDhanBihar.ok) {
      assert.equal(resDhanBihar.intelligence.summary.averageModalInrPerKg, 22);
      assert.equal(
        resDhanBihar.intelligence.ranking[0]?.commodity,
        "paddy(common)",
      );
    }
  });

  it("rejects missing, invalid commodity, unsupported state, and bad arrivalDate before network calls", async () => {
    let called = false;
    const mockFetch: typeof fetch = async () => {
      called = true;
      return makeDataGovResponse([]);
    };

    const missingCrop = await executeGetMandiPrices(
      { state: "Maharashtra" },
      { env: fakeEnv, fetchImpl: mockFetch },
    );
    assert.equal(missingCrop.ok, false);
    if (!missingCrop.ok) assert.equal(missingCrop.errorCode, "MISSING_COMMODITY");

    const badCrop = await executeGetMandiPrices(
      { commodity: "Sugarcane", state: "Maharashtra" },
      { env: fakeEnv, fetchImpl: mockFetch },
    );
    assert.equal(badCrop.ok, false);
    if (!badCrop.ok) assert.equal(badCrop.errorCode, "UNSUPPORTED_COMMODITY");

    const missingState = await executeGetMandiPrices(
      { commodity: "Tomato" },
      { env: fakeEnv, fetchImpl: mockFetch },
    );
    assert.equal(missingState.ok, false);
    if (!missingState.ok) assert.equal(missingState.errorCode, "MISSING_STATE");

    const badState = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Karnataka" },
      { env: fakeEnv, fetchImpl: mockFetch },
    );
    assert.equal(badState.ok, false);
    if (!badState.ok) assert.equal(badState.errorCode, "UNSUPPORTED_STATE");

    const badDate = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra", arrivalDate: "11/12/2026" },
      { env: fakeEnv, fetchImpl: mockFetch },
    );
    assert.equal(badDate.ok, false);
    if (!badDate.ok) assert.equal(badDate.errorCode, "INVALID_INPUT");

    assert.equal(called, false);
  });

  it("returns MISSING_API_KEY without calling fetch", async () => {
    let called = false;
    const res = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra" },
      {
        env: {},
        fetchImpl: async () => {
          called = true;
          return makeDataGovResponse([]);
        },
      },
    );

    assert.equal(called, false);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.errorCode, "MISSING_API_KEY");
    }
  });

  it("handles provider timeout and HTTP errors safely without leaking API key or URL", async () => {
    const timeoutRes = await executeGetMandiPrices(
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

    assert.equal(timeoutRes.ok, false);
    if (!timeoutRes.ok) {
      assert.equal(timeoutRes.errorCode, "TIMEOUT");
      assert.equal(JSON.stringify(timeoutRes).includes("TEST_SECRET_KEY_123"), false);
      assert.equal(JSON.stringify(timeoutRes).includes("api-key"), false);
    }

    const httpRes = await executeGetMandiPrices(
      { commodity: "Onion", state: "Maharashtra" },
      {
        env: fakeEnv,
        fetchImpl: async () =>
          new Response("upstream secret failure", { status: 500 }),
      },
    );

    assert.equal(httpRes.ok, false);
    if (!httpRes.ok) {
      assert.equal(httpRes.errorCode, "HTTP_ERROR");
      assert.equal(JSON.stringify(httpRes).includes("TEST_SECRET_KEY_123"), false);
      assert.equal(JSON.stringify(httpRes).includes("upstream secret failure"), false);
    }
  });

  it("handles empty results cleanly without fabricating prices", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra" },
      {
        now,
        env: fakeEnv,
        fetchImpl: async () => makeDataGovResponse([]),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.intelligence.validRecordsCount, 0);
      assert.equal(res.intelligence.summary.averageModalInrPerKg, null);
      assert.ok(
        res.intelligence.signals.some((s) => s.id === "NO_MATCHING_RECORDS"),
      );
    }
  });

  it("preserves partial-fetch metadata, non-comparable groups, and stale data warnings", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Onion", state: "Maharashtra" },
      {
        now,
        env: fakeEnv,
        maxRecords: 2,
        fetchImpl: async () =>
          makeDataGovResponse(
            [
              {
                state: "Maharashtra",
                district: "Nashik",
                market: "Lasalgaon",
                commodity: "Onion",
                variety: "Red",
                grade: "FAQ",
                arrival_date: "05/12/2026", // 6 days old -> stale
                min_price: "1500",
                max_price: "2100",
                modal_price: "1800",
              },
              {
                state: "Maharashtra",
                district: "Pune",
                market: "Pune",
                commodity: "Onion",
                variety: "White",
                grade: "FAQ",
                arrival_date: "05/12/2026",
                min_price: "1700",
                max_price: "2300",
                modal_price: "2000",
              },
            ],
            { total: 10, count: 2 },
          ),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.intelligence.dataQuality.isPartial, true);
      assert.equal(res.intelligence.dataQuality.partialReason, "RECORD_LIMIT_REACHED");
      assert.equal(res.intelligence.dataQuality.freshness, "stale");
      assert.equal(res.intelligence.isDirectlyComparable, false);
      assert.equal(res.intelligence.summary.averageModalInrPerKg, null);
      assert.deepEqual(res.intelligence.ranking, []);
      assert.ok(
        res.intelligence.signals.some((s) => s.id === "PARTIAL_PROVIDER_FETCH"),
      );
      assert.ok(
        res.intelligence.signals.some((s) => s.id === "STALE_MARKET_DATA"),
      );
      assert.ok(
        res.intelligence.signals.some((s) => s.id === "MULTIPLE_COMPARISON_GROUPS"),
      );
    }
  });

  it("preserves rejected-record summaries and conflicts concisely without raw records or selling recommendations", async () => {
    const res = await executeGetMandiPrices(
      { commodity: "Tomato", state: "Maharashtra" },
      {
        now,
        env: fakeEnv,
        fetchImpl: async () =>
          makeDataGovResponse([
            {
              state: "Maharashtra",
              district: "Nashik",
              market: "Pimpalgaon",
              commodity: "Tomato",
              variety: "Hybrid",
              grade: "FAQ",
              arrival_date: "11/12/2026",
              min_price: "1800",
              max_price: "2200",
              modal_price: "2000",
            },
            {
              state: "Maharashtra",
              district: "Nashik",
              market: "Pimpalgaon",
              commodity: "Tomato",
              variety: "Hybrid",
              grade: "FAQ",
              arrival_date: "11/12/2026",
              min_price: "1900",
              max_price: "2500",
              modal_price: "2300", // conflict on same key
            },
            {
              state: "Maharashtra",
              district: "Pune",
              market: "Pune",
              commodity: "Tomato",
              variety: "Hybrid",
              grade: "FAQ",
              arrival_date: "11/12/2026",
              min_price: "-100", // invalid negative price -> rejected
              max_price: "2000",
              modal_price: "1800",
            },
          ]),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.intelligence.dataQuality.rejectedRecordCount, 1);
      assert.ok(res.intelligence.dataQuality.rejectedReasonSummary.length > 0);
      assert.equal(res.intelligence.dataQuality.conflictCount, 1);
      assert.equal(res.intelligence.conflicts.length, 1);
      assert.equal("records" in res.intelligence.conflicts[0]!, false);
      assert.ok(
        res.intelligence.signals.some((s) => s.id === "CONFLICTING_MARKET_RECORDS"),
      );
      const allText = [
        ...res.intelligence.insights,
        res.intelligence.disclaimer,
      ].join(" ");
      assert.equal(/you should sell|guaranteed profit|transport cost is/i.test(allText), false);
    }
  });

  it("reports mandi provider configuration in advisor_status without making network calls", async () => {
    const configured = await executeAdvisorStatus(
      { includeDataSources: true },
      { env: fakeEnv },
    );
    assert.equal(configured.status, "ready");
    assert.equal(
      configured.dataSources?.markets,
      "data_gov_in_configured (reachability_unverified)",
    );

    const unconfigured = await executeAdvisorStatus(
      { includeDataSources: true },
      { env: {} },
    );
    assert.equal(unconfigured.status, "ready");
    assert.equal(unconfigured.dataSources?.markets, "not_configured");
  });
});
