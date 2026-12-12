import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID,
  fetchDataGovMandiPrices,
} from "../agent/lib/market/index.ts";

// MOCK DATA.GOV.IN RESPONSES FOR OFFLINE PROVIDER TESTS — NO LIVE API CALLS
const MOCK_KEY = "mock-secret-data-gov-key-12345";
const MOCK_NOW = new Date("2026-12-11T12:00:00.000Z");

function makeRawRow(overrides: Record<string, unknown> = {}) {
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

describe("Phase M1.2: data.gov.in Mandi Provider Adapter", () => {
  it("fetches, normalizes, and preserves updated_date separately from arrivalDate and retrievedAt", async () => {
    let seenUrl = "";
    const res = await fetchDataGovMandiPrices(
      { state: "Maharashtra", commodity: "onion" },
      {
        apiKey: MOCK_KEY,
        now: MOCK_NOW,
        fetchImpl: async (url) => {
          seenUrl = String(url);
          return new Response(
            JSON.stringify({
              status: "ok",
              message: "Resource lists",
              total: 1,
              count: 1,
              limit: "100",
              offset: "0",
              updated_date: "2026-12-11T17:00:46Z",
              records: [makeRawRow()],
            }),
            { status: 200 },
          );
        },
      },
    );

    assert.equal(res.ok, true);
    assert.ok(seenUrl.includes("filters%5Bstate%5D=Maharashtra"));
    assert.ok(seenUrl.includes("filters%5Bcommodity%5D=Onion"));
    if (res.ok) {
      assert.equal(res.records.length, 1);
      assert.equal(res.records[0].market, "Lasalgaon(Niphad)");
      assert.equal(res.records[0].modalPriceInrPerKg, 21);
      assert.equal(res.records[0].arrivalDate, "2026-12-11");
      assert.equal(res.records[0].retrievedAt, MOCK_NOW.toISOString());
      assert.equal(res.records[0].providerUpdatedAt, "2026-12-11T17:00:46Z");
      assert.equal(res.metadata.isPartial, false);
      assert.equal(res.metadata.resourceId, DATA_GOV_IN_CURRENT_MANDI_RESOURCE_ID);
    }
  });

  it("returns MISSING_API_KEY without calling fetch", async () => {
    let called = false;
    const res = await fetchDataGovMandiPrices(
      { state: "Maharashtra", commodity: "Tomato" },
      {
        env: {},
        fetchImpl: async () => {
          called = true;
          return new Response("{}");
        },
      },
    );
    assert.equal(called, false);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "MISSING_API_KEY");
  });

  it("maps HTTP 400, 401, 403, 429, and 500 without leaking API key or URL", async () => {
    const cases: Array<[number, string]> = [
      [400, "HTTP_ERROR"],
      [401, "AUTH_ERROR"],
      [403, "AUTH_ERROR"],
      [429, "RATE_LIMITED"],
      [500, "HTTP_ERROR"],
    ];

    for (const [status, expectedCode] of cases) {
      const res = await fetchDataGovMandiPrices(
        { state: "Maharashtra", commodity: "Tomato" },
        {
          apiKey: MOCK_KEY,
          fetchImpl: async () => new Response(`secret=${MOCK_KEY}`, { status }),
        },
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.code, expectedCode);
        assert.equal(res.error.diagnostics?.httpStatus, status);
        assert.equal(JSON.stringify(res).includes(MOCK_KEY), false);
        assert.equal(JSON.stringify(res).includes("api-key"), false);
      }
    }
  });

  it("rejects API-level errors despite HTTP 200", async () => {
    const res = await fetchDataGovMandiPrices(
      { state: "Maharashtra" },
      {
        apiKey: MOCK_KEY,
        fetchImpl: async () =>
          new Response(JSON.stringify({ status: "error", message: "Bad query" }), {
            status: 200,
          }),
      },
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "API_ERROR");
  });

  it("handles timeout, network failure, malformed JSON, and invalid envelope", async () => {
    const timeoutRes = await fetchDataGovMandiPrices(
      {},
      {
        apiKey: MOCK_KEY,
        timeoutMs: 15,
        fetchImpl: (_u, init) =>
          new Promise((_res, rej) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("Aborted");
              e.name = "AbortError";
              rej(e);
            });
          }),
      },
    );
    assert.equal(timeoutRes.ok, false);
    if (!timeoutRes.ok) assert.equal(timeoutRes.error.code, "TIMEOUT");

    const netRes = await fetchDataGovMandiPrices(
      {},
      {
        apiKey: MOCK_KEY,
        fetchImpl: async () => Promise.reject(new Error("ECONNREFUSED")),
      },
    );
    assert.equal(netRes.ok, false);
    if (!netRes.ok) assert.equal(netRes.error.code, "NETWORK_ERROR");

    const badJsonRes = await fetchDataGovMandiPrices(
      {},
      {
        apiKey: MOCK_KEY,
        fetchImpl: async () => new Response("{bad-json", { status: 200 }),
      },
    );
    assert.equal(badJsonRes.ok, false);
    if (!badJsonRes.ok) assert.equal(badJsonRes.error.code, "INVALID_JSON");

    const badShapeRes = await fetchDataGovMandiPrices(
      {},
      {
        apiKey: MOCK_KEY,
        fetchImpl: async () =>
          new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
      },
    );
    assert.equal(badShapeRes.ok, false);
    if (!badShapeRes.ok) assert.equal(badShapeRes.error.code, "INVALID_RESPONSE");
  });

  it("handles empty results cleanly", async () => {
    const res = await fetchDataGovMandiPrices(
      { state: "Maharashtra", commodity: "Tomato" },
      {
        apiKey: MOCK_KEY,
        now: MOCK_NOW,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              status: "ok",
              total: 0,
              count: 0,
              updated_date: "2026-12-11T17:00:46Z",
              records: [],
            }),
            { status: 200 },
          ),
      },
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.records.length, 0);
      assert.equal(res.metadata.isPartial, false);
    }
  });

  it("paginates multi-page responses and handles exact limit boundary vs partial limits", async () => {
    // Case 1: total === maxRecords (4 === 4) -> COMPLETE (isPartial: false)
    const exactRes = await fetchDataGovMandiPrices(
      { state: "Maharashtra", commodity: "Onion" },
      {
        apiKey: MOCK_KEY,
        now: MOCK_NOW,
        pageSize: 2,
        maxPages: 2,
        maxRecords: 4,
        fetchImpl: async (url) => {
          const offset = Number(new URL(String(url)).searchParams.get("offset"));
          return new Response(
            JSON.stringify({
              status: "ok",
              total: 4,
              count: 2,
              offset: String(offset),
              updated_date: "2026-12-11T17:00:46Z",
              records: [
                makeRawRow({ market: `Market-${offset}` }),
                makeRawRow({ market: `Market-${offset + 1}` }),
              ],
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(exactRes.ok, true);
    if (exactRes.ok) {
      assert.equal(exactRes.records.length, 4);
      assert.equal(exactRes.metadata.pagesFetched, 2);
      assert.equal(exactRes.metadata.isPartial, false);
      assert.equal(exactRes.metadata.partialReason, null);
    }

    // Case 2: total > maxRecords (10 > 2) -> PARTIAL (RECORD_LIMIT_REACHED)
    const partialRec = await fetchDataGovMandiPrices(
      { state: "Maharashtra", commodity: "Onion" },
      {
        apiKey: MOCK_KEY,
        now: MOCK_NOW,
        pageSize: 2,
        maxPages: 5,
        maxRecords: 2,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              status: "ok",
              total: 10,
              count: 2,
              offset: "0",
              updated_date: "2026-12-11T17:00:46Z",
              records: [makeRawRow({ market: "M1" }), makeRawRow({ market: "M2" })],
            }),
            { status: 200 },
          ),
      },
    );
    assert.equal(partialRec.ok, true);
    if (partialRec.ok) {
      assert.equal(partialRec.metadata.isPartial, true);
      assert.equal(partialRec.metadata.partialReason, "RECORD_LIMIT_REACHED");
    }

    // Case 3: total > fetched when maxPages reached -> PARTIAL (PAGE_LIMIT_REACHED)
    const partialPage = await fetchDataGovMandiPrices(
      { state: "Maharashtra", commodity: "Onion" },
      {
        apiKey: MOCK_KEY,
        now: MOCK_NOW,
        pageSize: 2,
        maxPages: 1,
        maxRecords: 10,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              status: "ok",
              total: 10,
              count: 2,
              offset: "0",
              updated_date: "2026-12-11T17:00:46Z",
              records: [makeRawRow({ market: "M1" }), makeRawRow({ market: "M2" })],
            }),
            { status: 200 },
          ),
      },
    );
    assert.equal(partialPage.ok, true);
    if (partialPage.ok) {
      assert.equal(partialPage.metadata.isPartial, true);
      assert.equal(partialPage.metadata.partialReason, "PAGE_LIMIT_REACHED");
    }
  });

  it("detects inconsistent pagination when total or updated_date changes mid-fetch", async () => {
    let call = 0;
    const res = await fetchDataGovMandiPrices(
      { state: "Maharashtra" },
      {
        apiKey: MOCK_KEY,
        now: MOCK_NOW,
        pageSize: 1,
        maxPages: 5,
        fetchImpl: async () => {
          call++;
          return new Response(
            JSON.stringify({
              status: "ok",
              total: call === 1 ? 5 : 6, // changed mid-pagination!
              count: 1,
              offset: String(call - 1),
              updated_date: "2026-12-11T17:00:46Z",
              records: [makeRawRow({ market: `M-${call}` })],
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "INCONSISTENT_PAGINATION");
  });

  it("preserves rejected records with structured reasons and preserves conflicts without failing valid records", async () => {
    const res = await fetchDataGovMandiPrices(
      { state: "Maharashtra", commodity: "Tomato" },
      {
        apiKey: MOCK_KEY,
        now: MOCK_NOW,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              status: "ok",
              total: 4,
              count: 4,
              updated_date: "2026-12-11T17:00:46Z",
              records: [
                makeRawRow({ market: "Pune", commodity: "Tomato", modal_price: 1200 }),
                makeRawRow({ market: "Pune", commodity: "Tomato", modal_price: 1500 }), // conflict!
                makeRawRow({ market: "Nashik", commodity: "Tomato", modal_price: 1100 }),
                makeRawRow({ market: "Bad", commodity: "Tomato", min_price: -50 }), // invalid!
              ],
            }),
            { status: 200 },
          ),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.metadata.rejectedRecordCount, 1);
      assert.equal(res.metadata.rejectedReasons[0].index, 3);
      assert.equal(res.records.length, 1); // Nashik
      assert.equal(res.deduplication.conflicts.length, 1); // Pune conflict preserved!
      assert.equal(res.deduplication.conflicts[0].records.length, 2);
    }
  });
});
