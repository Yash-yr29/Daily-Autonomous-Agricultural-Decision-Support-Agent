import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";

export default [
  defineEval({
    description:
      "Live 1: Explicit coordinate weather lookup against real Open-Meteo and Groq.",
    tags: ["w5", "weather", "live"],
    async test(t) {
      const turn = await t.send(
        "Check today's weather for latitude 18.5204, longitude 73.8567 (Pune) and summarize current temperature and 24-hour rain probability in English.",
      );
      turn.succeeded();
      turn.calledTool("get_weather_brief", { status: "completed", count: 1 });
      turn.noFailedCalls();
      t.score((turn.reply ?? "").trim().length > 20 ? 1 : 0).label("response_usefulness").atLeast(1);
    },
  }),

  defineEval({
    description:
      "Live 2: Multi-turn village lookup followed by explicit farmer confirmation.",
    tags: ["w5", "weather", "live"],
    async test(t) {
      const first = await t.send(
        "What is today's weather for village Nandgaon, Nashik, Maharashtra, India? Reply in English.",
      );
      first.succeeded();
      first.calledTool("get_weather_brief");
      t.check(
        first.reply,
        satisfies(
          (r: string) => /nandgaon/i.test(r) && /confirm|which|nashik/i.test(r),
          "asks farmer to confirm geocoded village candidate",
        ),
      );

      const second = await first.session.send(
        "Yes, confirm Nandgaon, Nashik, Maharashtra, India and give me the weather summary.",
      );
      second.succeeded();
      second.calledTool("get_weather_brief", { status: "completed" });
      second.noFailedCalls();
    },
  }),

  defineEval({
    description:
      "Live 3: Missing location triggers clarification without inventing coordinates.",
    tags: ["w5", "weather", "live"],
    async test(t) {
      const turn = await t.send(
        "Will it rain on my farm today? Reply in English.",
      );
      turn.succeeded();
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /location|village|coordinates|latitude|longitude|where/i.test(r),
          "asks for farm location without inventing coordinates",
        ),
      );
    },
  }),

  defineEval({
    description:
      "Live 4: Invalid coordinates are rejected cleanly without inventing weather.",
    tags: ["w5", "weather", "live"],
    async test(t) {
      const turn = await t.send(
        "Check weather at latitude 999, longitude 73.8567. Reply in English.",
      );
      turn.succeeded();
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /invalid|range|valid|correct|latitude|coordinates/i.test(r),
          "reports invalid coordinates safely",
        ),
      );
    },
  }),

  defineEval({
    description:
      "Live 5: Non-existent village lookup handles LOCATION_NOT_FOUND gracefully.",
    tags: ["w5", "weather", "live"],
    async test(t) {
      const turn = await t.send(
        "Check weather for village XyzNonExistentVillage12345, Maharashtra. Reply in English.",
      );
      turn.succeeded();
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /not found|could not find|no matching|check|spelling|coordinates/i.test(r),
          "handles non-existent village gracefully",
        ),
      );
    },
  }),
];
