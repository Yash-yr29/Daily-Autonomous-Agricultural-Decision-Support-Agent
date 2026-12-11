import { defineTool } from "eve/tools";
import { z } from "zod";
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
  latitude: z
    .number()
    .optional()
    .describe("Farm latitude in decimal degrees [-90, 90]."),
  longitude: z
    .number()
    .optional()
    .describe("Farm longitude in decimal degrees [-180, 180]."),
  village: z.string().optional().describe("Village or town name for geocoding lookup."),
  block: z.string().optional().describe("Optional block/taluka name."),
  district: z.string().optional().describe("Optional district name."),
  state: z.string().optional().describe("Optional state name."),
  countryCode: z
    .string()
    .optional()
    .describe("Optional 2-letter ISO country code (e.g. IN)."),
  originalQuery: villageQuerySchema
    .optional()
    .describe("Original village query returned by LOCATION_NEEDS_CONFIRMATION."),
  confirmedCandidate: geocodedCandidateSchema
    .optional()
    .describe("Exact candidate object confirmed by the farmer."),
});

const rainWindowSchema = z.object({
  windowStart: z.string().nullable(),
  windowEnd: z.string().nullable(),
  hourCount: z.number(),
  expectedHourCount: z.number(),
  maxProbabilityPct: z.number().nullable(),
  totalExpectedRainfallMm: z.number().nullable(),
  missingHoursCount: z.number(),
  isPartial: z.boolean(),
});

const weatherBriefSchema = z.object({
  generatedAt: z.string(),
  location: z.object({
    latitude: z.number(),
    longitude: z.number(),
    village: z.string().nullable().optional(),
    block: z.string().nullable().optional(),
    district: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
    elevationMeters: z.number().nullable().optional(),
    precision: z.enum(["gps", "village", "block"]),
    locationSource: z.string(),
  }),
  rainOutlook: z.object({
    windows: z.object({
      next6h: rainWindowSchema,
      next12h: rainWindowSchema,
      next24h: rainWindowSchema,
    }),
    firstMeaningfulRain: z
      .object({
        validAt: z.string(),
        precipitationMm: z.number().nullable(),
        precipitationProbabilityPct: z.number().nullable(),
      })
      .nullable(),
  }),
  wind: z.object({
    currentSpeedKmh: z.number().nullable(),
    currentGustKmh: z.number().nullable(),
    currentDirectionDeg: z.number().nullable(),
    maxForecastSpeed24hKmh: z.number().nullable(),
    maxForecastSpeedAt: z.string().nullable(),
    maxForecastGust24hKmh: z.number().nullable(),
    maxForecastGustAt: z.string().nullable(),
  }),
  temperature: z.object({
    currentC: z.number().nullable(),
    forecast24hMinC: z.object({ value: z.number(), validAt: z.string() }).nullable(),
    forecast24hMaxC: z.object({ value: z.number(), validAt: z.string() }).nullable(),
    forecast7dMinC: z.object({ value: z.number(), date: z.string() }).nullable(),
    forecast7dMaxC: z.object({ value: z.number(), date: z.string() }).nullable(),
  }),
  humidity: z.object({
    currentPct: z.number().nullable(),
    forecast24hMinPct: z.number().nullable(),
    forecast24hMaxPct: z.number().nullable(),
    forecast24hAvgPct: z.number().nullable(),
  }),
  dataQuality: z.object({
    status: z.enum(["high", "moderate", "low", "insufficient"]),
    sources: z.array(
      z.object({
        provider: z.string(),
        fetchedAt: z.string(),
        forecastIssuedAt: z.string().nullable(),
        ageMinutes: z.number().nullable(),
        freshness: z.enum(["fresh", "aging", "stale", "unknown"]),
      }),
    ),
    missingVariables: z.array(z.string()),
    warnings: z.array(z.string()),
  }),
  signals: z.array(
    z.object({
      id: z.enum([
        "HIGH_RAIN_PROBABILITY",
        "MODERATE_RAIN_PROBABILITY",
        "HEAVY_RAINFALL_EXPECTED",
        "HIGH_WIND",
        "HIGH_TEMPERATURE",
        "INSUFFICIENT_WEATHER_DATA",
      ]),
      severity: z.enum(["info", "advisory", "warning"]),
      window: z.object({
        start: z.string().nullable(),
        end: z.string().nullable(),
        label: z.string(),
      }),
      evidence: z.array(
        z.object({
          metric: z.string(),
          value: z.union([z.number(), z.string()]).nullable(),
          unit: z.string().optional(),
          timestamp: z.string().optional(),
        }),
      ),
      explanation: z.string(),
    }),
  ),
  officialWarnings: z.array(
    z.object({
      warningType: z.string(),
      severity: z.enum(["advisory", "watch", "warning", "extreme"]),
      description: z.string(),
      affectedArea: z.string(),
      issuedAt: z.string(),
      validFrom: z.string(),
      validTo: z.string(),
      issuingAuthority: z.string(),
    }),
  ),
});

const outputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    brief: weatherBriefSchema,
    attribution: z.string().optional(),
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

export type GetWeatherBriefInput = z.infer<typeof inputSchema>;
export type GetWeatherBriefOutput =
  | { ok: true; brief: WeatherBrief; attribution?: string }
  | {
      ok: false;
      errorCode: string;
      message: string;
      candidates?: GeocodedLocationCandidate[];
      originalQuery?: VillageQueryInput;
      attribution?: string;
    };

export interface GetWeatherBriefDeps {
  fetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  geocodingFetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  timeoutMs?: number;
  now?: Date;
  env?: Record<string, string | undefined>;
  signingSecret?: string;
}

function cleanOptionalString(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function resolveToolFarmLocation(
  input: GetWeatherBriefInput,
  deps: GetWeatherBriefDeps,
  env: Record<string, string | undefined>,
): Promise<
  | { ok: true; location: FarmLocation; attribution?: string }
  | Extract<GetWeatherBriefOutput, { ok: false }>
> {
  // 1. Confirmed village candidate from farmer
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
      return { ok: true, location: res.location, attribution: res.attribution };
    }
    return {
      ok: false,
      errorCode: res.status === "error" ? res.code : "INVALID_CONFIRMATION",
      message: res.status === "error" ? res.userMessage : res.message,
    };
  }

  // 2. Explicit coordinates (provenance assigned by this trusted adapter, never LLM)
  const hasInputLat = input.latitude !== undefined;
  const hasInputLon = input.longitude !== undefined;

  if (hasInputLat !== hasInputLon) {
    return {
      ok: false,
      errorCode: "INVALID_LOCATION",
      message: "Both latitude and longitude must be provided together.",
    };
  }

  if (hasInputLat && hasInputLon) {
    const candidate: FarmLocation = {
      latitude: input.latitude!,
      longitude: input.longitude!,
      village: cleanOptionalString(input.village) ?? cleanOptionalString(env.FARM_VILLAGE),
      block: cleanOptionalString(input.block) ?? cleanOptionalString(env.FARM_BLOCK),
      district: cleanOptionalString(input.district) ?? cleanOptionalString(env.FARM_DISTRICT),
      state: cleanOptionalString(input.state) ?? cleanOptionalString(env.FARM_STATE),
      precision: "gps",
      locationSource: "user-input",
    };
    const validation = validateFarmLocation(candidate);
    if (!validation.ok) {
      return {
        ok: false,
        errorCode: "INVALID_LOCATION",
        message: "Provided farm coordinates are invalid or out of range.",
      };
    }
    return { ok: true, location: validation.value };
  }

  // 3. Village-name geocoding lookup (always requires explicit farmer confirmation)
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

  // 4. Environment fallback (for local developer configuration)
  const rawLat = env.FARM_LATITUDE?.trim();
  const rawLon = env.FARM_LONGITUDE?.trim();

  if (!rawLat && !rawLon) {
    return {
      ok: false,
      errorCode: "MISSING_LOCATION",
      message:
        "Farm location is required. Ask the farmer for their village, district, and state, or their GPS coordinates.",
    };
  }

  if (!rawLat || !rawLon) {
    return {
      ok: false,
      errorCode: "INVALID_LOCATION",
      message: "Configured FARM_LATITUDE and FARM_LONGITUDE must both be provided.",
    };
  }

  const envCandidate: FarmLocation = {
    latitude: Number(rawLat),
    longitude: Number(rawLon),
    village: cleanOptionalString(input.village) ?? cleanOptionalString(env.FARM_VILLAGE),
    block: cleanOptionalString(input.block) ?? cleanOptionalString(env.FARM_BLOCK),
    district: cleanOptionalString(input.district) ?? cleanOptionalString(env.FARM_DISTRICT),
    state: cleanOptionalString(input.state) ?? cleanOptionalString(env.FARM_STATE),
    precision: "gps",
    locationSource: "env-config",
  };
  const envValidation = validateFarmLocation(envCandidate);
  if (!envValidation.ok) {
    return {
      ok: false,
      errorCode: "INVALID_LOCATION",
      message: "Configured farm coordinates are invalid or out of range.",
    };
  }
  return { ok: true, location: envValidation.value };
}

export async function executeGetWeatherBrief(
  input: GetWeatherBriefInput,
  deps: GetWeatherBriefDeps = {},
): Promise<GetWeatherBriefOutput> {
  const env = deps.env ?? process.env;
  const resolved = await resolveToolFarmLocation(input, deps, env);
  if (!resolved.ok) {
    return resolved;
  }

  const fetchResult = await fetchOpenMeteoWeather(resolved.location, {
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.timeoutMs,
    now: deps.now,
  });

  if (!fetchResult.ok) {
    return {
      ok: false,
      errorCode: fetchResult.error.code,
      message: fetchResult.error.userMessage,
    };
  }

  const brief = buildWeatherBrief(fetchResult.bundle, {}, deps.now);
  return {
    ok: true,
    brief,
    ...(resolved.attribution ? { attribution: resolved.attribution } : {}),
  };
}

export default defineTool({
  description:
    "Fetch current weather observations and 24-hour/7-day forecast intelligence for a farm location. Accepts explicit latitude/longitude, a village name (with optional district/state) for geocoding confirmation, or a farmer-confirmed candidate.",
  inputSchema,
  outputSchema,
  async execute(input) {
    return executeGetWeatherBrief(input);
  },
});
