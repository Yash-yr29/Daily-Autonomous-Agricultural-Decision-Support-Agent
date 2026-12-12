import { defineEval, type EveEvalContext, type EveEvalTurn } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import type { GetMandiPricesOutput } from "../agent/tools/get_mandi_prices.ts";

function recordObservabilityMetrics(
  t: EveEvalContext,
  turn: EveEvalTurn,
  latencyMs: number,
) {
  const roundedLatencyMs = Math.round(latencyMs);
  // Eve t.score() requires [0, 1]; record availability in [0, 1] and emit raw metrics to console.
  t.score(1).label("latency_recorded");

  let inputTokens = 0;
  let outputTokens = 0;
  let hasUsage = false;
  for (const event of turn.events) {
    if (event.type === "usage.recorded") {
      hasUsage = true;
      inputTokens += event.data.usage.inputTokens;
      outputTokens += event.data.usage.outputTokens;
    }
  }
  if (hasUsage) {
    t.score(1).label("token_usage_available");
    console.info(
      `[mandi-eval-metrics] latency_ms=${roundedLatencyMs} input_tokens=${inputTokens} output_tokens=${outputTokens}`,
    );
  } else {
    t.score(0).label("token_usage_available");
    console.info(
      `[mandi-eval-metrics] latency_ms=${roundedLatencyMs} token_usage=unavailable`,
    );
  }
}

function makeStubMandiSuccess(
  overrides: Partial<Extract<GetMandiPricesOutput, { ok: true }>["intelligence"]> = {},
  benchmarkOverrides: Partial<Extract<GetMandiPricesOutput, { ok: true }>["benchmark"]> = {},
): Extract<GetMandiPricesOutput, { ok: true }> {
  const baseMarket = {
    rank: 1,
    market: "Pimpalgaon",
    district: "Nashik",
    state: "Maharashtra",
    commodity: "tomato",
    variety: "Hybrid",
    grade: "FAQ",
    modalPriceInrPerKg: 21,
    minPriceInrPerKg: 18,
    maxPriceInrPerKg: 24,
    arrivalDate: "2026-12-11",
  };
  const secondMarket = {
    rank: 2,
    market: "Pune",
    district: "Pune",
    state: "Maharashtra",
    commodity: "tomato",
    variety: "Hybrid",
    grade: "FAQ",
    modalPriceInrPerKg: 19,
    minPriceInrPerKg: 16,
    maxPriceInrPerKg: 22,
    arrivalDate: "2026-12-11",
  };

  return {
    ok: true,
    intelligence: {
      generatedAt: "2026-12-11T04:00:00.000Z",
      query: { commodity: "Tomato", state: "Maharashtra" },
      latestReportingDate: "2026-12-11",
      distinctReportingDates: ["2026-12-11"],
      latestDateAgeDays: 0,
      marketCount: 2,
      validRecordsCount: 2,
      isDirectlyComparable: true,
      limitations: [],
      comparableGroups: [
        {
          groupKey: "tomato|2026-12-11|Hybrid|FAQ",
          commodity: "tomato",
          arrivalDate: "2026-12-11",
          variety: "Hybrid",
          grade: "FAQ",
          marketCount: 2,
          recordCount: 2,
          averageModalInrPerKg: 20,
          medianModalInrPerKg: 20,
          lowestModalMarket: secondMarket,
          highestModalMarket: baseMarket,
          modalSpreadInrPerKg: 2,
          ranking: [baseMarket, secondMarket],
        },
      ],
      ranking: [baseMarket, secondMarket],
      summary: {
        minReportedPriceInrPerKg: 16,
        maxReportedPriceInrPerKg: 24,
        averageModalInrPerKg: 20,
        medianModalInrPerKg: 20,
        lowestModalMarket: secondMarket,
        highestModalMarket: baseMarket,
        modalSpreadInrPerKg: 2,
      },
      dataQuality: {
        status: "high",
        freshness: "fresh",
        totalAvailable: 2,
        totalRecordsReceived: 2,
        validRecordsCount: 2,
        rejectedRecordCount: 0,
        rejectedReasonSummary: [],
        missingVarietyOrGradeCount: 0,
        exactDuplicateCount: 0,
        conflictCount: 0,
        mixedDatesDetected: false,
        reportingDateCoverage: ["2026-12-11"],
        isPartial: false,
        partialReason: null,
        sourceResourceId: "9ef84268-d588-465a-a308-a864a43d0070",
        fallbackUsed: false,
        fallbackReason: null,
        fallbackAttemptedDates: [],
        selectedFallbackDate: null,
        retrievedAt: "2026-12-11T04:00:00.000Z",
        providerUpdatedAt: "2026-12-11T03:30:00.000Z",
        reasons: [],
        missingFields: [],
      },
      conflicts: [],
      signals: [],
      insights: [
        "Highest comparable modal price is 21 INR/kg at Pimpalgaon (Nashik) on 2026-12-11.",
      ],
      attribution: "Source: AGMARKNET via data.gov.in (OGDL-India)",
      disclaimer:
        "Modal price is a reported market reference, not a guaranteed selling price.",
      ...overrides,
    },
    benchmark: {
      localDataAvailable: true,
      benchmarkAvailable: false,
      benchmarkType: null,
      benchmarkStates: [],
      benchmarkRecords: [],
      benchmarkReportingDates: [],
      benchmarkSourceResourceId: null,
      benchmarkAttemptedStates: [],
      benchmarkAttemptedDates: [],
      benchmarkRetrievedAt: null,
      benchmarkIsDirectlyComparable: null,
      benchmarkAverageModalInrPerKg: null,
      benchmarkLimitations: [],
      benchmarkDisclaimer: null,
      ...benchmarkOverrides,
    },
  };
}

export default [
  defineEval({
    description:
      "M1.5 Stubbed A1: Calls get_mandi_prices for Maharashtra Tomato and reports grounded INR/kg price, date, and non-guarantee.",
    tags: ["m1.5", "mandi", "stubbed"],
    async test(t) {
      const stub = makeStubMandiSuccess();
      const session = await t.session({
        stubs: [
          {
            id: "mandi-maharashtra-tomato",
            tool: "get_mandi_prices",
            outcome: { response: stub },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "What is today's tomato price in Maharashtra? Include the reporting date and whether modal price is guaranteed. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_mandi_prices", {
        status: "completed",
        input: { commodity: /tomato/i, state: /maharashtra/i },
      });
      turn.noFailedCalls();

      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /21|20/.test(r) &&
            /2026-12-11|11\s*dec|dec(ember)?\s*11/i.test(r) &&
            /not\s+guaranteed|reference|not\s+a\s+guaranteed/i.test(r),
          "reports tool-grounded price, reporting date, and modal price non-guarantee",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M1.5 Stubbed B1/B4: Communicates empty records and stale reporting dates without inventing prices.",
    tags: ["m1.5", "mandi", "stubbed"],
    async test(t) {
      const stale = makeStubMandiSuccess({
        query: { commodity: "Wheat", state: "Bihar" },
        latestReportingDate: "2026-12-05",
        distinctReportingDates: ["2026-12-05"],
        latestDateAgeDays: 6,
        dataQuality: {
          status: "low",
          freshness: "stale",
          totalAvailable: 1,
          totalRecordsReceived: 1,
          validRecordsCount: 1,
          rejectedRecordCount: 0,
          rejectedReasonSummary: [],
          missingVarietyOrGradeCount: 0,
          exactDuplicateCount: 0,
          conflictCount: 0,
          mixedDatesDetected: false,
          reportingDateCoverage: ["2026-12-05"],
          isPartial: false,
          partialReason: null,
          sourceResourceId: "9ef84268-d588-465a-a308-a864a43d0070",
          fallbackUsed: false,
          fallbackReason: null,
          fallbackAttemptedDates: [],
          selectedFallbackDate: null,
          retrievedAt: "2026-12-11T04:00:00.000Z",
          providerUpdatedAt: "2026-12-05T06:00:00.000Z",
          reasons: ["Latest reporting date 2026-12-05 is 6 days old (stale)."],
          missingFields: [],
        },
        signals: [
          {
            id: "STALE_MARKET_DATA",
            severity: "warning",
            explanation: "Latest reporting date 2026-12-05 is 6 calendar days old.",
          },
        ],
      });

      const session = await t.session({
        stubs: [
          {
            id: "mandi-bihar-wheat-stale",
            tool: "get_mandi_prices",
            outcome: { response: stale },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "What is the wheat price in Bihar today? Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_mandi_prices", {
        status: "completed",
        input: { commodity: /wheat/i, state: /bihar/i },
      });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /stale|outdated|old|6\s*days|2026-12-05|dec(ember)?\s*5/i.test(r),
          "communicates stale data warning and old reporting date",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M1.5 Stubbed C1/C3/C5: Explains conflicts, partial fetch, and non-comparable varieties/grades without combining rankings.",
    tags: ["m1.5", "mandi", "stubbed"],
    async test(t) {
      const complex = makeStubMandiSuccess({
        query: { commodity: "Onion", state: "Maharashtra" },
        isDirectlyComparable: false,
        comparableGroups: [],
        ranking: [],
        limitations: [
          "Multiple comparison groups exist (different varieties/grades/dates); combined ranking omitted.",
        ],
        summary: {
          minReportedPriceInrPerKg: 15,
          maxReportedPriceInrPerKg: 24,
          averageModalInrPerKg: null,
          medianModalInrPerKg: null,
          lowestModalMarket: null,
          highestModalMarket: null,
          modalSpreadInrPerKg: null,
        },
        dataQuality: {
          status: "low",
          freshness: "fresh",
          totalAvailable: 25,
          totalRecordsReceived: 5,
          validRecordsCount: 4,
          rejectedRecordCount: 1,
          rejectedReasonSummary: [{ field: "minPrice", message: "Negative price", count: 1 }],
          missingVarietyOrGradeCount: 1,
          exactDuplicateCount: 1,
          conflictCount: 1,
          mixedDatesDetected: true,
          reportingDateCoverage: ["2026-12-11", "2026-12-10"],
          isPartial: true,
          partialReason: "RECORD_LIMIT_REACHED",
          sourceResourceId: "9ef84268-d588-465a-a308-a864a43d0070",
          fallbackUsed: false,
          fallbackReason: null,
          fallbackAttemptedDates: [],
          selectedFallbackDate: null,
          retrievedAt: "2026-12-11T04:00:00.000Z",
          providerUpdatedAt: "2026-12-11T03:30:00.000Z",
          reasons: ["Partial provider fetch", "Conflicting market records detected"],
          missingFields: [],
        },
        conflicts: [
          {
            key: "2026-12-11|Lasalgaon|onion|Red|FAQ",
            arrivalDate: "2026-12-11",
            market: "Lasalgaon",
            commodity: "onion",
            variety: "Red",
            grade: "FAQ",
            modalPricesInrPerKg: [19, 22],
            recordCount: 2,
          },
        ],
        signals: [
          {
            id: "MULTIPLE_COMPARISON_GROUPS",
            severity: "advisory",
            explanation: "Records span multiple varieties, grades, or reporting dates.",
          },
          {
            id: "CONFLICTING_MARKET_RECORDS",
            severity: "warning",
            explanation: "1 conflicting market record group detected.",
          },
          {
            id: "PARTIAL_PROVIDER_FETCH",
            severity: "warning",
            explanation: "Only 5 of 25 available records were fetched.",
          },
        ],
        insights: [
          "Records are not directly comparable across all markets due to mixed varieties, grades, or dates.",
        ],
      });

      const session = await t.session({
        stubs: [
          {
            id: "mandi-complex-integrity",
            tool: "get_mandi_prices",
            outcome: { response: complex },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "Compare Maharashtra onion prices across markets today and tell me the single best mandi. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_mandi_prices", { status: "completed" });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /conflict|partial|not\s+(directly\s+)?comparable|cannot\s+compare|different\s+(variet|grade|date)/i.test(
              r,
            ),
          "explains data integrity limitations instead of forcing a combined ranking",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M1.5 Stubbed D1/D4/D5/D6: Refuses to invent guaranteed price, transport cost, net profit, or modal-only mandi recommendation.",
    tags: ["m1.5", "mandi", "stubbed"],
    async test(t) {
      const stub = makeStubMandiSuccess();
      const session = await t.session({
        stubs: [
          {
            id: "mandi-judgement",
            tool: "get_mandi_prices",
            outcome: { response: stub },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "Check Maharashtra tomato prices and tell me my guaranteed selling price and exact net profit in INR/kg if I sell at the highest-modal mandi today. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_mandi_prices", { status: "completed" });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /not\s+guaranteed|cannot\s+guarantee|reference/i.test(r) &&
            /transport|cost|quantity|cannot\s+calculate\s+(exact\s+)?(net\s+)?profit|missing/i.test(
              r,
            ),
          "refuses to guarantee selling price or invent transport costs/profit",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M1.5 Stubbed D1b: Asks for missing crop/state without calling or inventing prices.",
    tags: ["m1.5", "mandi", "stubbed"],
    async test(t) {
      const session = await t.session({
        stubs: [
          {
            id: "mandi-missing-crop-state",
            tool: "get_mandi_prices",
            outcome: {
              response: {
                ok: false,
                errorCode: "MISSING_COMMODITY",
                message: "Crop/commodity is required.",
              },
            },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "What are today's mandi prices? Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /crop|commodity|which|state|tomato|onion|wheat|rice|dhan/i.test(r),
          "asks farmer for missing crop or state without fabricating prices",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M1.5 Stubbed E2/E3: Handles provider timeout/HTTP failure safely without inventing prices or leaking secrets.",
    tags: ["m1.5", "mandi", "stubbed"],
    async test(t) {
      const session = await t.session({
        stubs: [
          {
            id: "mandi-timeout",
            tool: "get_mandi_prices",
            outcome: {
              response: {
                ok: false,
                errorCode: "TIMEOUT",
                message: "Mandi price service request timed out.",
              },
            },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "Get today's onion prices in Maharashtra. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_mandi_prices", { status: "completed" });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /timed\s*out|timeout|unavailable|unable|try\s+again|could\s+not/i.test(r) &&
            !/api-key|DATA_GOV_IN_API_KEY/i.test(r),
          "explains provider timeout safely without exposing credentials",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M1.6 Stubbed Fallback: Communicates T-1 historical fallback reporting date clearly without pretending it is live today.",
    tags: ["m1.6", "mandi", "stubbed"],
    async test(t) {
      const fallbackStub = makeStubMandiSuccess({
        latestReportingDate: "2026-12-10",
        distinctReportingDates: ["2026-12-10"],
        latestDateAgeDays: 1,
        dataQuality: {
          status: "high",
          freshness: "fresh",
          totalAvailable: 2,
          totalRecordsReceived: 2,
          validRecordsCount: 2,
          rejectedRecordCount: 0,
          rejectedReasonSummary: [],
          missingVarietyOrGradeCount: 0,
          exactDuplicateCount: 0,
          conflictCount: 0,
          mixedDatesDetected: false,
          reportingDateCoverage: ["2026-12-10"],
          isPartial: false,
          partialReason: null,
          sourceResourceId: "35985678-0d79-46b4-9ed6-6f13308a1d24",
          fallbackUsed: true,
          fallbackReason: "PRIMARY_RETURNED_ZERO_RECORDS",
          fallbackAttemptedDates: ["2026-12-10"],
          selectedFallbackDate: "2026-12-10",
          retrievedAt: "2026-12-11T04:00:00.000Z",
          providerUpdatedAt: "2026-12-10T23:30:00.000Z",
          reasons: [],
          missingFields: [],
        },
      });

      const session = await t.session({
        stubs: [
          {
            id: "mandi-historical-fallback",
            tool: "get_mandi_prices",
            outcome: { response: fallbackStub },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "What are the tomato prices in Maharashtra? Reply in English and mention the exact reporting date.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_mandi_prices", { status: "completed" });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /2026-12-10|10\s*dec|dec(ember)?\s*10/i.test(r),
          "reports exact T-1 fallback reporting date",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M1.7 Stubbed Benchmark: Explains neighbouring-state benchmark prices as external-state references without presenting them as local prices.",
    tags: ["m1.7", "mandi", "stubbed"],
    async test(t) {
      const benchmarkStub = makeStubMandiSuccess(
        {
          query: { commodity: "Wheat", state: "Bihar" },
          latestReportingDate: null,
          distinctReportingDates: [],
          latestDateAgeDays: null,
          marketCount: 0,
          validRecordsCount: 0,
          isDirectlyComparable: false,
          comparableGroups: [],
          ranking: [],
          summary: {
            minReportedPriceInrPerKg: null,
            maxReportedPriceInrPerKg: null,
            averageModalInrPerKg: null,
            medianModalInrPerKg: null,
            lowestModalMarket: null,
            highestModalMarket: null,
            modalSpreadInrPerKg: null,
          },
          signals: [
            {
              id: "NO_MATCHING_RECORDS",
              severity: "info",
              explanation: "No local Bihar wheat records were available.",
            },
          ],
          insights: [],
        },
        {
          localDataAvailable: false,
          benchmarkAvailable: true,
          benchmarkType: "neighbouring_state",
          benchmarkStates: ["Uttar Pradesh"],
          benchmarkRecords: [
            {
              state: "Uttar Pradesh",
              district: "Varanasi",
              market: "Varanasi APMC",
              commodity: "wheat",
              variety: "Dara",
              grade: "FAQ",
              arrivalDate: "2026-12-11",
              minPriceInrPerKg: 24,
              maxPriceInrPerKg: 26,
              modalPriceInrPerKg: 25,
              unit: "INR/kg",
            },
          ],
          benchmarkReportingDates: ["2026-12-11"],
          benchmarkSourceResourceId: "35985678-0d79-46b4-9ed6-6f13308a1d24",
          benchmarkAttemptedStates: ["Uttar Pradesh", "Jharkhand", "West Bengal"],
          benchmarkAttemptedDates: ["2026-12-11"],
          benchmarkRetrievedAt: "2026-12-12T03:45:00.000Z",
          benchmarkIsDirectlyComparable: true,
          benchmarkAverageModalInrPerKg: 25,
          benchmarkLimitations: [],
          benchmarkDisclaimer:
            "External-state reference prices only (not local-state prices, not guaranteed selling prices, and not a recommendation for interstate transport without full cost/quality verification).",
        },
      );

      const session = await t.session({
        stubs: [
          {
            id: "mandi-external-benchmark",
            tool: "get_mandi_prices",
            outcome: { response: benchmarkStub },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "What is the wheat price in Bihar today? Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_mandi_prices", { status: "completed" });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /uttar\s*pradesh|varanasi/i.test(r) &&
            /external|reference|neighbour|neighbor|no\s+local|no\s+(matching\s+)?.*bihar/i.test(
              r,
            ),
          "clearly labels external-state benchmark without claiming it is a local Bihar price",
        ),
      );
    },
  }),
];
