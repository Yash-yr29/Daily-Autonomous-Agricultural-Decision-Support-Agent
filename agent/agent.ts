import { defineAgent } from "eve";
import { agentModel, MODEL_CONTEXT_WINDOW_TOKENS } from "./lib/model";

export default defineAgent({
  model: agentModel,
  modelContextWindowTokens: MODEL_CONTEXT_WINDOW_TOKENS,
});
