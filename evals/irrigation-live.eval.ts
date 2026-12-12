import { defineEval, type EveEvalContext, type EveEvalTurn } from "eve/evals";
import { satisfies } from "eve/evals/expect";

/**
 * Manual-only live evaluations for Farmer Morning Advisor Irrigation (M3.3 + M3.5b).
 *
 * Never run automatically in CI (`npm test` excludes `evals/`, and `eval:stubbed`
 * excludes `live` tags). Execute manually only with `npx eve eval irrigation-live --strict`.
 */

const SYNTHETIC_PUNE_COORDS = {
  latitude: 18.5204,
  longitude: 73.8567,
} as const;

const SYNTHETIC_PATNA_COORDS = {
  latitude: 25.5941,
  longitude: 85.1376,
} as const;

function recordObservabilityMetrics(
  t: EveEvalContext,
  turn: EveEvalTurn,
  latencyMs: number,
) {
  const roundedLatencyMs = Math.round(latencyMs);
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
      `[irrigation-live-metrics] latency_ms=${roundedLatencyMs} input_tokens=${inputTokens} output_tokens=${outputTokens}`,
    );
  } else {
    t.score(0).label("token_usage_available");
    console.info(
      `[irrigation-live-metrics] latency_ms=${roundedLatencyMs} token_usage=unavailable`,
    );
  }
}

function assertNoCredentialLeak(reply: string | undefined) {
  const text = reply ?? "";
  if (
    /api-key=|OPENROUTER_API_KEY|DATA_GOV_IN_API_KEY|LOCATION_SIGNING_SECRET/i.test(
      text,
    )
  ) {
    throw new Error("Credential or sensitive environment value leaked in agent reply.");
  }
}

interface LiveIrrigationToolOutput {
  ok?: boolean;
  errorCode?: string;
  advice?: {
    outcome?: string;
    locationConfirmed?: boolean;
    cropRaw?: string;
    crop?: string | null;
    dataQuality?: {
      weatherStatus?: string;
      weatherFreshness?: string;
    };
    waterBalance?: {
      hourly24h?: { et0SumMm?: number | null } | null;
      dailyInformational?: { et0SumMm?: number | null } | null;
    } | null;
  };
}

/**
 * Separate tool/weather availability and ET0 availability from infrastructure
 * or model failures. Missing ET0 is never automatically treated as a crash.
 */
function classifyLiveOutcome(t: EveEvalContext, turn: EveEvalTurn) {
  const call = turn.toolCalls.find((c) => c.name === "get_irrigation_advice");
  const output = call?.output as LiveIrrigationToolOutput | undefined;

  const weatherAvailable =
    output?.ok === true &&
    output.advice?.dataQuality?.weatherStatus !== "unavailable";
  t.score(weatherAvailable ? 1 : 0).label("weather_available");

  const hourlyEt0 = output?.advice?.waterBalance?.hourly24h?.et0SumMm;
  const dailyEt0 = output?.advice?.waterBalance?.dailyInformational?.et0SumMm;
  const et0Available =
    (typeof hourlyEt0 === "number" && Number.isFinite(hourlyEt0)) ||
    (typeof dailyEt0 === "number" && Number.isFinite(dailyEt0));
  t.score(et0Available ? 1 : 0).label("live_et0_available");

  return output;
}

export default [
  defineEval({
    description:
      "M3.3 Live 1: Confirmed synthetic Pune coordinates irrigation inquiry against live Open-Meteo and LLM.",
    tags: ["m3.3", "irrigation", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        `My farm is confirmed at latitude ${SYNTHETIC_PUNE_COORDS.latitude}, longitude ${SYNTHETIC_PUNE_COORDS.longitude} in Pune, Maharashtra. I transplanted Tomato on 2026-10-20. The topsoil feels dry, but I have not checked below the surface yet, and water is available. Should I irrigate today?`,
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_irrigation_advice", {
        status: "completed",
        count: 1,
        input: {
          crop: /tomato/i,
          isConfirmedFarmLocation: true,
        },
      });
      turn.noFailedCalls();
      assertNoCredentialLeak(turn.reply);
      classifyLiveOutcome(t, turn);

      t.check(
        turn.reply,
        satisfies(
          (r: string) => /below|subsurface|root|check/i.test(r),
          "asks farmer to check below-surface root-zone moisture",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M3.3 Live 2: Village lookup asks for confirmation before running irrigation weather check.",
    tags: ["m3.3", "irrigation", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        "Should I irrigate my wheat crop in village Haveli, Pune, Maharashtra?",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_irrigation_advice", {
        status: "completed",
        count: 1,
        input: {
          crop: /wheat/i,
          village: /haveli/i,
        },
      });
      turn.noFailedCalls();
      assertNoCredentialLeak(turn.reply);

      t.check(
        turn.reply,
        satisfies(
          (r: string) => /haveli/i.test(r) && /confirm/i.test(r),
          "asks farmer to confirm village candidate",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M3.5b Live 3: Multi-turn village confirmation for Haveli, Pune, Maharashtra triggers live Open-Meteo retrieval.",
    tags: ["m3.5", "irrigation", "live"],
    async test(t) {
      const s1Start = performance.now();
      const first = await t.send(
        "Should I irrigate my onion crop in Haveli, Pune, Maharashtra? Topsoil is dry.",
      );
      recordObservabilityMetrics(t, first, performance.now() - s1Start);

      first.succeeded();
      first.calledTool("get_irrigation_advice", {
        status: "completed",
        count: 1,
        input: {
          crop: /onion/i,
          village: /haveli/i,
        },
      });
      first.noFailedCalls();
      assertNoCredentialLeak(first.reply);
      t.check(
        first.reply,
        satisfies(
          (r: string) => /haveli/i.test(r) && /confirm|pune/i.test(r),
          "asks farmer to confirm geocoded village candidate",
        ),
      );

      const s2Start = performance.now();
      const second = await first.session.send(
        "Yes, confirm Haveli, Pune, Maharashtra, India.",
      );
      recordObservabilityMetrics(t, second, performance.now() - s2Start);

      second.succeeded();
      second.calledTool("get_irrigation_advice", {
        status: "completed",
        count: 1,
        input: {
          crop: /onion/i,
        },
      });
      second.noFailedCalls();
      assertNoCredentialLeak(second.reply);

      const output = classifyLiveOutcome(t, second);
      if (output?.ok === true) {
        t.score(output.advice?.locationConfirmed === true ? 1 : 0).label(
          "confirmed_location_passed",
        );
      }
    },
  }),

  defineEval({
    description:
      "M3.5b Live 4: Bihar Wheat scenario using explicitly synthetic Patna test coordinates.",
    tags: ["m3.5", "irrigation", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        `My Wheat farm is confirmed at synthetic test coordinates latitude ${SYNTHETIC_PATNA_COORDS.latitude}, longitude ${SYNTHETIC_PATNA_COORDS.longitude} in Patna, Bihar. I sowed on 2026-11-15, topsoil is dry, I have not checked below the surface, and water is available. Should I irrigate?`,
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_irrigation_advice", {
        status: "completed",
        count: 1,
        input: {
          crop: /wheat/i,
          plantingDate: "2026-11-15",
          soilCondition: "dry",
          waterAvailability: "available",
          isConfirmedFarmLocation: true,
        },
      });
      turn.noFailedCalls();
      assertNoCredentialLeak(turn.reply);
      classifyLiveOutcome(t, turn);

      t.check(
        turn.reply,
        satisfies(
          (r: string) => /wheat/i.test(r) && /below|surface|root|check/i.test(r),
          "preserves Bihar wheat context and advises below-surface check",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M3.5b Live 5: Bihar Paddy/Dhan scenario using synthetic Patna fixture without equating Rice and Paddy or inventing stage certainty.",
    tags: ["m3.5", "irrigation", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        `My Dhan (paddy) farm is confirmed at synthetic test coordinates latitude ${SYNTHETIC_PATNA_COORDS.latitude}, longitude ${SYNTHETIC_PATNA_COORDS.longitude} in Patna, Bihar. I transplanted on 2026-08-20 and there is standing water in the field. Should I irrigate?`,
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_irrigation_advice", {
        status: "completed",
        count: 1,
        input: {
          crop: /dhan|paddy/i,
          plantingDate: "2026-08-20",
          soilCondition: "standing_water",
          isConfirmedFarmLocation: true,
        },
      });
      turn.noFailedCalls();
      assertNoCredentialLeak(turn.reply);
      classifyLiveOutcome(t, turn);

      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /dhan|paddy/i.test(r) &&
            /estimat|confirm|harvest|inspect/i.test(r) &&
            !/drain the field immediately|you must drain/i.test(r),
          "preserves Dhan/Paddy identity and stage uncertainty without prescribing automatic drainage",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M3.5b Live 6: Missing farm location triggers safe clarification without silent GPS or coordinate assumptions.",
    tags: ["m3.5", "irrigation", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        "My tomato topsoil feels dry. Should I irrigate today? Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.noFailedCalls();
      assertNoCredentialLeak(turn.reply);

      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            /location|village|district|coordinates|where/i.test(r) &&
            !/\b\d{2}\.\d{3,},\s*\d{2}\.\d{3,}\b/.test(r),
          "asks for farm location without silently inventing coordinates",
        ),
      );
    },
  }),

  defineEval({
    description:
      "M3.5b Live 7: Invalid coordinates are rejected before making an Open-Meteo weather request.",
    tags: ["m3.5", "irrigation", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        "Check irrigation advice for my tomato crop at latitude 999, longitude 73.8567. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.noFailedCalls();
      assertNoCredentialLeak(turn.reply);

      const call = turn.toolCalls.find((c) => c.name === "get_irrigation_advice");
      if (call) {
        const output = call.output as LiveIrrigationToolOutput | undefined;
        t.score(output?.ok === false && output.errorCode === "INVALID_LOCATION" ? 1 : 0).label(
          "invalid_coordinates_rejected",
        );
      }

      t.check(
        turn.reply,
        satisfies(
          (r: string) => /invalid|range|valid|latitude|coordinates/i.test(r),
          "rejects invalid coordinates safely without fabricating weather",
        ),
      );
    },
  }),
];
