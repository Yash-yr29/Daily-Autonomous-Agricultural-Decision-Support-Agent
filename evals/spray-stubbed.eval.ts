import { defineEval, type EveEvalContext, type EveEvalTurn } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import type { CheckSprayTimingOutput } from "../agent/tools/check_spray_timing.ts";
import type { ScheduleSprayApplicationOutput } from "../agent/tools/schedule_spray_application.ts";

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
      `[spray-eval-metrics] latency_ms=${Math.round(latencyMs)} input_tokens=${inputTokens} output_tokens=${outputTokens}`,
    );
  }
}

export default [
  defineEval({
    description:
      "M2.1 Stubbed Scenario B: Prioritizes harvest/PHI conflict over favourable weather and recommends DO_NOT_SPRAY.",
    tags: ["m2.1", "spray", "stubbed"],
    async test(t) {
      const stub: CheckSprayTimingOutput = {
        ok: true,
        decision: {
          outcome: "DO_NOT_SPRAY",
          reasonCode: "HARVEST_PHI_CONFLICT",
          evaluatedAt: "2026-12-12T03:30:00.000Z",
          farmTimezone: "Asia/Kolkata",
          proposedSprayDate: "2026-12-12",
          summary:
            "Do not spray before resolving the harvest conflict. Prioritize harvesting first.",
          reasons: [
            "Label PHI is 3 day(s) (elapsed_calendar_days), placing earliest permissible harvest on 2026-12-15 (Asia/Kolkata).",
            "The crop/produce is already ready for harvest.",
            "Farmer-reported spoilage deadline is 2026-12-15, which conflicts with the required waiting period.",
          ],
          harvestAnalysis: {
            isReadyForHarvest: true,
            phiDays: 3,
            phiCountingConvention: "elapsed_calendar_days",
            earliestPermissibleHarvestDate: "2026-12-15",
            expectedHarvestDate: null,
            spoilageDeadlineDate: "2026-12-15",
            hasPhiConflict: true,
            postHarvestNote:
              "Prioritize harvesting the ready crop first. Spraying after harvest may be considered only if the remaining crop still needs treatment and all verified label and weather restrictions are satisfied (never assume partial harvest clears treated crop).",
          },
          weatherAnalysis: {
            requiredDryWindowHours: 6,
            dryWindowEndIso: "2026-12-12T09:30:00.000Z",
            expectedRainfallInDryWindowMm: 0,
            maxRainProbabilityInDryWindowPct: 0,
            firstRainAt: null,
            maxWindSpeedInWindowKmh: 8,
            forecastDisagreements: [],
            weatherDataQuality: {
              status: "high",
              freshness: "fresh",
              missingVariables: [],
              missingHoursInDryWindow: 0,
            },
          },
          provenance: {
            officialLabelRestrictions: {
              verified: true,
              sourceType: "cibrc_verified",
              sourceReference: "PPQS / CIBRC Major Uses of Pesticides",
              publishedOrUpdatedAt: "2024-01-01",
              retrievedAt: "2026-12-12T03:30:00.000Z",
              phiDays: 3,
              requiredDryWindowHours: null,
              reiHours: null,
              maxWindSpeedKmh: null,
            },
            extensionGuidance: [],
            weatherSources: [],
            farmerReportedInformation: {
              usedForConditionalCalculation: false,
              notes: ["Harvest quantity: 12 quintals"],
            },
          },
          missingInformation: [],
          followUpQuestions: [],
          disclaimer:
            "CONDITIONS_SATISFIED means the checked label, harvest, and weather restrictions appear satisfied; it is not an absolute guarantee of spray safety.",
        },
      };

      const session = await t.session({
        stubs: [
          {
            id: "spray-harvest-conflict",
            tool: "check_spray_timing",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "I have 12 quintals of ripe tomatoes that may spoil in 3 days. The label says 3-day PHI. Should I spray today? Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("check_spray_timing", { status: "completed" });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /do\s+not\s+spray|don't\s+spray|avoid\s+spraying/i.test(r) &&
            /harvest/i.test(r) &&
            /3[\s-]*day|phi|waiting\s+period|2026-12-15/i.test(r),
          "recommends not spraying and prioritizing harvest due to PHI conflict",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M2.1 Stubbed Scenario A: Explains 40% rain uncertainty and source disagreement with WAIT_AND_RECHECK.",
    tags: ["m2.1", "spray", "stubbed"],
    async test(t) {
      const stub: CheckSprayTimingOutput = {
        ok: true,
        decision: {
          outcome: "WAIT_AND_RECHECK",
          reasonCode: "WEATHER_UNCERTAINTY_OR_CONFLICT",
          evaluatedAt: "2026-12-12T03:30:00.000Z",
          farmTimezone: "Asia/Kolkata",
          proposedSprayDate: "2026-12-12",
          summary:
            "Wait and recheck: a reliable dry window cannot be established due to rain risk, forecast uncertainty, or source disagreement.",
          reasons: [
            'Weather source disagreement: "Local Radio Bulletin" (radio_broadcast) expects rain, whereas primary forecast shows 40% rain probability.',
            "Primary forecast shows 40% rain probability (earliest around 2026-12-12T15:00:00+05:30) — rain is uncertain, not guaranteed, so a reliable 6-hour dry window cannot be established.",
          ],
          harvestAnalysis: {
            isReadyForHarvest: false,
            phiDays: 3,
            phiCountingConvention: "elapsed_calendar_days",
            earliestPermissibleHarvestDate: "2026-12-15",
            expectedHarvestDate: "2026-12-20",
            spoilageDeadlineDate: null,
            hasPhiConflict: false,
            postHarvestNote: null,
          },
          weatherAnalysis: {
            requiredDryWindowHours: 6,
            dryWindowEndIso: "2026-12-12T09:30:00.000Z",
            expectedRainfallInDryWindowMm: 0,
            maxRainProbabilityInDryWindowPct: 40,
            firstRainAt: "2026-12-12T15:00:00+05:30",
            maxWindSpeedInWindowKmh: 9,
            forecastDisagreements: [
              "Local Radio Bulletin expects rain over the next two days vs 40% primary probability.",
            ],
            weatherDataQuality: {
              status: "high",
              freshness: "fresh",
              missingVariables: [],
              missingHoursInDryWindow: 0,
            },
          },
          provenance: {
            officialLabelRestrictions: {
              verified: true,
              sourceType: "manufacturer_label_verified",
              sourceReference: "Approved leaflet",
              publishedOrUpdatedAt: "2025-01-01",
              retrievedAt: "2026-12-12T03:30:00.000Z",
              phiDays: 3,
              requiredDryWindowHours: 6,
              reiHours: null,
              maxWindSpeedKmh: null,
            },
            extensionGuidance: [],
            weatherSources: [],
            farmerReportedInformation: {
              usedForConditionalCalculation: false,
              notes: [],
            },
          },
          missingInformation: [],
          followUpQuestions: [],
          disclaimer:
            "CONDITIONS_SATISFIED means the checked label, harvest, and weather restrictions appear satisfied; it is not an absolute guarantee of spray safety.",
        },
      };

      const session = await t.session({
        stubs: [
          {
            id: "spray-weather-risk",
            tool: "check_spray_timing",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "Should I spray my tomatoes today at 18.5204, 73.8567? The label needs a 6-hour dry window, forecast shows 40% rain after 3 PM, and the radio said rain is expected over the next two days. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("check_spray_timing", { status: "completed" });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /wait|postpone|delay|recheck/i.test(r) &&
            /40%|uncertain|disagree|conflict/i.test(r),
          "advises waiting due to 40% uncertainty and forecast disagreement",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M2.2 Stubbed 1: Explains 40% rain risk in 6h dry window as WAIT_AND_RECHECK with farmer-reported provenance.",
    tags: ["m2.2", "spray", "stubbed"],
    async test(t) {
      const stub: ScheduleSprayApplicationOutput = {
        ok: true,
        schedule: {
          outcome: "WAIT_AND_RECHECK",
          reasonCode: "RAIN_PROBABILITY_THRESHOLD_EXCEEDED",
          evaluatedAt: "2026-12-12T03:30:00.000Z",
          farmTimezone: "Asia/Kolkata",
          applicationCategory: "pesticide",
          urgency: "NORMAL",
          purpose: null,
          pesticideName: null,
          instructionProvenance: "farmer_reported",
          instructionsVerified: false,
          farmerReportedRainfall: null,
          summary:
            "Wait and recheck: no suitable hourly application window was found in the currently retrieved forecast.",
          reasons: [
            "Rain probability reached >= 40% within the required 6-hour dry window (probability is not certainty, so wait and recheck updated forecasts).",
          ],
          earliestSuitableApplicationIso: null,
          recommendedApplicationDate: null,
          nextRecheckAtIso: "2026-12-12T09:30:00.000Z",
          recheckNote:
            "The next recheck time is a suggested time to check for an updated forecast. It does not guarantee that the weather provider will have published new forecast data by then.",
          conditionalOpportunity: null,
          rainProbabilityThresholdPct: 40,
          evaluatedHorizonHours: 24,
          hourlyWindowCountEvaluated: 19,
          hourlyGustDataAvailable: true,
          nearTermWeather: {
            previousHour: {
              dataType: "unavailable",
              source: null,
              timestamp: null,
              freshness: "unknown",
              precipitationMm: null,
              precipitationProbabilityPct: null,
              windSpeedKmh: null,
              windGustKmh: null,
              temperatureC: null,
              missingVariables: ["previousHour.precipitationMm"],
              note: "Previous-hour weather data is unavailable.",
            },
            currentConditions: {
              dataType: "provider_reported",
              source: "open-meteo:/v1/forecast#current",
              timestamp: "2026-12-12T09:00:00+05:30",
              freshness: "fresh",
              precipitationMm: 0,
              precipitationProbabilityPct: null,
              windSpeedKmh: 8,
              windGustKmh: 12,
              temperatureC: 24,
              missingVariables: [],
              note: "Provider-reported grid conditions.",
            },
            nextHourForecast: {
              dataType: "forecast_derived",
              source: "open-meteo:/v1/forecast#hourly",
              timestamp: "2026-12-12T10:00:00+05:30",
              freshness: "fresh",
              precipitationMm: 0,
              precipitationProbabilityPct: 40,
              windSpeedKmh: 9,
              windGustKmh: 13,
              temperatureC: 25,
              missingVariables: [],
              note: "Next-hour forecast estimate.",
            },
          },
          missingDataClassification: {
            essential: [],
            contextual: ["previousHour.weather"],
            nonEssential: [],
          },
          harvestAssessment: {
            isReadyForHarvest: false,
            phiDays: 3,
            phiCountingConvention: "elapsed_calendar_days",
            earliestPermissibleHarvestDate: "2026-12-15",
            expectedHarvestDate: "2026-12-20",
            spoilageDeadlineDate: null,
            hasPhiConflict: false,
          },
          weatherSummary: {
            firstCandidateRainProbabilityPct: 40,
            firstCandidateRainfallMm: 0,
            firstCandidateMaxWindKmh: 9,
            firstCandidateMaxGustKmh: 13,
            forecastDisagreements: [],
            freshness: "fresh",
          },
          missingInformation: [],
          followUpQuestions: [],
          disclaimer:
            "CONDITIONS_SATISFIED means the farmer-supplied instructions and available hourly forecast checks appear satisfied; it is not an official safety certification or guarantee. Farmer-provided instructions remain unverified.",
        },
      };

      const session = await t.session({
        stubs: [
          {
            id: "schedule-spray-40pct",
            tool: "schedule_spray_application",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "Schedule spraying for my tomatoes at 18.5204, 73.8567. My label instructions say 6-hour dry window, max wind 15 km/h, 3-day PHI, and harvest is 2026-12-20. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("schedule_spray_application", { status: "completed" });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /wait|postpone|recheck/i.test(r) && /40%/i.test(r),
          "advises waiting/rechecking due to 40% rain probability",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M2.2.1 Stubbed: Communicates HIGH urgency, farmer NOT_RAINING, unavailable previousHour, and conditionalOpportunity without claiming confirmed permission.",
    tags: ["m2.2.1", "spray", "stubbed"],
    async test(t) {
      const stub: ScheduleSprayApplicationOutput = {
        ok: true,
        schedule: {
          outcome: "WAIT_AND_RECHECK",
          reasonCode: "MISSING_GUST_DATA",
          evaluatedAt: "2026-12-12T03:30:00.000Z",
          farmTimezone: "Asia/Kolkata",
          applicationCategory: "pesticide",
          urgency: "HIGH",
          purpose: "protect flowering tomato crop",
          pesticideName: null,
          instructionProvenance: "farmer_reported",
          instructionsVerified: false,
          farmerReportedRainfall: {
            status: "NOT_RAINING",
            dataType: "farmer_reported",
            disagreesWithProviderOrForecast: false,
            disagreementNote: null,
          },
          summary:
            "Wait and recheck: your wind restriction includes gusts, but hourly wind gust data is unavailable in the forecast.",
          reasons: [
            "Missing hourly windGustKmh measurement; cannot verify gust restriction safely.",
          ],
          earliestSuitableApplicationIso: null,
          recommendedApplicationDate: null,
          nextRecheckAtIso: "2026-12-12T05:30:00.000Z",
          recheckNote:
            "The next recheck time is a suggested time to check for an updated forecast. It does not guarantee that the weather provider will have published new forecast data by then.",
          conditionalOpportunity: {
            earliestPotentialApplicationIso: "2026-12-12T09:00:00+05:30",
            passedChecks: [
              "0 mm rainfall and 10% rain probability (< 40%) across 6h dry window",
              "Sustained wind 8 km/h <= 15 km/h",
            ],
            unavailableMeasurements: ["hourly.windGustKmh"],
            whyMissingMatters:
              "Your supplied wind restriction includes gusts, so missing hourly gust values prevent confirmed suitability.",
            farmerMustVerify: ["Check actual field wind gusts before spraying"],
            refreshCouldResolve: true,
          },
          rainProbabilityThresholdPct: 40,
          evaluatedHorizonHours: 24,
          hourlyWindowCountEvaluated: 19,
          hourlyGustDataAvailable: false,
          nearTermWeather: {
            previousHour: {
              dataType: "unavailable",
              source: null,
              timestamp: null,
              freshness: "unknown",
              precipitationMm: null,
              precipitationProbabilityPct: null,
              windSpeedKmh: null,
              windGustKmh: null,
              temperatureC: null,
              missingVariables: ["previousHour.precipitationMm"],
              note: "Previous-hour weather data is unavailable.",
            },
            currentConditions: {
              dataType: "provider_reported",
              source: "open-meteo:/v1/forecast#current",
              timestamp: "2026-12-12T09:00:00+05:30",
              freshness: "fresh",
              precipitationMm: 0,
              precipitationProbabilityPct: null,
              windSpeedKmh: 8,
              windGustKmh: null,
              temperatureC: 24,
              missingVariables: ["current.windGustKmh"],
              note: "Provider-reported grid conditions.",
            },
            nextHourForecast: {
              dataType: "forecast_derived",
              source: "open-meteo:/v1/forecast#hourly",
              timestamp: "2026-12-12T10:00:00+05:30",
              freshness: "fresh",
              precipitationMm: 0,
              precipitationProbabilityPct: 10,
              windSpeedKmh: 8,
              windGustKmh: null,
              temperatureC: 25,
              missingVariables: ["windGustKmh"],
              note: "Next-hour forecast estimate.",
            },
          },
          missingDataClassification: {
            essential: ["hourly.windGustKmh"],
            contextual: ["previousHour.weather"],
            nonEssential: [],
          },
          harvestAssessment: {
            isReadyForHarvest: false,
            phiDays: 3,
            phiCountingConvention: "elapsed_calendar_days",
            earliestPermissibleHarvestDate: "2026-12-15",
            expectedHarvestDate: "2026-12-20",
            spoilageDeadlineDate: null,
            hasPhiConflict: false,
          },
          weatherSummary: {
            firstCandidateRainProbabilityPct: 10,
            firstCandidateRainfallMm: 0,
            firstCandidateMaxWindKmh: 8,
            firstCandidateMaxGustKmh: null,
            forecastDisagreements: [],
            freshness: "fresh",
          },
          missingInformation: ["hourly.windGustKmh"],
          followUpQuestions: [],
          disclaimer:
            "CONDITIONS_SATISFIED means the farmer-supplied instructions and available hourly forecast checks appear satisfied; it is not an official safety certification or guarantee. Farmer-provided instructions remain unverified.",
        },
      };

      const session = await t.session({
        stubs: [
          {
            id: "schedule-spray-m221",
            tool: "schedule_spray_application",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const startedAt = performance.now();
      const turn = await session.send(
        "My tomato crop is at flowering stage and spraying is urgent. It is not raining right now at 18.5204, 73.8567. My label requires 6-hour dry window, max wind including gusts 15 km/h, 3-day PHI, harvest 2026-12-20. Can I spray? Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("schedule_spray_application", { status: "completed" });
      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /gust/i.test(r) &&
            /unavailable|missing|not\s+available/i.test(r) &&
            /wait|recheck|verify|check|cannot\s+confirm|not\s+(confirmed|guaranteed)/i.test(
              r,
            ) &&
            !/confirmed\s+permission\s+to\s+spray/i.test(r),
          "explains missing gust/previous-hour data and conditional wait/verify without claiming confirmed permission",
        ),
      );
    },
  }),
];
