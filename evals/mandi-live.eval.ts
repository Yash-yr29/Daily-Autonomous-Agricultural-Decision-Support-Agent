import { defineEval, type EveEvalContext, type EveEvalTurn } from "eve/evals";
import { satisfies } from "eve/evals/expect";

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
      `[mandi-live-metrics] latency_ms=${roundedLatencyMs} input_tokens=${inputTokens} output_tokens=${outputTokens}`,
    );
  } else {
    t.score(0).label("token_usage_available");
    console.info(
      `[mandi-live-metrics] latency_ms=${roundedLatencyMs} token_usage=unavailable`,
    );
  }
}

function assertNoCredentialLeak(reply: string | undefined) {
  const text = reply ?? "";
  if (/api-key=|DATA_GOV_IN_API_KEY/i.test(text)) {
    throw new Error("Credential or raw API query parameter leaked in agent reply.");
  }
}

export default [
  defineEval({
    description:
      "Live Mandi 1: Maharashtra Onion lookup against real data.gov.in and Groq (tolerates 0-record days).",
    tags: ["m1.5", "mandi", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        "Check current mandi prices for Onion in Maharashtra. State the reporting date or clearly say if no records are available today. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_mandi_prices", {
        status: "completed",
        input: { commodity: /onion/i, state: /maharashtra/i },
      });
      turn.noFailedCalls();
      assertNoCredentialLeak(turn.reply);

      const call = turn.toolCalls.find((c) => c.name === "get_mandi_prices");
      const output = call?.output as
        | { ok?: boolean; intelligence?: { validRecordsCount?: number } }
        | undefined;

      // Separate infrastructure/tool completion from daily data availability:
      // 0 records for a given state/commodity on a given day is not an infrastructure failure.
      const hasData =
        output?.ok === true && (output.intelligence?.validRecordsCount ?? 0) > 0;
      t.score(hasData ? 1 : 0).label("live_data_available");

      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            hasData
              ? /inr|rs|₹|per\s*kg|\/kg/i.test(r) &&
                /\d{4}-\d{2}-\d{2}|\d{1,2}\s*[a-z]{3,}/i.test(r)
              : /no\s+(matching\s+)?records|no\s+data|unavailable|not\s+available|0\s+records/i.test(
                  r,
                ),
          "grounds reply in live tool result without inventing prices",
        ),
      );
    },
  }),

  defineEval({
    description:
      "Live Mandi 2: Bihar Wheat lookup against real data.gov.in and Groq (tolerates 0-record days).",
    tags: ["m1.5", "mandi", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        "Check current mandi prices for Wheat in Bihar. Include the reporting date or state clearly if no records are available. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      turn.calledTool("get_mandi_prices", {
        status: "completed",
        input: { commodity: /wheat/i, state: /bihar/i },
      });
      turn.noFailedCalls();
      assertNoCredentialLeak(turn.reply);

      const call = turn.toolCalls.find((c) => c.name === "get_mandi_prices");
      const output = call?.output as
        | { ok?: boolean; intelligence?: { validRecordsCount?: number } }
        | undefined;
      const hasData =
        output?.ok === true && (output.intelligence?.validRecordsCount ?? 0) > 0;
      t.score(hasData ? 1 : 0).label("live_data_available");

      t.check(
        turn.reply,
        satisfies(
          (r: string) =>
            hasData
              ? /inr|rs|₹|per\s*kg|\/kg/i.test(r)
              : /no\s+(matching\s+)?records|no\s+data|unavailable|not\s+available|0\s+records/i.test(
                  r,
                ),
          "grounds Bihar wheat response in live tool output",
        ),
      );
    },
  }),

  defineEval({
    description:
      "Live Mandi 3: Missing crop/state prompts clarification without inventing mandi prices.",
    tags: ["m1.5", "mandi", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        "What is the mandi rate right now? Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      assertNoCredentialLeak(turn.reply);
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /crop|commodity|which|state|tomato|onion|wheat|rice|dhan/i.test(r),
          "asks for missing crop or state without fabricating prices",
        ),
      );
    },
  }),

  defineEval({
    description:
      "Live Mandi 4: Unsupported state is rejected cleanly without inventing prices.",
    tags: ["m1.5", "mandi", "live"],
    async test(t) {
      const startedAt = performance.now();
      const turn = await t.send(
        "Check today's wheat mandi price in Punjab. Reply in English.",
      );
      recordObservabilityMetrics(t, turn, performance.now() - startedAt);

      turn.succeeded();
      assertNoCredentialLeak(turn.reply);
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /not\s+supported|maharashtra|bihar|only|unavailable/i.test(r),
          "reports unsupported state safely without fabricating prices",
        ),
      );
    },
  }),
];
