import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  resolveLocation,
  type GeocodedLocationCandidate,
  type VillageQueryInput,
} from "../lib/location/index.ts";
import {
  schedulePesticideApplication,
  type ExternalWeatherReport,
} from "../lib/spray/index.ts";
import {
  buildWeatherBrief,
  fetchOpenMeteoWeather,
  validateFarmLocation,
  type FarmLocation,
  type HourlyForecastPoint,
  type OpenMeteoClientOptions,
  type WeatherBrief,
  type WeatherObservation,
} from "../lib/weather/index.ts";

const villageQuerySchema = z.object({
  kind: z.literal("village"),
  village: z.string(),
  block: z.string().optional(),
  district: z.string().optional(),
  state: z.string().optional(),
  countryCode: z.string().optional(),
});

const geocodedCandidateSchema = z.object({
  candidateId: z.number(),
  name: z.string(),
  latitude: z.number(),
  longitude: z.number(),
  elevationMeters: z.number().nullable(),
  featureCode: z.string().nullable(),
  timezone: z.string().nullable(),
  admin: z.object({
    country: z.string().nullable(),
    countryCode: z.string().nullable(),
    admin1: z.string().nullable(),
    admin2: z.string().nullable(),
    admin3: z.string().nullable(),
    admin4: z.string().nullable(),
  }),
  displayLabel: z.string(),
  issuedAt: z.string(),
  expiresAt: z.string(),
  confirmationDigest: z.string(),
});

const externalWeatherReportSchema = z.object({
  sourceName: z.string(),
  sourceType: z.enum([
    "official_imd",
    "radio_broadcast",
    "farmer_reported",
    "unverified",
  ]),
  rainExpected: z.boolean().nullable().optional(),
  rainProbabilityPct: z.number().min(0).max(100).nullable().optional(),
  windowHours: z.number().positive().nullable().optional(),
  issuedAt: z.string().nullable().optional(),
  summary: z.string(),
});

const inputSchema = z.object({
  crop: z.string().describe("Crop being treated (e.g. tomato, onion, wheat)."),
  applicationCategory: z
    .enum(["pesticide", "fertilizer"])
    .optional()
    .describe("Whether the farmer is asking about pesticide or fertilizer application."),
  urgency: z
    .enum(["LOW", "NORMAL", "HIGH", "CRITICAL"])
    .optional()
    .describe("Explicit urgency level from the farmer's situation; omit if unclear."),
  purpose: z
    .string()
    .optional()
    .describe("Optional farmer-provided reason/purpose for spraying."),
  farmerReportedRainfall: z
    .enum(["RAINING", "NOT_RAINING", "UNKNOWN"])
    .optional()
    .describe("Farmer's own observation of whether it is currently raining at the farm."),
  pesticideName: z
    .string()
    .optional()
    .describe("Optional pesticide/compound name as context only; never used to infer instructions."),
  requiredDryWindowHours: z
    .number()
    .positive()
    .optional()
    .describe("Farmer-provided required rain-free dry window in hours."),
  rainRestrictions: z.string().optional().describe("Farmer-provided rain restriction text."),
  maxWindSpeedKmh: z
    .number()
    .positive()
    .optional()
    .describe("Farmer-provided numeric maximum wind speed in km/h."),
  windDescription: z
    .string()
    .optional()
    .describe("Farmer-provided wind description if no numeric limit was given."),
  windIncludesGusts: z
    .boolean()
    .optional()
    .describe("Whether the farmer's wind restriction also applies to wind gusts."),
  phiDays: z
    .number()
    .nonnegative()
    .optional()
    .describe("Farmer-provided Pre-Harvest Interval (PHI) in days."),
  phiCountingConvention: z
    .enum(["elapsed_calendar_days", "clear_days"])
    .optional()
    .describe("How PHI days are counted; defaults to elapsed_calendar_days."),
  reiHours: z.number().nonnegative().optional().describe("Farmer-provided REI in hours."),
  allowedStartHourLocal: z
    .number()
    .int()
    .min(0)
    .max(23)
    .optional()
    .describe("Optional earliest local hour (0-23) permitted by timing instructions."),
  allowedEndHourLocal: z
    .number()
    .int()
    .min(0)
    .max(23)
    .optional()
    .describe("Optional latest local hour (0-23) permitted by timing instructions."),
  timingNote: z.string().optional(),
  isReadyForHarvest: z.boolean().nullable().optional(),
  expectedHarvestDate: z.string().optional().describe("Expected harvest date (YYYY-MM-DD)."),
  spoilageDeadlineDays: z.number().nonnegative().optional(),
  quantityDescription: z.string().optional(),
  unstableWeatherHours: z
    .number()
    .positive()
    .optional()
    .describe("Optional farmer-reported unstable weather duration in hours (e.g. 36)."),
  rainProbabilityThresholdPct: z
    .number()
    .min(1)
    .max(100)
    .optional()
    .describe("Configurable rain-probability threshold (defaults to 40%)."),
  latitude: z.number().optional().describe("Explicitly shared farm latitude [-90, 90]."),
  longitude: z.number().optional().describe("Explicitly shared farm longitude [-180, 180]."),
  village: z.string().optional().describe("Village/town name for geocoding confirmation."),
  block: z.string().optional(),
  district: z.string().optional(),
  state: z.string().optional(),
  countryCode: z.string().optional(),
  originalQuery: villageQuerySchema.optional(),
  confirmedCandidate: geocodedCandidateSchema.optional(),
  externalWeatherReports: z.array(externalWeatherReportSchema).optional(),
});

const nearTermPerspectiveSchema = z.object({
  dataType: z.enum([
    "observed",
    "provider_reported",
    "forecast_derived",
    "farmer_reported",
    "unavailable",
  ]),
  source: z.string().nullable(),
  timestamp: z.string().nullable(),
  freshness: z.enum(["fresh", "aging", "stale", "unknown"]),
  precipitationMm: z.number().nullable(),
  precipitationProbabilityPct: z.number().nullable(),
  windSpeedKmh: z.number().nullable(),
  windGustKmh: z.number().nullable(),
  temperatureC: z.number().nullable(),
  missingVariables: z.array(z.string()),
  note: z.string(),
});

const scheduleResultSchema = z.object({
  outcome: z.enum([
    "DO_NOT_SPRAY",
    "WAIT_AND_RECHECK",
    "CONDITIONS_SATISFIED",
    "INSUFFICIENT_INFORMATION",
  ]),
  reasonCode: z.string(),
  evaluatedAt: z.string(),
  farmTimezone: z.string(),
  applicationCategory: z.enum(["pesticide", "fertilizer"]),
  urgency: z.enum(["LOW", "NORMAL", "HIGH", "CRITICAL"]).nullable(),
  purpose: z.string().nullable(),
  pesticideName: z.string().nullable(),
  instructionProvenance: z.literal("farmer_reported"),
  instructionsVerified: z.literal(false),
  farmerReportedRainfall: z
    .object({
      status: z.enum(["RAINING", "NOT_RAINING", "UNKNOWN"]),
      dataType: z.literal("farmer_reported"),
      disagreesWithProviderOrForecast: z.boolean(),
      disagreementNote: z.string().nullable(),
    })
    .nullable(),
  summary: z.string(),
  reasons: z.array(z.string()),
  earliestSuitableApplicationIso: z.string().nullable(),
  recommendedApplicationDate: z.string().nullable(),
  nextRecheckAtIso: z.string().nullable(),
  recheckNote: z.string().nullable(),
  conditionalOpportunity: z
    .object({
      earliestPotentialApplicationIso: z.string(),
      passedChecks: z.array(z.string()),
      unavailableMeasurements: z.array(z.string()),
      whyMissingMatters: z.string(),
      farmerMustVerify: z.array(z.string()),
      refreshCouldResolve: z.boolean(),
    })
    .nullable(),
  rainProbabilityThresholdPct: z.number(),
  evaluatedHorizonHours: z.number(),
  hourlyWindowCountEvaluated: z.number(),
  hourlyGustDataAvailable: z.boolean(),
  nearTermWeather: z.object({
    previousHour: nearTermPerspectiveSchema,
    currentConditions: nearTermPerspectiveSchema,
    nextHourForecast: nearTermPerspectiveSchema,
  }),
  missingDataClassification: z.object({
    essential: z.array(z.string()),
    contextual: z.array(z.string()),
    nonEssential: z.array(z.string()),
  }),
  harvestAssessment: z.object({
    isReadyForHarvest: z.boolean().nullable(),
    phiDays: z.number().nullable(),
    phiCountingConvention: z
      .enum(["elapsed_calendar_days", "clear_days"])
      .nullable(),
    earliestPermissibleHarvestDate: z.string().nullable(),
    expectedHarvestDate: z.string().nullable(),
    spoilageDeadlineDate: z.string().nullable(),
    hasPhiConflict: z.boolean(),
  }),
  weatherSummary: z.object({
    firstCandidateRainProbabilityPct: z.number().nullable(),
    firstCandidateRainfallMm: z.number().nullable(),
    firstCandidateMaxWindKmh: z.number().nullable(),
    firstCandidateMaxGustKmh: z.number().nullable(),
    forecastDisagreements: z.array(z.string()),
    freshness: z.enum(["fresh", "aging", "stale", "unknown"]),
  }),
  missingInformation: z.array(z.string()),
  followUpQuestions: z.array(z.string()),
  disclaimer: z.string(),
});

const outputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    schedule: scheduleResultSchema,
  }),
  z.object({
    ok: z.literal(false),
    errorCode: z.string(),
    message: z.string(),
    candidates: z.array(geocodedCandidateSchema).optional(),
    originalQuery: villageQuerySchema.optional(),
    attribution: z.string().optional(),
  }),
]);

export type ScheduleSprayApplicationInput = z.infer<typeof inputSchema>;
export type ScheduleSprayApplicationOutput = z.infer<typeof outputSchema>;

export interface ScheduleSprayApplicationDeps {
  fetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  geocodingFetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  timeoutMs?: number;
  now?: Date;
  env?: Record<string, string | undefined>;
  signingSecret?: string;
}

async function resolveExplicitLocation(
  input: ScheduleSprayApplicationInput,
  deps: ScheduleSprayApplicationDeps,
  env: Record<string, string | undefined>,
): Promise<
  | { ok: true; location: FarmLocation | null }
  | Extract<ScheduleSprayApplicationOutput, { ok: false }>
> {
  if (input.confirmedCandidate || input.originalQuery) {
    if (!input.confirmedCandidate || !input.originalQuery) {
      return {
        ok: false,
        errorCode: "INVALID_CONFIRMATION",
        message: "Both confirmedCandidate and originalQuery are required together.",
      };
    }
    const res = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: input.originalQuery,
          candidate: input.confirmedCandidate,
        },
      },
      {
        fetchImpl: deps.geocodingFetchImpl ?? deps.fetchImpl,
        timeoutMs: deps.timeoutMs,
        now: deps.now,
        env,
        signingSecret: deps.signingSecret,
      },
    );
    if (res.status === "resolved") {
      return { ok: true, location: res.location };
    }
    return {
      ok: false,
      errorCode: res.status === "error" ? res.code : "INVALID_CONFIRMATION",
      message: res.status === "error" ? res.userMessage : res.message,
    };
  }

  const hasLat = input.latitude !== undefined;
  const hasLon = input.longitude !== undefined;
  if (hasLat !== hasLon) {
    return {
      ok: false,
      errorCode: "INVALID_LOCATION",
      message: "Both latitude and longitude must be provided together.",
    };
  }

  if (hasLat && hasLon) {
    const validation = validateFarmLocation({
      latitude: input.latitude!,
      longitude: input.longitude!,
      village: input.village?.trim() || null,
      block: input.block?.trim() || null,
      district: input.district?.trim() || null,
      state: input.state?.trim() || null,
      precision: "gps",
      locationSource: "user-input",
    });
    if (!validation.ok) {
      return {
        ok: false,
        errorCode: "INVALID_LOCATION",
        message: "Provided farm coordinates are invalid or out of range.",
      };
    }
    return { ok: true, location: validation.value };
  }

  if (input.village?.trim()) {
    const res = await resolveLocation(
      {
        input: {
          kind: "village",
          village: input.village.trim(),
          block: input.block?.trim(),
          district: input.district?.trim(),
          state: input.state?.trim(),
          countryCode: input.countryCode?.trim() || "IN",
        },
      },
      {
        fetchImpl: deps.geocodingFetchImpl ?? deps.fetchImpl,
        timeoutMs: deps.timeoutMs,
        now: deps.now,
        env,
        signingSecret: deps.signingSecret,
      },
    );
    if (res.status === "needs_confirmation") {
      return {
        ok: false,
        errorCode: "LOCATION_NEEDS_CONFIRMATION",
        message: res.message,
        candidates: res.candidates,
        originalQuery: res.originalQuery,
        attribution: res.attribution,
      };
    }
    if (res.status === "needs_location") {
      return {
        ok: false,
        errorCode: "LOCATION_NOT_FOUND",
        message: res.message,
      };
    }
    if (res.status === "error") {
      return {
        ok: false,
        errorCode: res.code,
        message: res.userMessage,
      };
    }
  }

  // Never silently read env or device coordinates as farm location.
  return { ok: true, location: null };
}

export async function executeScheduleSprayApplication(
  input: ScheduleSprayApplicationInput,
  deps: ScheduleSprayApplicationDeps = {},
): Promise<ScheduleSprayApplicationOutput> {
  const now = deps.now ?? new Date();
  const env = deps.env ?? process.env;

  const locRes = await resolveExplicitLocation(input, deps, env);
  if (!locRes.ok) {
    return locRes;
  }

  let weatherBrief: WeatherBrief | null = null;
  let hourlyForecast: HourlyForecastPoint[] = [];
  let currentObservation: WeatherObservation | null = null;
  let previousHourForecastDerived: HourlyForecastPoint | null = null;

  if (locRes.location) {
    const weatherRes = await fetchOpenMeteoWeather(locRes.location, {
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.timeoutMs,
      now,
    });
    if (!weatherRes.ok) {
      return {
        ok: false,
        errorCode: weatherRes.error.code,
        message: weatherRes.error.userMessage,
      };
    }
    weatherBrief = buildWeatherBrief(weatherRes.bundle, {}, now);
    hourlyForecast = weatherRes.hourlyExtended;
    currentObservation = weatherRes.bundle.observation;
    previousHourForecastDerived = weatherRes.previousHourForecastDerived;
  }

  const externalReports: ExternalWeatherReport[] | undefined =
    input.externalWeatherReports?.map((r) => ({
      sourceName: r.sourceName,
      sourceType: r.sourceType,
      rainExpected: r.rainExpected ?? null,
      rainProbabilityPct: r.rainProbabilityPct ?? null,
      windowHours: r.windowHours ?? null,
      issuedAt: r.issuedAt ?? null,
      summary: r.summary,
    }));

  const schedule = schedulePesticideApplication(
    {
      crop: input.crop,
      applicationCategory: input.applicationCategory,
      urgency: input.urgency ?? null,
      purpose: input.purpose ?? null,
      farmerReportedRainfall: input.farmerReportedRainfall ?? null,
      pesticideName: input.pesticideName ?? null,
      instructions: {
        requiredDryWindowHours: input.requiredDryWindowHours ?? null,
        rainRestrictions: input.rainRestrictions ?? null,
        maxWindSpeedKmh: input.maxWindSpeedKmh ?? null,
        windDescription: input.windDescription ?? null,
        windIncludesGusts: input.windIncludesGusts ?? null,
        phiDays: input.phiDays ?? null,
        phiCountingConvention: input.phiCountingConvention ?? null,
        reiHours: input.reiHours ?? null,
        timingRestrictions:
          input.allowedStartHourLocal !== undefined ||
            input.allowedEndHourLocal !== undefined ||
            input.timingNote !== undefined
            ? {
              allowedStartHourLocal: input.allowedStartHourLocal,
              allowedEndHourLocal: input.allowedEndHourLocal,
              note: input.timingNote,
            }
            : null,
      },
      harvest: {
        isReadyForHarvest: input.isReadyForHarvest ?? null,
        expectedHarvestDate: input.expectedHarvestDate ?? null,
        spoilageDeadlineDays: input.spoilageDeadlineDays ?? null,
        quantityDescription: input.quantityDescription ?? null,
      },
      hourlyForecast,
      weatherBrief,
      currentObservation,
      previousHourForecastDerived,
      externalWeatherReports: externalReports,
      unstableWeatherHours: input.unstableWeatherHours ?? null,
      rainProbabilityThresholdPct: input.rainProbabilityThresholdPct,
    },
    now,
  );

  return { ok: true, schedule };
}

export default defineTool({
  description:
    "Schedule WHEN a farmer can apply a pesticide using farmer-provided instructions (dry window, wind limit, PHI), actual hourly weather forecasts, and harvest safety rules. Never infers instructions from a pesticide name or recommends pesticides.",
  inputSchema,
  outputSchema,
  async execute(input) {
    return executeScheduleSprayApplication(input);
  },
});
