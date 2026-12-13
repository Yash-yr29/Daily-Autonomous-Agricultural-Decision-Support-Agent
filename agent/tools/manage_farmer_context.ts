import { defineTool, type ToolContext } from "eve/tools";
import { z } from "zod";
import {
  FarmerContextManager,
  FarmerContextStoreError,
  JsonFileFarmerContextStore,
  type FarmerContext,
  type FarmerContextStore,
} from "../lib/context/index.ts";
import { validateFarmLocation, type FarmLocation } from "../lib/weather/index.ts";

const inputSchema = z.object({
  action: z
    .enum([
      "get",
      "update_preferences",
      "upsert_farm",
      "list_farms",
      "set_active_farm",
      "upsert_crop_plot",
      "get_recent_advice",
      "record_advice_outcome",
    ])
    .describe("Context action to perform for the authenticated farmer."),
  preferredLanguage: z
    .string()
    .optional()
    .describe("Optional preferred language (e.g. hi, mr, en)."),
  farmId: z
    .string()
    .optional()
    .describe("Farm identifier (required for upsert_farm, upsert_crop_plot, set_active_farm)."),
  farmLabel: z
    .string()
    .optional()
    .describe("Human-friendly farm name (e.g. 'North Plot', 'Home Farm')."),
  waterAvailability: z
    .enum(["available", "unavailable", "unknown"])
    .optional()
    .describe("Optional water availability for the farm."),
  latitude: z.number().optional().describe("Optional farm latitude [-90, 90] for upsert_farm."),
  longitude: z.number().optional().describe("Optional farm longitude [-180, 180] for upsert_farm."),
  village: z.string().optional().describe("Optional village/town name for upsert_farm."),
  district: z.string().optional().describe("Optional district name for upsert_farm."),
  state: z.string().optional().describe("Optional state name for upsert_farm."),
  locationConfirmed: z
    .boolean()
    .optional()
    .describe("Set true only when the farmer explicitly confirms this farm location."),
  setAsActive: z.boolean().optional().describe("Whether to set this farm as active."),
  plotId: z
    .string()
    .optional()
    .describe("Crop plot identifier (required for upsert_crop_plot)."),
  cropRaw: z
    .string()
    .optional()
    .describe("Crop name as reported by the farmer (required for upsert_crop_plot)."),
  sowingDateRaw: z
    .string()
    .optional()
    .describe("Optional sowing or transplanting date (YYYY-MM-DD or natural phrase)."),
  soilCondition: z
    .enum(["dry", "moist", "wet", "standing_water", "not_sure"])
    .optional(),
  rootZoneCondition: z.enum(["dry", "moist", "not_checked"]).optional(),
  maturityStatus: z.enum(["ready", "approaching", "not_ready", "not_sure"]).optional(),
  lastSprayDate: z
    .string()
    .optional()
    .describe("Optional last pesticide application date (YYYY-MM-DD) for multi-day PHI protection."),
  phiDays: z
    .number()
    .nonnegative()
    .optional()
    .describe("Optional Pre-Harvest Interval (PHI) in days for the crop plot."),
  phiProvenance: z
    .enum(["farmer_reported", "verified_label"])
    .optional()
    .describe("Provenance of the plot PHI value."),
  phiCountingConvention: z
    .enum(["elapsed_calendar_days", "clear_days"])
    .optional()
    .describe("Label PHI counting convention."),
  adviceId: z
    .string()
    .optional()
    .describe("Advice identifier (required for record_advice_outcome)."),
  outcomeStatus: z
    .enum(["confirmed", "did_not_follow", "partially_followed", "outcome_uncertain"])
    .optional()
    .describe("Farmer-reported outcome status (required for record_advice_outcome)."),
  farmerReportedOutcome: z
    .string()
    .optional()
    .describe("Optional farmer-reported outcome notes."),
  adviceLimit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Maximum number of recent advice records to return for get_recent_advice."),
});

const outputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    context: z
      .object({
        schemaVersion: z.number(),
        activeFarmId: z.string().nullable().optional(),
        preferredLanguage: z.string().optional(),
        farms: z.array(
          z.object({
            farmId: z.string(),
            label: z.string(),
            locationConfirmed: z.boolean(),
            waterAvailability: z.enum(["available", "unavailable", "unknown"]).optional(),
            crops: z.array(
              z.object({
                plotId: z.string(),
                cropRaw: z.string(),
                sowingDateRaw: z.string().nullable().optional(),
                soilCondition: z
                  .enum(["dry", "moist", "wet", "standing_water", "not_sure"])
                  .optional(),
                rootZoneCondition: z.enum(["dry", "moist", "not_checked"]).optional(),
                maturityStatus: z.enum(["ready", "approaching", "not_ready", "not_sure"]).optional(),
                lastSprayDate: z.string().nullable().optional(),
                phiDays: z.number().nullable().optional(),
                phiProvenance: z.enum(["farmer_reported", "verified_label"]).nullable().optional(),
                phiCountingConvention: z.enum(["elapsed_calendar_days", "clear_days"]).nullable().optional(),
                conflictsCount: z.number(),
                conflicts: z.array(
                  z.object({
                    field: z.string(),
                    previousValue: z.string(),
                    newValue: z.string(),
                    note: z.string(),
                  }),
                ),
              }),
            ),
          }),
        ),
      })
      .nullable()
      .optional(),
    adviceHistory: z
      .array(
        z.object({
          adviceId: z.string(),
          skill: z.enum(["irrigation", "spray", "harvest", "mandi"]),
          farmId: z.string().nullable().optional(),
          plotId: z.string().nullable().optional(),
          cropRaw: z.string().nullable().optional(),
          recommendation: z.string(),
          decisionStatus: z.string(),
          evidenceSummary: z.string(),
          dataFreshness: z.string().nullable().optional(),
          recommendedAt: z.string(),
          outcomeStatus: z.enum([
            "pending_feedback",
            "confirmed",
            "did_not_follow",
            "partially_followed",
            "outcome_uncertain",
          ]),
          farmerReportedOutcome: z.string().nullable().optional(),
          outcomeReportedAt: z.string().nullable().optional(),
        }),
      )
      .optional(),
  }),
  z.object({
    ok: z.literal(false),
    errorCode: z.string(),
    message: z.string(),
  }),
]);

export type ManageFarmerContextInput = z.infer<typeof inputSchema>;
export type ManageFarmerContextOutput = z.infer<typeof outputSchema>;

export interface TrustedSessionAuthLike {
  principalType: string;
  principalId: string;
  authenticator?: string;
}

export interface ManageFarmerContextDeps {
  toolContext?: Pick<ToolContext, "session">;
  trustedSessionAuth?: TrustedSessionAuthLike;
  store?: FarmerContextStore;
  now?: () => Date;
}

function resolveTrustedFarmerId(deps: ManageFarmerContextDeps): string | null {
  const auth =
    deps.trustedSessionAuth ??
    deps.toolContext?.session?.auth?.current ??
    deps.toolContext?.session?.auth?.initiator;
  if (!auth) {
    return null;
  }
  if (auth.principalType === "anonymous") {
    return null;
  }
  const principalId = auth.principalId?.trim();
  if (!principalId) {
    return null;
  }
  const authenticator = auth.authenticator?.trim() || "eve";
  return `${authenticator}:${principalId}`;
}

function mapContextToOutput(ctx: FarmerContext | undefined): ManageFarmerContextOutput {
  if (!ctx) {
    return { ok: true, context: null };
  }
  return {
    ok: true,
    context: {
      schemaVersion: ctx.schemaVersion,
      activeFarmId: ctx.activeFarmId ?? null,
      preferredLanguage: ctx.preferredLanguage,
      farms: ctx.farms.map((f) => ({
        farmId: f.farmId,
        label: f.label,
        locationConfirmed: f.locationConfirmed,
        waterAvailability: f.waterAvailability,
        crops: f.crops.map((c) => ({
          plotId: c.plotId,
          cropRaw: c.cropRaw,
          sowingDateRaw: c.sowingDateRaw ?? null,
          soilCondition: c.soilCondition,
          rootZoneCondition: c.rootZoneCondition,
          maturityStatus: c.maturityStatus,
          ...(c.lastSprayDate ? { lastSprayDate: c.lastSprayDate } : {}),
          ...(c.phiDays !== undefined && c.phiDays !== null ? { phiDays: c.phiDays } : {}),
          ...(c.phiProvenance ? { phiProvenance: c.phiProvenance } : {}),
          ...(c.phiCountingConvention ? { phiCountingConvention: c.phiCountingConvention } : {}),
          conflictsCount: c.conflicts.length,
          conflicts: c.conflicts.map((conf) => ({
            field: conf.field,
            previousValue: conf.previousValue,
            newValue: conf.newValue,
            note: conf.note,
          })),
        })),
      })),
    },
  };
}

export async function executeManageFarmerContext(
  input: ManageFarmerContextInput,
  deps: ManageFarmerContextDeps = {},
): Promise<ManageFarmerContextOutput> {
  const farmerId = resolveTrustedFarmerId(deps);
  if (!farmerId) {
    return {
      ok: false,
      errorCode: "UNAUTHENTICATED_FARMER_IDENTITY",
      message: "A verified session identity is required to access or update farmer context.",
    };
  }

  const store = deps.store ?? new JsonFileFarmerContextStore();
  const manager = new FarmerContextManager({ store, now: deps.now });

  try {
    if (input.action === "get" || input.action === "list_farms") {
      const ctx = await manager.getContext(farmerId);
      return mapContextToOutput(ctx);
    }

    if (input.action === "update_preferences") {
      const lang = input.preferredLanguage?.trim();
      if (!lang) {
        return {
          ok: false,
          errorCode: "MISSING_PREFERENCES",
          message: "preferredLanguage is required for update_preferences.",
        };
      }
      const ctx = await manager.getOrCreateContext(farmerId, lang);
      ctx.preferredLanguage = lang;
      ctx.updatedAt = (deps.now ? deps.now() : new Date()).toISOString();
      await store.set(ctx);
      return mapContextToOutput(ctx);
    }

    if (input.action === "upsert_farm") {
      const farmId = input.farmId?.trim();
      if (!farmId) {
        return {
          ok: false,
          errorCode: "MISSING_FARM_ID",
          message: "farmId is required for upsert_farm.",
        };
      }
      let location: FarmLocation | undefined;
      if (input.latitude !== undefined || input.longitude !== undefined) {
        if (input.latitude === undefined || input.longitude === undefined) {
          return {
            ok: false,
            errorCode: "INVALID_LOCATION",
            message: "Both latitude and longitude must be provided together.",
          };
        }
        const validation = validateFarmLocation({
          latitude: input.latitude,
          longitude: input.longitude,
          village: input.village?.trim() || null,
          district: input.district?.trim() || null,
          state: input.state?.trim() || null,
          precision: "gps",
          locationSource:
            input.locationConfirmed === true ? "confirmed_gps" : "temporary_gps",
        });
        if (!validation.ok) {
          return {
            ok: false,
            errorCode: "INVALID_LOCATION",
            message: "Provided farm coordinates are invalid or out of range.",
          };
        }
        location = validation.value;
      }
      const ctx = await manager.upsertFarm(farmerId, {
        farmId,
        label: input.farmLabel?.trim() || farmId,
        ...(location ? { location } : {}),
        ...(input.locationConfirmed !== undefined
          ? {
              locationConfirmed: input.locationConfirmed === true,
              locationProvenance:
                input.locationConfirmed === true ? "farmer_reported" : null,
            }
          : {}),
        waterAvailability: input.waterAvailability,
        setAsActive: input.setAsActive,
      });
      return mapContextToOutput(ctx);
    }

    if (input.action === "set_active_farm") {
      const farmId = input.farmId?.trim();
      if (!farmId) {
        return {
          ok: false,
          errorCode: "MISSING_FARM_ID",
          message: "farmId is required for set_active_farm.",
        };
      }
      const existing = await manager.getContext(farmerId);
      const target = existing?.farms.find((f) => f.farmId === farmId);
      if (!target) {
        return {
          ok: false,
          errorCode: "FARM_NOT_FOUND",
          message: `Farm "${farmId}" was not found in the current farmer's context.`,
        };
      }
      const ctx = await manager.upsertFarm(farmerId, {
        farmId: target.farmId,
        label: target.label,
        setAsActive: true,
      });
      return mapContextToOutput(ctx);
    }

    if (input.action === "get_recent_advice") {
      const adviceHistory = await manager.getRecentAdvice(farmerId, input.adviceLimit ?? 10);
      return { ok: true, adviceHistory };
    }

    if (input.action === "record_advice_outcome") {
      const adviceId = input.adviceId?.trim();
      if (!adviceId || !input.outcomeStatus) {
        return {
          ok: false,
          errorCode: "MISSING_OUTCOME_FIELDS",
          message: "adviceId and outcomeStatus are required for record_advice_outcome.",
        };
      }
      const updated = await manager.recordAdviceOutcome(farmerId, {
        adviceId,
        outcomeStatus: input.outcomeStatus,
        farmerReportedOutcome: input.farmerReportedOutcome,
      });
      return { ok: true, adviceHistory: [updated] };
    }

    // upsert_crop_plot
    const farmId = input.farmId?.trim();
    const plotId = input.plotId?.trim();
    const cropRaw = input.cropRaw?.trim();
    if (!farmId || !plotId || !cropRaw) {
      return {
        ok: false,
        errorCode: "MISSING_PLOT_FIELDS",
        message: "farmId, plotId, and cropRaw are required for upsert_crop_plot.",
      };
    }

    const ctx = await manager.upsertCropPlot(farmerId, {
      farmId,
      plotId,
      cropRaw,
      sowingDateRaw: input.sowingDateRaw,
      soilCondition: input.soilCondition,
      rootZoneCondition: input.rootZoneCondition,
      maturityStatus: input.maturityStatus,
      lastSprayDate: input.lastSprayDate,
      phiDays: input.phiDays,
      phiProvenance: input.phiProvenance,
      phiCountingConvention: input.phiCountingConvention,
    });
    return mapContextToOutput(ctx);
  } catch (error) {
    if (error instanceof FarmerContextStoreError) {
      return {
        ok: false,
        errorCode: error.code,
        message: error.message,
      };
    }
    return {
      ok: false,
      errorCode: "CONTEXT_ERROR",
      message: error instanceof Error ? error.message : "Unable to update farmer context.",
    };
  }
}

export default defineTool({
  description:
    "Retrieve or update the authenticated farmer's stored farms, preferences, crop plots, sowing dates, and field conditions.",
  inputSchema,
  outputSchema,
  async execute(input, ctx) {
    return executeManageFarmerContext(input, { toolContext: ctx });
  },
});
