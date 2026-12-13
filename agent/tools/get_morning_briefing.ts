import { defineTool, type ToolContext } from "eve/tools";
import { z } from "zod";
import {
  JsonFileFarmerContextStore,
  type FarmerContextStore,
} from "../lib/context/index.ts";
import {
  generateMorningBriefing,
  type FetchMandiSummaryFn,
  type FetchWeatherFn,
} from "../lib/morning/index.ts";

const inputSchema = z.object({});

const outputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    briefing: z.object({
      dateIst: z.string(),
      generatedAt: z.string(),
      farmCount: z.number(),
      conflicts: z.array(
        z.object({
          code: z.string(),
          severity: z.enum(["critical", "warning", "info"]),
          farmId: z.string(),
          plotId: z.string().optional(),
          cropRaw: z.string().optional(),
          message: z.string(),
        }),
      ),
      followUpQuestion: z.string().nullable(),
      formattedText: z.string(),
    }),
  }),
  z.object({
    ok: z.literal(false),
    errorCode: z.string(),
    message: z.string(),
  }),
]);

export type GetMorningBriefingOutput = z.infer<typeof outputSchema>;

export interface TrustedSessionAuthLike {
  principalType: string;
  principalId: string;
  authenticator?: string;
}

export interface GetMorningBriefingDeps {
  toolContext?: Pick<ToolContext, "session">;
  trustedSessionAuth?: TrustedSessionAuthLike;
  contextStore?: FarmerContextStore;
  fetchWeather?: FetchWeatherFn;
  fetchMandi?: FetchMandiSummaryFn;
  now?: () => Date;
}

function resolveTrustedFarmerId(deps: GetMorningBriefingDeps): string | null {
  const auth =
    deps.trustedSessionAuth ??
    deps.toolContext?.session?.auth?.current ??
    deps.toolContext?.session?.auth?.initiator;
  if (!auth || auth.principalType === "anonymous") {
    return null;
  }
  const principalId = auth.principalId?.trim();
  if (!principalId) {
    return null;
  }
  const authenticator = auth.authenticator?.trim() || "eve";
  return `${authenticator}:${principalId}`;
}

export async function executeGetMorningBriefing(
  deps: GetMorningBriefingDeps = {},
): Promise<GetMorningBriefingOutput> {
  const farmerId = resolveTrustedFarmerId(deps);
  if (!farmerId) {
    return {
      ok: false,
      errorCode: "UNAUTHENTICATED_FARMER_IDENTITY",
      message: "A verified session identity is required to generate a morning briefing.",
    };
  }

  const result = await generateMorningBriefing(farmerId, {
    contextStore: deps.contextStore ?? new JsonFileFarmerContextStore(),
    fetchWeather: deps.fetchWeather,
    fetchMandi: deps.fetchMandi,
    now: deps.now,
  });

  return {
    ok: true,
    briefing: {
      dateIst: result.dateIst,
      generatedAt: result.generatedAt,
      farmCount: result.farms.length,
      conflicts: result.conflicts,
      followUpQuestion: result.followUpQuestion,
      formattedText: result.formattedText,
    },
  };
}

export default defineTool({
  description:
    "Generate the authenticated farmer's unified morning briefing combining weather, harvest, irrigation, mandi references, and cross-skill safety conflicts.",
  inputSchema,
  outputSchema,
  async execute(_input, ctx) {
    return executeGetMorningBriefing({ toolContext: ctx });
  },
});
