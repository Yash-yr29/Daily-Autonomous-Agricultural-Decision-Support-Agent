import { defineTool } from "eve/tools";
import { z } from "zod";
import { ACTIVE_MODEL_ID, MODEL_CONTEXT_WINDOW_TOKENS } from "../lib/model.ts";

const inputSchema = z.object({
  includeDataSources: z
    .boolean()
    .optional()
    .describe("Whether to include connected/unconnected data source status."),
});

const outputSchema = z.object({
  advisor: z.string(),
  status: z.enum(["ready", "error"]),
  model: z.string(),
  contextWindowTokens: z.number(),
  dataSources: z
    .object({
      weather: z.string(),
      markets: z.string(),
      soilSensors: z.string(),
      harvestCalendar: z.string().optional(),
    })
    .optional(),
  error: z.string().optional(),
});

export interface AdvisorStatusDeps {
  env?: Record<string, string | undefined>;
}

export async function executeAdvisorStatus(
  { includeDataSources = true }: { includeDataSources?: boolean } = {},
  deps: AdvisorStatusDeps = {},
) {
  const env = deps.env ?? process.env;
  const hasMandiApiKey = Boolean((env.DATA_GOV_IN_API_KEY ?? "").trim());
  const marketsStatus = hasMandiApiKey
    ? "data_gov_in_configured (reachability_unverified)"
    : "not_configured";

  try {
    return {
      advisor: "Farmer Morning Advisor",
      status: "ready" as const,
      model: ACTIVE_MODEL_ID,
      contextWindowTokens: MODEL_CONTEXT_WINDOW_TOKENS,
      ...(includeDataSources
        ? {
            dataSources: {
              weather: "open-meteo_configured (reachability_unverified)",
              markets: marketsStatus,
              soilSensors: "not_connected",
              harvestCalendar: "maharashtra_bihar_estimated",
            },
          }
        : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      advisor: "Farmer Morning Advisor",
      status: "error" as const,
      model: ACTIVE_MODEL_ID,
      contextWindowTokens: MODEL_CONTEXT_WINDOW_TOKENS,
      error: message,
    };
  }
}

export default defineTool({
  description:
    "Check the Farmer Morning Advisor runtime status, active local model, and which live agricultural data sources are connected.",
  inputSchema,
  outputSchema,
  async execute(input) {
    return executeAdvisorStatus(input);
  },
});
