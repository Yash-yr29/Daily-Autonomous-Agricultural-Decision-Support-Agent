import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  evaluateIrrigationDecision,
  normalizeIrrigationCrop,
  normalizeIrrigationState,
  type FarmerIrrigationInput,
  type IrrigationDecisionResult,
} from "../lib/irrigation/index.ts";
import {
  resolveLocation,
  type GeocodedLocationCandidate,
  type VillageQueryInput,
} from "../lib/location/index.ts";
import {
  buildWeatherBrief,
  fetchOpenMeteoWeather,
  validateFarmLocation,
  type FarmLocation,
  type HourlyForecastPoint,
  type NormalizedWeatherBundle,
  type OpenMeteoClientOptions,
  type WeatherBrief,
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

const inputSchema = z.object({
  crop: z
    .string()
    .describe("Crop grown by the farmer (e.g., Tomato, Onion, Wheat, Rice, Paddy, Dhan)."),
  plantingDate: z
    .string()
    .optional()
    .describe(
      "Optional planting or transplanting date as YYYY-MM-DD, relative days/weeks (e.g. '15 days ago', '2 weeks ago'), or approximate phrase (e.g. 'around 10 November', 'first week of November'); omit if unknown.",
    ),
  plantingMethod: z
    .enum(["sowing", "transplanting", "not_sure"])
    .optional()
    .describe("Optional planting method (sowing or transplanting)."),
  variety: z.string().optional().describe("Optional crop variety name."),
  soilCondition: z
    .enum(["dry", "moist", "wet", "standing_water", "not_sure"])
    .optional()
    .describe("Optional farmer-reported topsoil feel/condition."),
  rootZoneCondition: z
    .enum(["dry", "moist", "not_checked"])
    .optional()
    .describe("Optional simple below-surface moisture feel check reported by the farmer."),
  paddyPractice: z
    .enum(["continuous_flooding", "awd_intermittent", "rainfed", "not_sure"])
    .optional()
    .describe("Optional plain-language paddy water-management practice."),
  recentIrrigationReported: z
    .boolean()
    .optional()
    .describe("Optional flag if the farmer recently irrigated the field."),
  recentIrrigationNote: z
    .string()
    .optional()
    .describe("Optional note on when the recent irrigation occurred."),
  farmerReportedRainfall: z
    .enum(["RAINING", "RECENT_RAIN", "NOT_RAINING", "UNKNOWN"])
    .optional()
    .describe("Optional farmer observation of current or recent rainfall at the farm."),
  waterAvailability: z
    .enum(["available", "unavailable", "unknown"])
    .optional()
    .describe("Optional water availability reported by the farmer."),
  fieldOverview: z
    .string()
    .optional()
    .describe("Optional natural-language field observation from the farmer."),
  latitude: z
    .number()
    .optional()
    .describe("Farm latitude in decimal degrees [-90, 90]."),
  longitude: z
    .number()
    .optional()
    .describe("Farm longitude in decimal degrees [-180, 180]."),
  isConfirmedFarmLocation: z
    .boolean()
    .optional()
    .describe(
      "Set true only when the farmer has explicitly confirmed that these GPS coordinates represent their farm.",
    ),
  village: z.string().optional().describe("Village or town name for geocoding lookup."),
  block: z.string().optional().describe("Optional block/taluka name."),
  district: z.string().optional().describe("Optional district name."),
  state: z.string().optional().describe("Optional state name (e.g., Maharashtra, Bihar)."),
  countryCode: z.string().optional().describe("Optional 2-letter ISO country code (e.g., IN)."),
  originalQuery: villageQuerySchema
    .optional()
    .describe("Original village query returned by LOCATION_NEEDS_CONFIRMATION."),
  confirmedCandidate: geocodedCandidateSchema
    .optional()
    .describe("Exact candidate object confirmed by the farmer."),
});

const rangeNumberSchema = z.object({
  min: z.number(),
  max: z.number(),
});

const evidencePointSchema = z.object({
  provenance: z.enum(["forecast_derived", "provider_reported", "forecast", "farmer_reported"]),
  timestamp: z.string().nullable(),
  summary: z.string(),
});

const adviceSchema = z.object({
  outcome: z.enum([
    "IRRIGATION_RECOMMENDED",
    "WAIT_AND_REASSESS",
    "CONDITIONAL_OPPORTUNITY",
    "INSUFFICIENT_INFORMATION",
    "EXCESS_WATER_CONCERN",
  ]),
  precedenceRule: z.string(),
  evaluatedAt: z.string(),
  asOfDate: z.string(),
  locationConfirmed: z.boolean(),
  crop: z.enum(["tomato", "onion", "wheat", "rice_paddy"]).nullable(),
  cropRaw: z.string(),
  location: z
    .object({
      latitude: z.number(),
      longitude: z.number(),
      village: z.string().nullable().optional(),
      block: z.string().nullable().optional(),
      district: z.string().nullable().optional(),
      state: z.string().nullable().optional(),
      precision: z.enum(["gps", "village", "block"]),
      locationSource: z.string(),
    })
    .nullable(),
  plantingDateInfo: z
    .object({
      raw: z.string(),
      precision: z.enum([
        "exact",
        "relative_days",
        "approximate",
        "unknown",
        "ambiguous",
        "invalid",
      ]),
      exactYmd: z.string().nullable(),
      rangeYmd: z
        .object({
          earliest: z.string(),
          latest: z.string(),
        })
        .nullable(),
      isApproximate: z.boolean(),
      clarificationNeeded: z.boolean(),
      timeZone: z.string(),
      asOfDate: z.string(),
      notes: z.array(z.string()),
    })
    .nullable()
    .optional(),
  seasonalValidation: z
    .object({
      status: z.enum(["consistent", "unusual_needs_confirmation", "calendar_unavailable"]),
      provenance: z.enum([
        "verified_regional",
        "scientific_reference",
        "estimated",
        "farmer_reported",
        "unknown",
      ]),
      confirmationRequired: z.boolean(),
      advisoryMessage: z.string(),
      matchedSeasons: z.array(
        z.object({
          season: z.string(),
          seasonLabel: z.string(),
          plantingWindowLabel: z.string(),
          provenance: z.enum(["verified_regional", "scientific_reference", "estimated"]),
          sourceReference: z.string(),
        }),
      ),
    })
    .nullable(),
  estimatedStage: z
    .object({
      estimatedStage: z
        .enum(["initial", "development", "mid_season", "late_season"])
        .nullable(),
      daysSincePlanting: z.number().nullable(),
      plantingMethod: z.enum(["sowing", "transplanting", "not_sure"]),
      kcRange: rangeNumberSchema.nullable(),
      kcProvenance: z
        .enum(["fao56_tabulated", "fao56_interpolated_estimate"])
        .nullable(),
      provenance: z.literal("estimated"),
      ageAloneDoesNotEstablishMaturity: z.literal(true),
      uncertaintyNotes: z.array(z.string()),
    })
    .nullable(),
  waterBalance: z
    .object({
      crop: z.enum(["tomato", "onion", "wheat", "rice_paddy"]),
      kcRange: rangeNumberSchema,
      kcProvenance: z.enum([
        "fao56_tabulated",
        "fao56_interpolated_estimate",
        "unknown_stage_envelope",
      ]),
      hourly24h: z
        .object({
          windowStart: z.string(),
          windowEnd: z.string(),
          expectedHours: z.number(),
          coveredEt0Hours: z.number(),
          missingEt0Hours: z.number(),
          et0Coverage: z.enum(["complete", "partial", "missing"]),
          isPartial: z.boolean(),
          et0SumMm: z.number().nullable(),
          etcRangeMm: rangeNumberSchema.nullable(),
          expectedRainfallMm: z.number().nullable(),
          maxRainProbabilityPct: z.number().nullable(),
          rainfallMissingHours: z.number(),
          atmosphericDemandOnly: z.literal(true),
          isSoilWaterDeficit: z.literal(false),
          effectiveRainfallUncertain: z.literal(true),
        })
        .nullable(),
      dailyInformational: z
        .object({
          windowStart: z.string(),
          windowEnd: z.string(),
          dayCount: z.number(),
          coveredEt0Days: z.number(),
          missingEt0Days: z.number(),
          et0Coverage: z.enum(["complete", "partial", "missing"]),
          et0SumMm: z.number().nullable(),
          etcRangeMm: rangeNumberSchema.nullable(),
          expectedRainfallMm: z.number().nullable(),
          provenance: z.literal("informational_estimate"),
          satisfiesHourlyEt0Requirement: z.literal(false),
          atmosphericDemandOnly: z.literal(true),
          isSoilWaterDeficit: z.literal(false),
          effectiveRainfallUncertain: z.literal(true),
        })
        .nullable(),
      previousHourEstimate: z
        .object({
          precipitationMm: z.number().nullable(),
          precipitationProbabilityPct: z.number().nullable(),
          validAt: z.string().nullable(),
          provenance: z.literal("forecast_derived"),
        })
        .nullable(),
      currentProviderObservation: z
        .object({
          rainfallMm: z.number().nullable(),
          observedAt: z.string().nullable(),
          provenance: z.literal("provider_reported"),
        })
        .nullable(),
      warnings: z.array(z.string()),
    })
    .nullable(),
  conflicts: z.array(
    z.object({
      code: z.enum([
        "CONFLICT_FARMER_RAIN_VS_DRY_SOIL",
        "CONFLICT_FARMER_NO_RAIN_VS_PROVIDER_CURRENT",
        "CONFLICT_PREVIOUS_HOUR_FORECAST_DERIVED_VS_FARMER",
        "UPCOMING_FORECAST_RAIN_HOLD",
        "CONFLICT_RECENT_IRRIGATION_VS_DRY_SOIL",
        "SUBSURFACE_MOISTURE_PRESENT",
      ]),
      streamA: evidencePointSchema,
      streamB: evidencePointSchema,
      summary: z.string(),
    }),
  ),
  explanation: z.object({
    knownFacts: z.array(z.string()),
    estimatedItems: z.array(z.string()),
    missingItems: z.array(z.string()),
    decisionRationale: z.string(),
    nextChecksForFarmer: z.array(z.string()),
  }),
  dataQuality: z.object({
    weatherStatus: z.enum(["high", "moderate", "low", "insufficient", "unavailable"]),
    weatherFreshness: z.enum(["fresh", "aging", "stale", "unknown"]),
    missingVariables: z.array(z.string()),
  }),
  warnings: z.array(z.string()),
});

const outputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    advice: adviceSchema,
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

export type GetIrrigationAdviceInput = z.infer<typeof inputSchema>;
export type GetIrrigationAdviceOutput = z.infer<typeof outputSchema>;

export interface GetIrrigationAdviceDeps {
  fetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  geocodingFetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  timeoutMs?: number;
  now?: Date;
  env?: Record<string, string | undefined>;
  signingSecret?: string;
}

async function resolveIrrigationLocation(
  input: GetIrrigationAdviceInput,
  deps: GetIrrigationAdviceDeps,
  env: Record<string, string | undefined>,
): Promise<
  | { ok: true; location: FarmLocation; locationConfirmed: boolean }
  | Extract<GetIrrigationAdviceOutput, { ok: false }>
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
          originalQuery: input.originalQuery as VillageQueryInput,
          candidate: input.confirmedCandidate as GeocodedLocationCandidate,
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
      return { ok: true, location: res.location, locationConfirmed: true };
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
      locationSource:
        input.isConfirmedFarmLocation === true ? "confirmed_gps" : "temporary_gps",
    });

    if (!validation.ok) {
      return {
        ok: false,
        errorCode: "INVALID_LOCATION",
        message: "Provided coordinates are invalid or out of range.",
      };
    }

    // Never silently treat temporary GPS as a confirmed farm location.
    return {
      ok: true,
      location: validation.value,
      locationConfirmed: input.isConfirmedFarmLocation === true,
    };
  }

  if (input.village?.trim()) {
    const res = await resolveLocation(
      {
        input: {
          kind: "village",
          village: input.village.trim(),
          block: input.block?.trim() || undefined,
          district: input.district?.trim() || undefined,
          state: input.state?.trim() || undefined,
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
    if (res.status === "resolved") {
      return { ok: true, location: res.location, locationConfirmed: true };
    }
    if (res.status === "needs_location") {
      return {
        ok: false,
        errorCode: "MISSING_LOCATION",
        message: res.message,
      };
    }
    return {
      ok: false,
      errorCode: res.code,
      message: res.userMessage,
    };
  }

  return {
    ok: false,
    errorCode: "MISSING_LOCATION",
    message:
      "Please share your village/town name (with district and state if possible) or explicitly confirmed farm coordinates.",
  };
}

function mapDecisionToOutput(
  decision: IrrigationDecisionResult,
  location: FarmLocation | null,
  weatherBundle: NormalizedWeatherBundle | null,
  extraWarnings: string[],
  extraMissing: string[],
): GetIrrigationAdviceOutput {
  return {
    ok: true,
    advice: {
      outcome: decision.outcome,
      precedenceRule: decision.precedenceRule,
      evaluatedAt: decision.evaluatedAt,
      asOfDate: decision.asOfDate,
      locationConfirmed: decision.locationConfirmed,
      crop: decision.crop,
      cropRaw: decision.cropRaw,
      location: location
        ? {
            latitude: location.latitude,
            longitude: location.longitude,
            village: location.village ?? null,
            block: location.block ?? null,
            district: location.district ?? null,
            state: location.state ?? null,
            precision: location.precision,
            locationSource: location.locationSource,
          }
        : null,
      plantingDateInfo: decision.plantingDateInfo ?? null,
      seasonalValidation: decision.seasonalValidation
        ? {
            status: decision.seasonalValidation.status,
            provenance: decision.seasonalValidation.provenance,
            confirmationRequired: decision.seasonalValidation.confirmationRequired,
            advisoryMessage: decision.seasonalValidation.advisoryMessage,
            matchedSeasons: decision.seasonalValidation.matchedSeasons.map((s) => ({
              season: s.season,
              seasonLabel: s.seasonLabel,
              plantingWindowLabel: s.plantingWindowLabel,
              provenance: s.provenance,
              sourceReference: s.sourceReference,
            })),
          }
        : null,
      estimatedStage: decision.estimatedStage
        ? {
            estimatedStage: decision.estimatedStage.estimatedStage,
            daysSincePlanting: decision.estimatedStage.daysSincePlanting,
            plantingMethod: decision.estimatedStage.plantingMethod,
            kcRange: decision.estimatedStage.kcRange,
            kcProvenance: decision.estimatedStage.kcProvenance,
            provenance: decision.estimatedStage.provenance,
            ageAloneDoesNotEstablishMaturity:
              decision.estimatedStage.ageAloneDoesNotEstablishMaturity,
            uncertaintyNotes: decision.estimatedStage.uncertaintyNotes,
          }
        : null,
      waterBalance: decision.waterBalance,
      conflicts: decision.conflicts,
      explanation: {
        knownFacts: decision.explanation.knownFacts,
        estimatedItems: decision.explanation.estimatedItems,
        missingItems: Array.from(
          new Set([...decision.explanation.missingItems, ...extraMissing]),
        ),
        decisionRationale: decision.explanation.decisionRationale,
        nextChecksForFarmer: decision.explanation.nextChecksForFarmer,
      },
      dataQuality: {
        weatherStatus: weatherBundle ? weatherBundle.quality.status : "unavailable",
        weatherFreshness: weatherBundle?.forecast?.source.freshness ?? "unknown",
        missingVariables: weatherBundle?.quality.missingVariables ?? ["et0Mm"],
      },
      warnings: Array.from(new Set([...decision.warnings, ...extraWarnings])),
    },
  };
}

export async function executeGetIrrigationAdvice(
  input: GetIrrigationAdviceInput,
  deps: GetIrrigationAdviceDeps = {},
): Promise<GetIrrigationAdviceOutput> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();

  const normalizedCrop = normalizeIrrigationCrop(input.crop);
  const locResult = await resolveIrrigationLocation(input, deps, env);

  let location: FarmLocation | null = null;
  let locationConfirmed = false;
  const extraWarnings: string[] = [];
  const extraMissing: string[] = [];

  if (!locResult.ok) {
    const isNonPaddyStandingWater =
      normalizedCrop !== null &&
      normalizedCrop !== "rice_paddy" &&
      input.soilCondition === "standing_water" &&
      (locResult.errorCode === "MISSING_LOCATION" ||
        locResult.errorCode === "LOCATION_NEEDS_CONFIRMATION");

    if (!isNonPaddyStandingWater) {
      return locResult;
    }

    extraWarnings.push(
      locResult.errorCode === "LOCATION_NEEDS_CONFIRMATION"
        ? "Farm location confirmation is still pending; weather-based irrigation advice requires confirming your village candidate."
        : "Farm location was not provided; weather-based irrigation advice requires a confirmed farm location.",
    );
  } else {
    location = locResult.location;
    locationConfirmed = locResult.locationConfirmed;
  }

  let weatherBundle: NormalizedWeatherBundle | null = null;
  let weatherBrief: WeatherBrief | null = null;
  let previousHourForecastDerived: HourlyForecastPoint | null = null;

  if (locationConfirmed && location) {
    const weatherResult = await fetchOpenMeteoWeather(location, {
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.timeoutMs,
      now,
    });

    if (weatherResult.ok) {
      weatherBundle = weatherResult.bundle;
      weatherBrief = buildWeatherBrief(weatherBundle, {}, now);
      previousHourForecastDerived = weatherResult.previousHourForecastDerived;
    } else {
      extraWarnings.push(
        `Weather provider unavailable (${weatherResult.error.code}): ${weatherResult.error.userMessage}`,
      );
      extraMissing.push("Live weather forecast and ET0 unavailable due to provider error.");
    }
  } else if (location) {
    extraWarnings.push(
      "Coordinates were provided without explicit confirmation that they represent the farmer's farm; weather-based irrigation advice requires farm location confirmation.",
    );
  }

  const stateRaw = input.state?.trim() || location?.state || null;
  const farmerInput: FarmerIrrigationInput = {
    cropRaw: input.crop.trim(),
    crop: normalizedCrop,
    variety: input.variety?.trim() || null,
    plantingDate: input.plantingDate?.trim() || "",
    plantingMethod: input.plantingMethod,
    soilCondition: input.soilCondition,
    fieldOverview: input.fieldOverview?.trim() || null,
    waterAvailability: input.waterAvailability,
    stateRaw,
    state: normalizeIrrigationState(stateRaw),
    district: input.district?.trim() || location?.district || null,
  };

  const decision = evaluateIrrigationDecision({
    farmerInput,
    rootZoneCondition: input.rootZoneCondition,
    paddyPractice: input.paddyPractice,
    recentIrrigationReported: input.recentIrrigationReported,
    recentIrrigationNote: input.recentIrrigationNote?.trim() || null,
    farmerReportedRainfall: input.farmerReportedRainfall,
    locationConfirmed,
    location,
    weatherBundle,
    weatherBrief,
    previousHourForecastDerived,
    now,
  });

  return mapDecisionToOutput(
    decision,
    location,
    weatherBundle,
    extraWarnings,
    extraMissing,
  );
}

export default defineTool({
  description:
    "Evaluate farmer-first irrigation advice using confirmed farm location, Open-Meteo ET0 and rainfall forecast, regional crop calendars, and deterministic M3.2 irrigation rules.",
  inputSchema,
  outputSchema,
  async execute(input) {
    return executeGetIrrigationAdvice(input);
  },
});
