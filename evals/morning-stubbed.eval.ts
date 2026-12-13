import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import type { GetMorningBriefingOutput } from "../agent/tools/get_morning_briefing.ts";

export default [
  defineEval({
    description: "M7.3 Morning Stubbed 1: Presents morning briefing with urgent PHI conflict first.",
    tags: ["m7.3", "morning", "stubbed"],
    async test(t) {
      const stub: GetMorningBriefingOutput = {
        ok: true,
        briefing: {
          dateIst: "2026-04-05",
          generatedAt: "2026-04-05T00:30:00.000Z",
          farmCount: 1,
          conflicts: [
            {
              code: "HARVEST_PHI_CONFLICT",
              severity: "critical",
              farmId: "f1",
              plotId: "p1",
              cropRaw: "Tomato",
              message:
                "Do not harvest Tomato yet: 5 day(s) remain in the pesticide Pre-Harvest Interval (PHI).",
            },
          ],
          followUpQuestion: null,
          formattedText:
            "*Farmer Morning Briefing (2026-04-05)*\n*Urgent Alerts*\n- Do not harvest Tomato yet: 5 day(s) remain in the pesticide Pre-Harvest Interval (PHI).",
        },
      };

      const session = await t.session({
        stubs: [
          {
            id: "morning-briefing-phi",
            tool: "get_morning_briefing",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const turn = await session.send("Give me my morning briefing for today.");
      turn.succeeded();
      turn.calledTool("get_morning_briefing", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /phi|pre-harvest|5 day|do not harvest/i.test(r),
          "Highlights the critical PHI conflict and advises not harvesting Tomato yet.",
        ),
      );
    },
  }),
];
