import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  resolveLocation,
  type GeocodedLocationCandidate,
  type VillageQueryInput,
} from "../lib/location/index.ts";
import {
  evaluateSprayTiming,
  lookupVerifiedLabelReference,
  type ExternalWeatherReport,
  type LabelSourceType,
  type PhiCountingConvention,
  type SprayDecisionResult,
  type SprayLabelSpec,
} from "../lib/spray/index.ts";
import {
  buildWeatherBrief,
  fetchOpenMeteoWeather,
  validateFarmLocation,
  type FarmLocation,
  type OpenMeteoClientOptions,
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
  productName: z
    .string()
    .optional()
    .describe("Exact pesticide product/active ingredient name if known."),
  formulation: z.string().optional().describe("Optional product formulation (e.g. 18.5% SC)."),
  labelSourceType: z
    .enum([
      "cibrc_verified",
      "manufacturer_label_verified",
      "farmer_reported",
      "whatsapp_forward",
      "unverified",
    ])
    .optional()
    .describe("Provenance of label values; defaults to farmer_reported when supplied by farmer."),
  labelSourceReference: z.string().optional(),
  phiDays: z
    .number()
    .nonnegative()
    .optional()
    .describe("Pre-harvest interval (waiting period) in days from the product label."),
  phiCountingConvention: z
    .enum(["elapsed_calendar_days", "clear_days"])
    .optional()
    .describe("How PHI days are counted; defaults to elapsed_calendar_days."),
  requiredDryWindowHours: z
    .number()
    .positive()
    .optional()
    .describe("Rain-free dry window in hours required after spraying."),
  reiHours: z
    .number()
    .nonnegative()
    .optional()
    .describe("Re-entry interval in hours if stated on the label."),
  maxWindSpeedKmh: z
    .number()
    .positive()
    .optional()
    .describe("Maximum permitted wind speed in km/h if stated on the label."),
  isReadyForHarvest: z
    .boolean()
    .nullable()
    .optional()
    .describe("Whether the crop/produce is already ripe or ready for harvest."),
  expectedHarvestDate: z
    .string()
    .optional()
    .describe("Expected harvest calendar date in YYYY-MM-DD format."),
  spoilageDeadlineDays: z
    .number()
    .nonnegative()
    .optional()
    .describe("Estimated days before produce spoils if harvest is delayed."),
  quantityDescription: z
    .string()
    .optional()
    .describe("Optional harvest quantity description (e.g. 12 quintals)."),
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
  proposedSprayTimeIso: z
    .string()
    .optional()
    .describe("Optional ISO-8601 timestamp for planned spray; defaults to now."),
});

const sprayDecisionResultSchema = z.object({
  outcome: z.enum([
    "DO_NOT_SPRAY",
    "WAIT_AND_RECHECK",
    "CONDITIONS_SATISFIED",
    "INSUFFICIENT_INFORMATION",
  ]),
  reasonCode: z.string(),
  evaluatedAt: z.string(),
  farmTimezone: z.string(),
  proposedSprayDate: z.string(),
  summary: z.string(),
  reasons: z.array(z.string()),
  harvestAnalysis: z.object({
    isReadyForHarvest: z.boolean().nullable(),
    phiDays: z.number().nullable(),
    phiCountingConvention: z
      .enum(["elapsed_calendar_days", "clear_days"])
      .nullable(),
    earliestPermissibleHarvestDate: z.string().nullable(),
    expectedHarvestDate: z.string().nullable(),
    spoilageDeadlineDate: z.string().nullable(),
    hasPhiConflict: z.boolean(),
    postHarvestNote: z.string().nullable(),
  }),
  weatherAnalysis: z.object({
    requiredDryWindowHours: z.number().nullable(),
    dryWindowEndIso: z.string().nullable(),
    expectedRainfallInDryWindowMm: z.number().nullable(),
    maxRainProbabilityInDryWindowPct: z.number().nullable(),
    firstRainAt: z.string().nullable(),
    maxWindSpeedInWindowKmh: z.number().nullable(),
    forecastDisagreements: z.array(z.string()),
    weatherDataQuality: z.object({
      status: z.enum(["high", "moderate", "low", "insufficient", "unavailable"]),
      freshness: z.enum(["fresh", "aging", "stale", "unknown"]),
      missingVariables: z.array(z.string()),
      missingHoursInDryWindow: z.number(),
    }),
  }),
  provenance: z.object({
    officialLabelRestrictions: z.object({
      verified: z.boolean(),
      sourceType: z.string(),
      sourceReference: z.string().nullable(),
      publishedOrUpdatedAt: z.string().nullable(),
      retrievedAt: z.string().nullable(),
      phiDays: z.number().nullable(),
      requiredDryWindowHours: z.number().nullable(),
      reiHours: z.number().nullable(),
      maxWindSpeedKmh: z.number().nullable(),
    }),
    extensionGuidance: z.array(
      z.object({
        sourceName: z.string(),
        sourceCategory: z.enum(["icar", "sau", "kvk"]),
        note: z.string(),
        publishedOrUpdatedAt: z.string().nullable(),
        retrievedAt: z.string().nullable(),
      }),
    ),
    weatherSources: z.array(
      z.object({
        provider: z.string(),
        fetchedAt: z.string(),
        forecastIssuedAt: z.string().nullable(),
        freshness: z.enum(["fresh", "aging", "stale", "unknown"]),
      }),
    ),
    farmerReportedInformation: z.object({
      usedForConditionalCalculation: z.boolean(),
      notes: z.array(z.string()),
    }),
  }),
  missingInformation: z.array(z.string()),
  followUpQuestions: z.array(z.string()),
  disclaimer: z.string(),
});

const outputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    decision: sprayDecisionResultSchema,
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

export type CheckSprayTimingInput = z.infer<typeof inputSchema>;
export type CheckSprayTimingOutput = z.infer<typeof outputSchema>;

export interface CheckSprayTimingDeps {
  fetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  geocodingFetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  timeoutMs?: number;
  now?: Date;
  env?: Record<string, string | undefined>;
  signingSecret?: string;
}

function buildLabelSpec(
  input: CheckSprayTimingInput,
  retrievedAt: string,
): SprayLabelSpec | null {
  const productName = input.productName?.trim();
  const explicitSourceType: LabelSourceType | undefined = input.labelSourceType;

  if (
    productName &&
    (!explicitSourceType ||
      explicitSourceType === "cibrc_verified" ||
      explicitSourceType === "manufacturer_label_verified")
  ) {
    const verified = lookupVerifiedLabelReference(
      input.crop,
      productName,
      retrievedAt,
    );
    if (verified) {
      // Only return verified CIBRC entry if farmer did not supply unverified overrides
      if (
        input.requiredDryWindowHours === undefined &&
        input.phiDays === undefined &&
        input.reiHours === undefined &&
        input.maxWindSpeedKmh === undefined
      ) {
        return verified;
      }
      // Mixed verified PHI + farmer-reported dry window -> mark farmer_reported so it cannot auto-authorize
      return {
        ...verified,
        phiDays: input.phiDays ?? verified.phiDays,
        requiredDryWindowHours:
          input.requiredDryWindowHours ?? verified.requiredDryWindowHours,
        reiHours: input.reiHours ?? verified.reiHours,
        maxWindSpeedKmh: input.maxWindSpeedKmh ?? verified.maxWindSpeedKmh,
        sourceType: "farmer_reported",
        sourceReference: `${verified.sourceReference} + farmer-supplied label details`,
      };
    }
  }

  const hasAnyLabelValue =
    Boolean(productName) ||
    input.phiDays !== undefined ||
    input.requiredDryWindowHours !== undefined ||
    input.reiHours !== undefined ||
    input.maxWindSpeedKmh !== undefined;

  if (!hasAnyLabelValue) {
    return null;
  }

  const convention: PhiCountingConvention =
    input.phiCountingConvention ?? "elapsed_calendar_days";

  return {
    productName: productName || "Unspecified product",
    activeIngredient: null,
    formulation: input.formulation?.trim() || null,
    crop: input.crop.trim(),
    phiDays: input.phiDays ?? null,
    phiCountingConvention: convention,
    requiredDryWindowHours: input.requiredDryWindowHours ?? null,
    reiHours: input.reiHours ?? null,
    maxWindSpeedKmh: input.maxWindSpeedKmh ?? null,
    sourceType: explicitSourceType ?? "farmer_reported",
    sourceReference:
      input.labelSourceReference?.trim() ||
      (explicitSourceType === "whatsapp_forward"
        ? "Unverified WhatsApp forward"
        : "Farmer-reported product label"),
    publishedOrUpdatedAt: null,
    retrievedAt,
  };
}

async function resolveOptionalFarmLocation(
  input: CheckSprayTimingInput,
  deps: CheckSprayTimingDeps,
  env: Record<string, string | undefined>,
): Promise<
  | { ok: true; location: FarmLocation | null }
  | Extract<CheckSprayTimingOutput, { ok: false }>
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

  // Never silently treat device or env location as farm location.
  return { ok: true, location: null };
}

export async function executeCheckSprayTiming(
  input: CheckSprayTimingInput,
  deps: CheckSprayTimingDeps = {},
): Promise<CheckSprayTimingOutput> {
  const now = deps.now ?? new Date();
  const env = deps.env ?? process.env;
  const label = buildLabelSpec(input, now.toISOString());

  const locRes = await resolveOptionalFarmLocation(input, deps, env);
  if (!locRes.ok) {
    return locRes;
  }

  let weatherBrief = null;
  let hourlyForecast24h = undefined;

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
    hourlyForecast24h = weatherRes.bundle.forecast?.hourly24h;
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

  const decision = evaluateSprayTiming(
    {
      crop: input.crop,
      proposedSprayTimeIso: input.proposedSprayTimeIso,
      label,
      harvest: {
        isReadyForHarvest: input.isReadyForHarvest ?? null,
        expectedHarvestDate: input.expectedHarvestDate ?? null,
        spoilageDeadlineDays: input.spoilageDeadlineDays ?? null,
        quantityDescription: input.quantityDescription ?? null,
      },
      weatherBrief,
      hourlyForecast24h,
      externalWeatherReports: externalReports,
    },
    now,
  );

  return { ok: true, decision };
}

export default defineTool({
  description:
    "Deterministically evaluate WHEN it is safe to spray a pesticide based on verified label PHI/dry-window restrictions, harvest schedule/spoilage urgency, and weather forecast risk/disagreements. Never recommends which pesticide to buy or diagnoses crop disease.",
  inputSchema,
  outputSchema,
  async execute(input) {
    return executeCheckSprayTiming(input);
  },
});
