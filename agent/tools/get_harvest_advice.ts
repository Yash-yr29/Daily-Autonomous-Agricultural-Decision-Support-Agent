import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  evaluateHarvestDecision,
  normalizeHarvestCrop,
  requiresPaddyClarification,
  type HarvestDecisionResult,
} from "../lib/harvest/index.ts";
import {
  resolveLocation,
  type GeocodedLocationCandidate,
  type VillageQueryInput,
} from "../lib/location/index.ts";
import {
  fetchOpenMeteoWeather,
  validateFarmLocation,
  type FarmLocation,
  type NormalizedWeatherBundle,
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

const inputSchema = z.object({
  crop: z
    .string()
    .describe("Crop grown by the farmer (Tomato, Onion, Wheat, Rice, or Paddy/Dhan)."),
  sowingDate: z
    .string()
    .optional()
    .describe(
      "Optional sowing or transplanting date (YYYY-MM-DD, '120 days ago', 'first week of November'); omit if unknown.",
    ),
  approximateAgeDays: z
    .number()
    .optional()
    .describe("Optional approximate crop age in days if known."),
  farmerMaturityStatus: z
    .enum(["ready", "approaching", "not_ready", "not_sure"])
    .optional()
    .describe("Optional farmer-reported field maturity status."),
  maturityObservations: z
    .string()
    .optional()
    .describe("Optional plain-language maturity signs observed by the farmer."),
  requestedOperation: z
    .enum(["harvesting", "threshing", "onion_curing", "drying", "storage"])
    .optional()
    .describe("Optional specific harvest or post-harvest operation."),
  latitude: z.number().optional().describe("Farm latitude in decimal degrees [-90, 90]."),
  longitude: z.number().optional().describe("Farm longitude in decimal degrees [-180, 180]."),
  isConfirmedFarmLocation: z
    .boolean()
    .optional()
    .describe(
      "Set true only after the farmer explicitly confirms that these coordinates represent their farm.",
    ),
  village: z.string().optional().describe("Village or town name for geocoding lookup."),
  block: z.string().optional().describe("Optional block/taluka name."),
  district: z.string().optional().describe("Optional district name."),
  state: z.string().optional().describe("Optional state name (e.g., Maharashtra, Bihar)."),
  lastSprayDate: z
    .string()
    .optional()
    .describe("Optional last pesticide application date (YYYY-MM-DD) for post-spray PHI check."),
  phiDays: z
    .number()
    .nonnegative()
    .optional()
    .describe("Optional pre-harvest interval (PHI) in days."),
  phiProvenance: z
    .enum(["farmer_reported", "verified_label"])
    .optional()
    .describe("Provenance of the PHI value."),
  phiCountingConvention: z
    .enum(["elapsed_calendar_days", "clear_days"])
    .optional()
    .describe("Label counting convention for PHI."),
  countryCode: z.string().optional().describe("Optional 2-letter ISO country code (e.g., IN)."),
  originalQuery: villageQuerySchema
    .optional()
    .describe("Original village query returned by LOCATION_NEEDS_CONFIRMATION."),
  confirmedCandidate: geocodedCandidateSchema
    .optional()
    .describe("Exact candidate object confirmed by the farmer."),
});

const adviceSchema = z.object({
  outcome: z.enum([
    "HARVEST_NOW",
    "HARVEST_WINDOW_APPROACHING",
    "WAIT_FOR_BETTER_WEATHER",
    "WEATHER_RISK_WARNING",
    "CROP_MATURITY_UNCONFIRMED",
    "INSUFFICIENT_INFORMATION",
    "ACTIVE_PHI_RESTRICTION",
    "PHI_EXPIRY_UNKNOWN",
  ]),
  confidence: z.enum(["high", "medium", "low"]),
  crop: z.enum(["tomato", "onion", "wheat", "rice", "paddy"]).nullable(),
  cropRaw: z.string(),
  requiresPaddyClarification: z.boolean(),
  followUpQuestion: z.string().nullable(),
  locationConfirmed: z.boolean(),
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
  maturitySummary: z
    .object({
      status: z.enum([
        "farmer_reported_ready",
        "farmer_reported_approaching",
        "farmer_reported_not_ready",
        "age_estimated_window",
        "unconfirmed",
        "conflicting_evidence",
      ]),
      farmerReportedStatus: z.enum(["ready", "approaching", "not_ready", "not_sure"]).nullable(),
      farmerObservations: z.string().nullable(),
      sowingDerivedAgeDays: z.number().nullable(),
      farmerReportedAgeDays: z.number().nullable(),
      ageConflictDetected: z.boolean(),
      maturityConflictDetected: z.boolean(),
      calendarProvenance: z.array(
        z.object({
          seasonLabel: z.string(),
          harvestWindowLabel: z.string(),
          provenance: z.enum(["verified_regional", "estimated"]),
          sourceReference: z.string(),
        }),
      ),
    })
    .nullable(),
  operationAssessments: z.array(
    z.object({
      operation: z.enum(["harvesting", "threshing", "onion_curing", "drying", "storage"]),
      suitability: z.enum(["favourable", "caution", "unfavourable", "insufficient_data"]),
      summary: z.string(),
      capabilities: z.object({
        canAssessGrainMoisture: z.literal(false),
        canAssessSoilTrafficability: z.literal(false),
        canGuaranteeDrying: z.literal(false),
      }),
    }),
  ),
  dataQuality: z.object({
    weatherStatus: z.enum(["high", "moderate", "low", "insufficient", "unavailable"]),
    weatherFreshness: z.enum(["fresh", "aging", "stale", "unknown"]),
    observedAt: z.string().nullable(),
    forecastIssuedAt: z.string().nullable(),
    forecastRetrievedAt: z.string().nullable(),
    missingVariables: z.array(z.string()),
  }),
  reasons: z.array(z.string()),
  missingInformation: z.array(z.string()),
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

export type GetHarvestAdviceInput = z.infer<typeof inputSchema>;
export type GetHarvestAdviceOutput = z.infer<typeof outputSchema>;

export interface GetHarvestAdviceDeps {
  fetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  geocodingFetchImpl?: OpenMeteoClientOptions["fetchImpl"];
  timeoutMs?: number;
  now?: Date;
  env?: Record<string, string | undefined>;
  signingSecret?: string;
}

async function resolveHarvestLocation(
  input: GetHarvestAdviceInput,
  deps: GetHarvestAdviceDeps,
  env: Record<string, string | undefined>,
): Promise<
  | { ok: true; location: FarmLocation; locationConfirmed: boolean }
  | Extract<GetHarvestAdviceOutput, { ok: false }>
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
  decision: HarvestDecisionResult,
  location: FarmLocation | null,
  locationConfirmed: boolean,
  weatherBundle: NormalizedWeatherBundle | null,
  extraReasons: string[] = [],
): GetHarvestAdviceOutput {
  const weatherFreshness =
    weatherBundle?.forecast?.source.freshness ??
    weatherBundle?.observation?.source.freshness ??
    "unknown";

  return {
    ok: true,
    advice: {
      outcome: decision.outcome,
      confidence: decision.confidence,
      crop: decision.crop,
      cropRaw: decision.cropRaw,
      requiresPaddyClarification: decision.requiresPaddyClarification,
      followUpQuestion: decision.followUpQuestion,
      locationConfirmed,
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
      maturitySummary: decision.maturityAssessment
        ? {
            status: decision.maturityAssessment.status,
            farmerReportedStatus: decision.maturityAssessment.farmerReportedStatus,
            farmerObservations: decision.maturityAssessment.farmerObservations,
            sowingDerivedAgeDays: decision.maturityAssessment.sowingDerivedAgeDays,
            farmerReportedAgeDays: decision.maturityAssessment.farmerReportedAgeDays,
            ageConflictDetected: decision.maturityAssessment.ageConflictDetected,
            maturityConflictDetected: decision.maturityAssessment.maturityConflictDetected,
            calendarProvenance: decision.maturityAssessment.matchedSeasons.map((s) => ({
              seasonLabel: s.seasonLabel,
              harvestWindowLabel: s.harvestWindowLabel,
              provenance: s.provenance,
              sourceReference: s.sourceReference,
            })),
          }
        : null,
      operationAssessments: [...decision.operationAssessments],
      dataQuality: {
        weatherStatus: weatherBundle?.quality.status ?? "unavailable",
        weatherFreshness,
        observedAt: weatherBundle?.observation?.observedAt ?? null,
        forecastIssuedAt: weatherBundle?.forecast?.issuedAt ?? null,
        forecastRetrievedAt: weatherBundle?.forecast?.retrievedAt ?? null,
        missingVariables: weatherBundle?.quality.missingVariables ?? [],
      },
      reasons: [...decision.reasons, ...extraReasons],
      missingInformation: [...decision.missingInformation],
    },
  };
}

export async function executeGetHarvestAdvice(
  input: GetHarvestAdviceInput,
  deps: GetHarvestAdviceDeps = {},
): Promise<GetHarvestAdviceOutput> {
  const now = deps.now ?? new Date();
  const env = deps.env ?? process.env;

  // Resolve crop normalization and rice/paddy clarification before any location/weather fetch.
  const normalizedCrop = normalizeHarvestCrop(input.crop);
  if (!normalizedCrop || requiresPaddyClarification(normalizedCrop)) {
    const decision = evaluateHarvestDecision({
      crop: input.crop,
      state: input.state,
      sowingDate: input.sowingDate,
      lastSprayDate: input.lastSprayDate,
      phiDays: input.phiDays,
      phiProvenance: input.phiProvenance,
      phiCountingConvention: input.phiCountingConvention,
      approximateAgeDays: input.approximateAgeDays,
      farmerMaturityStatus: input.farmerMaturityStatus,
      maturityObservations: input.maturityObservations,
      requestedOperation: input.requestedOperation,
      asOfDate: now,
    });
    return mapDecisionToOutput(decision, null, false, null);
  }

  // Evaluate post-spray PHI restriction before location/weather lookup so active or unknown PHI is never hidden by MISSING_LOCATION.
  if (input.phiDays !== undefined || input.lastSprayDate !== undefined) {
    const phiDecision = evaluateHarvestDecision({
      crop: input.crop,
      state: input.state,
      sowingDate: input.sowingDate,
      lastSprayDate: input.lastSprayDate,
      phiDays: input.phiDays,
      phiProvenance: input.phiProvenance,
      phiCountingConvention: input.phiCountingConvention,
      approximateAgeDays: input.approximateAgeDays,
      farmerMaturityStatus: input.farmerMaturityStatus,
      maturityObservations: input.maturityObservations,
      requestedOperation: input.requestedOperation,
      isConfirmedFarmLocation: false,
      weather: null,
      asOfDate: now,
    });
    if (
      phiDecision.outcome === "ACTIVE_PHI_RESTRICTION" ||
      phiDecision.outcome === "PHI_EXPIRY_UNKNOWN"
    ) {
      return mapDecisionToOutput(phiDecision, null, false, null);
    }
  }

  const locResult = await resolveHarvestLocation(input, deps, env);
  if (!locResult.ok) {
    return locResult;
  }

  const effectiveState = input.state ?? locResult.location.state ?? undefined;

  if (!locResult.locationConfirmed) {
    const decision = evaluateHarvestDecision({
      crop: input.crop,
      state: effectiveState,
      sowingDate: input.sowingDate,
      lastSprayDate: input.lastSprayDate,
      phiDays: input.phiDays,
      phiProvenance: input.phiProvenance,
      phiCountingConvention: input.phiCountingConvention,
      approximateAgeDays: input.approximateAgeDays,
      farmerMaturityStatus: input.farmerMaturityStatus,
      maturityObservations: input.maturityObservations,
      requestedOperation: input.requestedOperation,
      isConfirmedFarmLocation: false,
      asOfDate: now,
    });
    return mapDecisionToOutput(decision, locResult.location, false, null);
  }

  let weatherBundle: NormalizedWeatherBundle | null = null;
  const extraReasons: string[] = [];

  const weatherResult = await fetchOpenMeteoWeather(locResult.location, {
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.timeoutMs,
    now,
  });

  if (weatherResult.ok) {
    weatherBundle = weatherResult.bundle;
  } else {
    extraReasons.push(`Weather retrieval unavailable (${weatherResult.error.code}).`);
  }

  const decision = evaluateHarvestDecision({
    crop: input.crop,
    state: effectiveState,
    sowingDate: input.sowingDate,
    lastSprayDate: input.lastSprayDate,
    phiDays: input.phiDays,
    phiProvenance: input.phiProvenance,
    phiCountingConvention: input.phiCountingConvention,
    approximateAgeDays: input.approximateAgeDays,
    farmerMaturityStatus: input.farmerMaturityStatus,
    maturityObservations: input.maturityObservations,
    requestedOperation: input.requestedOperation,
    isConfirmedFarmLocation: true,
    weather: weatherBundle,
    asOfDate: now,
  });

  return mapDecisionToOutput(
    decision,
    locResult.location,
    true,
    weatherBundle,
    extraReasons,
  );
}

export default defineTool({
  description:
    "Evaluate deterministic crop harvest timing and weather suitability for Tomato, Onion, Wheat, or Paddy/Dhan in Maharashtra and Bihar using confirmed farm location and Open-Meteo weather.",
  inputSchema,
  outputSchema,
  async execute(input) {
    return executeGetHarvestAdvice(input);
  },
});
