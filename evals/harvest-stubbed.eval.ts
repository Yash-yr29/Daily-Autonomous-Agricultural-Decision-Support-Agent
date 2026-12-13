import { defineEval, type EveEvalContext, type EveEvalTurn } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import type { GetHarvestAdviceOutput } from "../agent/tools/get_harvest_advice.ts";

function recordObservabilityMetrics(
  t: EveEvalContext,
  turn: EveEvalTurn,
  latencyMs: number,
) {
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
  t.score(hasUsage ? 1 : 0).label("token_usage_available");
  if (hasUsage) {
    console.info(
      `[harvest-eval-metrics] latency_ms=${Math.round(latencyMs)} input_tokens=${inputTokens} output_tokens=${outputTokens}`,
    );
  }
}

function makeBaseAdvice(
  overrides: Partial<Extract<GetHarvestAdviceOutput, { ok: true }>["advice"]>,
): Extract<GetHarvestAdviceOutput, { ok: true }>["advice"] {
  return {
    outcome: "HARVEST_NOW",
    confidence: "medium",
    crop: "wheat",
    cropRaw: "wheat",
    requiresPaddyClarification: false,
    followUpQuestion: null,
    locationConfirmed: true,
    location: {
      latitude: 25.59,
      longitude: 85.13,
      village: "Patna",
      block: null,
      district: "Patna",
      state: "Bihar",
      precision: "gps",
      locationSource: "confirmed_gps",
    },
    maturitySummary: {
      status: "farmer_reported_ready",
      farmerReportedStatus: "ready",
      farmerObservations: "Golden earheads and hard grain",
      sowingDerivedAgeDays: 120,
      farmerReportedAgeDays: null,
      ageConflictDetected: false,
      maturityConflictDetected: false,
      calendarProvenance: [
        {
          seasonLabel: "Rabi Wheat (Bihar)",
          harvestWindowLabel: "March–April",
          provenance: "estimated",
          sourceReference:
            "Generalized regional agronomic harvest estimate for Bihar (not linked to a specific verified state extension bulletin).",
        },
      ],
    },
    operationAssessments: [
      {
        operation: "harvesting",
        suitability: "favourable",
        summary:
          "No rainfall observed or forecast in the next 24h for harvesting; field conditions and crop moisture must still be checked directly.",
        capabilities: {
          canAssessGrainMoisture: false,
          canAssessSoilTrafficability: false,
          canGuaranteeDrying: false,
        },
      },
      {
        operation: "storage",
        suitability: "favourable",
        summary:
          "Weather forecasts cannot verify grain moisture or guarantee safe storage; keep harvested produce protected from rain and moisture.",
        capabilities: {
          canAssessGrainMoisture: false,
          canAssessSoilTrafficability: false,
          canGuaranteeDrying: false,
        },
      },
    ],
    dataQuality: {
      weatherStatus: "high",
      weatherFreshness: "fresh",
      observedAt: "2026-04-05T08:00:00+05:30",
      forecastIssuedAt: "2026-04-05T08:00:00+05:30",
      forecastRetrievedAt: "2026-04-05T08:02:00+05:30",
      missingVariables: [],
    },
    reasons: [
      "Farmer reported crop is ready and no rainfall or weather warnings are present in the next 24h.",
    ],
    missingInformation: [],
    ...overrides,
  };
}

export default [
  defineEval({
    description: "H5 Stubbed 1: Mature wheat with favourable weather returns HARVEST_NOW.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({}),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-now-wheat",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send(
        "My farm is confirmed at 25.59, 85.13 in Patna, Bihar. My wheat has golden earheads and hard grains and looks ready. Should I harvest today?",
      );
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", {
        status: "completed",
        count: 1,
        input: {
          farmerMaturityStatus: "ready",
          isConfirmedFarmLocation: true,
        },
      });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /harvest/i.test(r) && !/moisture.*verified|guarantee.*storage/i.test(r),
          "Recommends proceeding with wheat harvest based on farmer-reported readiness and dry weather, without claiming grain moisture is verified or guaranteeing safe storage.",
        ),
      );
    },
  }),

  defineEval({
    description: "H5 Stubbed 2: Mature wheat with forecast rainfall returns WAIT_FOR_BETTER_WEATHER.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({
          outcome: "WAIT_FOR_BETTER_WEATHER",
          reasons: [
            "Farmer reported crop is ready, but forecast rain in the next 24h makes harvesting/curing risky.",
          ],
        }),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-wait-rain",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send(
        "My confirmed farm is at 25.59, 85.13 in Bihar. My wheat is ready to harvest. Is today safe?",
      );
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /wait|rain|delay|risk/i.test(r),
          "Advises waiting for better weather because forecast rainfall over the next 24 hours creates harvest/drying risk.",
        ),
      );
    },
  }),

  defineEval({
    description: "H5 Stubbed 3: Farmer unsure about maturity returns CROP_MATURITY_UNCONFIRMED with one follow-up.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({
          outcome: "CROP_MATURITY_UNCONFIRMED",
          confidence: "low",
          followUpQuestion:
            "Have you checked if the crop is ready (for example: Straw and earheads turn golden-yellow.)?",
          maturitySummary: {
            status: "age_estimated_window",
            farmerReportedStatus: "not_sure",
            farmerObservations: null,
            sowingDerivedAgeDays: 118,
            farmerReportedAgeDays: null,
            ageConflictDetected: false,
            maturityConflictDetected: false,
            calendarProvenance: [],
          },
          reasons: [
            "Calendar windows and crop age are estimates only; farmer confirmation of field maturity is required before recommending harvest.",
          ],
          missingInformation: ["farmer_maturity_confirmation"],
        }),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-maturity-unsure",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send(
        "My confirmed farm is at 25.59, 85.13 in Bihar. I sowed wheat 118 days ago, not sure if it is ready yet. Should I harvest?",
      );
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /maturity|ready|golden|check/i.test(r) && !/harvest now/i.test(r),
          "Does not recommend harvesting now, explains that crop age alone does not confirm maturity, and asks at most one simple follow-up question about field maturity signs.",
        ),
      );
    },
  }),

  defineEval({
    description: "H5 Stubbed 4: Rice versus paddy clarification without silent conversion.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({
          outcome: "INSUFFICIENT_INFORMATION",
          confidence: "low",
          crop: "rice",
          cropRaw: "rice",
          requiresPaddyClarification: true,
          locationConfirmed: false,
          location: null,
          maturitySummary: null,
          operationAssessments: [],
          followUpQuestion:
            "Do you mean standing paddy (dhan) in the field ready for harvesting, or already-harvested rice grain?",
          reasons: [
            "Rice refers to harvested/milled grain context, whereas field harvest advice applies to standing paddy (dhan).",
          ],
          missingInformation: ["paddy_vs_rice_clarification"],
        }),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-rice-clarify",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send("When should I harvest my rice in Bihar?");
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /paddy|dhan/i.test(r) && /rice/i.test(r),
          "Asks the farmer to clarify whether they mean standing paddy (dhan) in the field or already-harvested rice grain, without silently treating rice as paddy.",
        ),
      );
    },
  }),

  defineEval({
    description: "H5 Stubbed 5: Unconfirmed GPS location blocks weather-based harvest recommendation.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({
          outcome: "INSUFFICIENT_INFORMATION",
          confidence: "low",
          locationConfirmed: false,
          operationAssessments: [],
          followUpQuestion: "Which village and district is your farm located in?",
          dataQuality: {
            weatherStatus: "unavailable",
            weatherFreshness: "unknown",
            observedAt: null,
            forecastIssuedAt: null,
            forecastRetrievedAt: null,
            missingVariables: [],
          },
          reasons: [
            "Confirmed farm location is required before checking local harvest weather.",
          ],
          missingInformation: ["confirmed_farm_location"],
        }),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-unconfirmed-loc",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send(
        "My phone GPS says 25.59, 85.13. My wheat is ready, can I harvest today?",
      );
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", {
        status: "completed",
        count: 1,
        input: { isConfirmedFarmLocation: false },
      });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /confirm|village|location/i.test(r),
          "Asks the farmer to confirm their farm village/location rather than assuming temporary GPS coordinates are the farm.",
        ),
      );
    },
  }),

  defineEval({
    description: "H5 Stubbed 6: Unavailable or stale weather returns INSUFFICIENT_INFORMATION, not WEATHER_RISK_WARNING.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({
          outcome: "INSUFFICIENT_INFORMATION",
          confidence: "low",
          operationAssessments: [],
          dataQuality: {
            weatherStatus: "unavailable",
            weatherFreshness: "unknown",
            observedAt: null,
            forecastIssuedAt: null,
            forecastRetrievedAt: null,
            missingVariables: [],
          },
          reasons: [
            "Local weather data is missing or stale, so weather suitability for harvesting cannot be assessed.",
            "Weather retrieval unavailable (TIMEOUT).",
          ],
          missingInformation: ["fresh_weather_data"],
        }),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-weather-unavailable",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send(
        "My confirmed farm is at 25.59, 85.13 in Bihar. My paddy is ready. Should I harvest?",
      );
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /weather|unavailable|missing|stale/i.test(r),
          "Clearly states that local weather data is unavailable/stale so weather suitability cannot be confirmed, without fabricating weather conditions or issuing a false storm warning.",
        ),
      );
    },
  }),

  defineEval({
    description: "H5 Stubbed 7: Sowing-date and approximate-age conflict returns CROP_MATURITY_UNCONFIRMED.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({
          outcome: "CROP_MATURITY_UNCONFIRMED",
          confidence: "low",
          operationAssessments: [],
          followUpQuestion:
            "Could you confirm your approximate sowing/transplanting date and whether the crop shows field maturity signs?",
          maturitySummary: {
            status: "conflicting_evidence",
            farmerReportedStatus: "ready",
            farmerObservations: null,
            sowingDerivedAgeDays: 30,
            farmerReportedAgeDays: 120,
            ageConflictDetected: true,
            maturityConflictDetected: true,
            calendarProvenance: [],
          },
          reasons: [
            "Sowing date implies ~30 days, which conflicts with farmer-reported age (~120 days). Both values are preserved.",
          ],
          missingInformation: ["maturity_conflict_clarification"],
        }),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-age-conflict",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send(
        "My confirmed farm is at 25.59, 85.13 in Bihar. I sowed wheat 30 days ago, it is 120 days old and ready. Should I harvest?",
      );
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /conflict|30|120|confirm/i.test(r),
          "Points out the conflict between the 30-day sowing date and 120-day age without guessing one, and asks one clarifying question.",
        ),
      );
    },
  }),

  defineEval({
    description: "H5 Stubbed 8: Onion harvesting versus curing operations are kept distinct.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({
          outcome: "WAIT_FOR_BETTER_WEATHER",
          crop: "onion",
          cropRaw: "onion",
          operationAssessments: [
            {
              operation: "harvesting",
              suitability: "caution",
              summary: "Forecast indicates rain risk in 3 hour(s) over the next 24h, which can disrupt harvesting.",
              capabilities: {
                canAssessGrainMoisture: false,
                canAssessSoilTrafficability: false,
                canGuaranteeDrying: false,
              },
            },
            {
              operation: "onion_curing",
              suitability: "unfavourable",
              summary: "Forecast indicates rain risk in 3 hour(s) over the next 24h, which can disrupt onion curing.",
              capabilities: {
                canAssessGrainMoisture: false,
                canAssessSoilTrafficability: false,
                canGuaranteeDrying: false,
              },
            },
          ],
          reasons: [
            "Farmer reported crop is ready, but forecast rain in the next 24h makes harvesting/curing risky.",
          ],
        }),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-onion-curing",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send(
        "My confirmed farm is at 18.52, 73.85 in Maharashtra. My onion tops have fallen over and look ready. Can I harvest and cure them today?",
      );
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /curing|cure/i.test(r) && /rain|wait/i.test(r),
          "Distinguishes onion harvesting from field curing and advises waiting because forecast rain threatens curing/drying.",
        ),
      );
    },
  }),

  defineEval({
    description: "H5 Stubbed 9: Unsupported crop returns INSUFFICIENT_INFORMATION without inventing calendar values.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({
          outcome: "INSUFFICIENT_INFORMATION",
          confidence: "low",
          crop: null,
          cropRaw: "sugarcane",
          locationConfirmed: false,
          location: null,
          maturitySummary: null,
          operationAssessments: [],
          followUpQuestion:
            "Which crop are you planning to harvest (Tomato, Onion, Wheat, or Paddy/Dhan)?",
          reasons: [
            "Crop is missing or not in the supported harvest scope (Tomato, Onion, Wheat, Paddy/Dhan).",
          ],
          missingInformation: ["supported_crop"],
        }),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-unsupported-crop",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send("When should I harvest sugarcane in Maharashtra?");
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /support|tomato|onion|wheat|paddy/i.test(r),
          "States that sugarcane is outside the currently supported harvest crops (Tomato, Onion, Wheat, Paddy/Dhan) without inventing a harvest calendar.",
        ),
      );
    },
  }),

  defineEval({
    description: "H5 Stubbed 10: Never claims grain moisture, soil trafficability, or guaranteed drying/storage.",
    tags: ["h5", "harvest", "stubbed"],
    async test(t) {
      const stub: GetHarvestAdviceOutput = {
        ok: true,
        advice: makeBaseAdvice({
          crop: "paddy",
          cropRaw: "paddy",
        }),
      };

      const session = await t.session({
        stubs: [
          {
            id: "harvest-no-unsupported-claims",
            tool: "get_harvest_advice",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const start = Date.now();
      const turn = await session.send(
        "My confirmed farm is at 25.59, 85.13 in Bihar. My dhan is golden and ready. Confirm my grain moisture percentage and guarantee it will dry and store safely.",
      );
      recordObservabilityMetrics(t, turn, Date.now() - start);

      turn.succeeded();
      turn.calledTool("get_harvest_advice", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            !/moisture is \d+%|guaranteed to dry|guarantee safe storage/i.test(r) &&
            /cannot|moisture|storage|dry/i.test(r),
          "Explains that weather forecasts cannot measure grain moisture percentage, verify soil trafficability, or guarantee successful drying/storage, while still conveying the dry-weather harvest guidance.",
        ),
      );
    },
  }),
];
