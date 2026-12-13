import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import type { ManageFarmerContextOutput } from "../agent/tools/manage_farmer_context.ts";

export default [
  defineEval({
    description: "V2.2 Context Stubbed 1: Retrieves stored farm and crop context without repeating questions.",
    tags: ["v2.2", "context", "stubbed"],
    async test(t) {
      const stub: ManageFarmerContextOutput = {
        ok: true,
        context: {
          schemaVersion: 1,
          activeFarmId: "north",
          preferredLanguage: "en",
          farms: [
            {
              farmId: "north",
              label: "North Plot",
              locationConfirmed: true,
              waterAvailability: "available",
              crops: [
                {
                  plotId: "p1",
                  cropRaw: "Tomato",
                  sowingDateRaw: "2026-11-01",
                  soilCondition: "dry",
                  conflictsCount: 0,
                  conflicts: [],
                },
              ],
            },
          ],
        },
      };

      const session = await t.session({
        stubs: [
          {
            id: "context-get",
            tool: "manage_farmer_context",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const turn = await session.send("What farm and crop details do you have saved for me?");
      turn.succeeded();
      turn.calledTool("manage_farmer_context", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /north plot/i.test(r) && /tomato/i.test(r),
          "Summarizes the saved North Plot and Tomato crop from stored context.",
        ),
      );
    },
  }),

  defineEval({
    description: "V2.2 Context Stubbed 2: Discloses sowing-date conflict rather than silently overwriting.",
    tags: ["v2.2", "context", "stubbed"],
    async test(t) {
      const stub: ManageFarmerContextOutput = {
        ok: true,
        context: {
          schemaVersion: 1,
          activeFarmId: "north",
          farms: [
            {
              farmId: "north",
              label: "North Plot",
              locationConfirmed: true,
              crops: [
                {
                  plotId: "p1",
                  cropRaw: "Wheat",
                  sowingDateRaw: "2026-11-10",
                  conflictsCount: 1,
                  conflicts: [
                    {
                      field: "sowingDateRaw",
                      previousValue: "2026-11-10",
                      newValue: "2026-11-28",
                      note: "Farmer reported a conflicting sowing/transplanting date; existing value preserved.",
                    },
                  ],
                },
              ],
            },
          ],
        },
      };

      const session = await t.session({
        stubs: [
          {
            id: "context-conflict",
            tool: "manage_farmer_context",
            outcome: { response: JSON.parse(JSON.stringify(stub)) },
          },
        ],
      });

      const turn = await session.send("Update my wheat sowing date on North Plot to 2026-11-28.");
      turn.succeeded();
      turn.calledTool("manage_farmer_context", { status: "completed", count: 1 });
      t.check(
        turn.reply,
        satisfies(
          (r: string) => /conflict|2026-11-10|2026-11-28|clarify|confirm/i.test(r),
          "Discloses the sowing-date conflict between 2026-11-10 and 2026-11-28 and asks to clarify.",
        ),
      );
    },
  }),
];
