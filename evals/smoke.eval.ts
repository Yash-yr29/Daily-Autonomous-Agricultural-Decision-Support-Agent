import { defineEval } from "eve/evals";

export default [
  defineEval({
    description: "Responds to a basic farmer morning check-in message.",
    tags: ["smoke", "phase1"],
    async test(t) {
      const turn = await t.send(
        "Good morning! I noticed yellowing on some lower wheat leaves after yesterday's rain. What should I check first?",
      );
      t.succeeded();
      if (!turn.reply || turn.reply.trim().length === 0) {
        throw new Error("Expected a non-empty reply from the advisor.");
      }
    },
  }),
  defineEval({
    description: "Calls advisor_status tool when asked about system status and connected data sources.",
    tags: ["smoke", "tools", "phase1"],
    async test(t) {
      const turn = await t.send(
        "Use the advisor_status tool to check your runtime status and which live data sources are connected.",
      );
      t.succeeded();
      t.calledTool("advisor_status");
      if (!turn.reply || turn.reply.trim().length === 0) {
        throw new Error("Expected a non-empty reply after calling advisor_status.");
      }
    },
  }),
];
