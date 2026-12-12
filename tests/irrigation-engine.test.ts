import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateIrrigationDecision,
  type FarmerIrrigationInput,
  type IrrigationDecisionInput,
} from "../agent/lib/irrigation/index.ts";
import type {
  FarmLocation,
  HourlyForecastPoint,
  NormalizedWeatherBundle,
} from "../agent/lib/weather/index.ts";

const NOW = new Date("2026-12-12T08:00:00+05:30");

const MOCK_LOCATION: FarmLocation = {
  latitude: 18.5204,
  longitude: 73.8567,
  village: "Haveli",
  block: "Haveli",
  district: "Pune",
  state: "Maharashtra",
  precision: "gps",
  locationSource: "browser_gps",
};

function createMockWeatherBundle(options?: {
  hourlyCount?: number;
  hourlyEt0NullIndices?: number[];
  omitHourlyEt0?: boolean;
  dailyEt0?: number | null;
  hourlyRainMm?: number;
  hourlyRainProbPct?: number;
  obsRainMm?: number;
  freshness?: "fresh" | "aging" | "stale";
  qualityStatus?: "high" | "moderate" | "insufficient";
}): NormalizedWeatherBundle {
  const hourlyCount = options?.hourlyCount ?? 24;
  const freshness = options?.freshness ?? "fresh";
  const retrievedAt = "2026-12-12T08:00:00+05:30";
  const issuedAt =
    freshness === "stale"
      ? "2026-12-11T10:00:00+05:30"
      : "2026-12-12T07:00:00+05:30";

  const hourly24h: HourlyForecastPoint[] = Array.from(
    { length: hourlyCount },
    (_, i) => {
      const validAt = new Date(NOW.getTime() + i * 3_600_000).toISOString();
      const et0Null =
        options?.omitHourlyEt0 || options?.hourlyEt0NullIndices?.includes(i);
      return {
        validAt,
        temperatureC: 26,
        precipitationMm: options?.hourlyRainMm ?? 0,
        precipitationProbabilityPct: options?.hourlyRainProbPct ?? 10,
        relativeHumidityPct: 55,
        windSpeedKmh: 8,
        windGustKmh: 14,
        windDirectionDeg: 270,
        cloudCoverPct: null,
        solarRadiationWm2: null,
        et0Mm: et0Null ? null : 0.2,
      };
    },
  );

  const daily7d = Array.from({ length: 7 }, (_, i) => {
    const startMs = Date.parse("2026-12-12T00:00:00+05:30") + i * 86_400_000;
    const endMs = startMs + 86_400_000;
    const dateStr = new Date(startMs + 19_800_000).toISOString().slice(0, 10);
    return {
      date: dateStr,
      validFrom: new Date(startMs).toISOString(),
      validTo: new Date(endMs).toISOString(),
      temperatureMinC: 16,
      temperatureMaxC: 30,
      precipitationMm: (options?.hourlyRainMm ?? 0) * 24,
      precipitationProbabilityPct: options?.hourlyRainProbPct ?? 10,
      relativeHumidityPct: null,
      windSpeedKmh: 12,
      windGustKmh: 20,
      windDirectionDeg: null,
      cloudCoverPct: null,
      solarRadiationWm2: null,
      et0Mm: options?.dailyEt0 === undefined ? 4.5 : options.dailyEt0,
    };
  });

  return {
    location: MOCK_LOCATION,
    observation: {
      temperatureC: 24,
      rainfallMm: options?.obsRainMm ?? 0,
      relativeHumidityPct: 60,
      windSpeedKmh: 7,
      windGustKmh: 12,
      windDirectionDeg: 265,
      observedAt: "2026-12-12T07:45:00+05:30",
      source: {
        provider: "open-meteo",
        modelName: null,
        fetchedAt: retrievedAt,
        forecastIssuedAt: null,
        sourceReference: "open-meteo:/v1/forecast#current",
        freshness: "fresh",
        availableVariables: ["temperatureC", "rainfallMm"],
        missingVariables: [],
      },
    },
    forecast: {
      issuedAt,
      retrievedAt,
      validFrom: daily7d[0].validFrom,
      validTo: daily7d[6].validTo,
      hourly24h,
      daily7d,
      source: {
        provider: "open-meteo",
        modelName: null,
        fetchedAt: retrievedAt,
        forecastIssuedAt: issuedAt,
        sourceReference: "open-meteo:/v1/forecast#hourly+daily",
        freshness,
        availableVariables: ["temperatureC", "precipitationMm", "et0Mm"],
        missingVariables: [],
      },
    },
    warnings: [],
    sources: [],
    quality: {
      status: options?.qualityStatus ?? "high",
      reasons: [],
      missingVariables: [],
      sourceDisagreements: [],
    },
  };
}

function createBaseFarmerInput(
  overrides?: Partial<FarmerIrrigationInput>,
): FarmerIrrigationInput {
  return {
    cropRaw: "Tomato",
    crop: "tomato",
    plantingDate: "2026-10-20", // ~53 days -> development stage
    plantingMethod: "transplanting",
    soilCondition: "dry",
    waterAvailability: "available",
    stateRaw: "Maharashtra",
    state: "maharashtra",
    ...overrides,
  };
}

function evaluateWithDefaults(
  overrides?: Partial<IrrigationDecisionInput>,
) {
  return evaluateIrrigationDecision({
    farmerInput: createBaseFarmerInput(),
    rootZoneCondition: "dry",
    locationConfirmed: true,
    location: MOCK_LOCATION,
    weatherBundle: createMockWeatherBundle(),
    now: NOW,
    ...overrides,
  });
}

describe("M3.2 — Irrigation Decision Engine", () => {
  it("1. dry topsoil + high ETc + unknown root-zone condition returns CONDITIONAL_OPPORTUNITY", () => {
    const res = evaluateWithDefaults({
      rootZoneCondition: "not_checked",
    });
    assert.equal(res.outcome, "CONDITIONAL_OPPORTUNITY");
    assert.equal(res.precedenceRule, "P9_MISSING_ROOT_ZONE_CHECK");
  });

  it("2. dry topsoil + confirmed root-zone dryness + complete hourly ET0 + available water returns IRRIGATION_RECOMMENDED", () => {
    const res = evaluateWithDefaults({
      rootZoneCondition: "dry",
    });
    assert.equal(res.outcome, "IRRIGATION_RECOMMENDED");
    assert.equal(res.precedenceRule, "P11_STRICT_CRITERIA_SATISFIED");
    assert.ok(res.waterBalance?.hourly24h?.etcRangeMm !== null);
    assert.equal(res.waterBalance?.hourly24h?.isSoilWaterDeficit, false);
    assert.match(res.explanation.decisionRationale, /atmospheric demand/i);
    assert.match(res.explanation.decisionRationale, /exact irrigation volume/i);
  });

  it("3. missing rootZoneCondition with otherwise perfect weather returns CONDITIONAL_OPPORTUNITY", () => {
    const res = evaluateWithDefaults({
      rootZoneCondition: undefined,
    });
    assert.equal(res.outcome, "CONDITIONAL_OPPORTUNITY");
    assert.ok(
      res.explanation.nextChecksForFarmer.some((c) =>
        c.toLowerCase().includes("below the surface"),
      ),
    );
  });

  it("4. stale heavy-rain forecast + paddy standing water (mid_season) must NOT trigger forecast-based EXCESS_WATER_CONCERN", () => {
    const staleHeavyBundle = createMockWeatherBundle({
      freshness: "stale",
      hourlyRainMm: 2.0, // 48 mm over 24h -> HEAVY_RAINFALL_EXPECTED if fresh
      hourlyRainProbPct: 90,
    });
    const res = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        cropRaw: "Dhan",
        crop: "rice_paddy",
        plantingDate: "2026-09-25", // ~78 days -> mid_season
        soilCondition: "standing_water",
        stateRaw: "Bihar",
        state: "bihar",
      }),
      paddyPractice: "continuous_flooding",
      weatherBundle: staleHeavyBundle,
    });
    assert.equal(res.outcome, "INSUFFICIENT_INFORMATION");
    assert.equal(res.precedenceRule, "P5_STALE_OR_MISSING_WEATHER");
  });

  it("5. farmer-reported standing water in Tomato with missing weather still flags EXCESS_WATER_CONCERN", () => {
    const res = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        cropRaw: "Tomato",
        crop: "tomato",
        soilCondition: "standing_water",
      }),
      weatherBundle: null,
      weatherBrief: null,
    });
    assert.equal(res.outcome, "EXCESS_WATER_CONCERN");
    assert.equal(res.precedenceRule, "P2_NON_PADDY_STANDING_WATER");
  });

  it("6. non-paddy standing water frames as potential concern without diagnosing waterlogging or prescribing drainage", () => {
    const res = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        cropRaw: "Onion",
        crop: "onion",
        soilCondition: "standing_water",
      }),
    });
    assert.equal(res.outcome, "EXCESS_WATER_CONCERN");
    assert.match(res.explanation.decisionRationale, /does not diagnose waterlogging/i);
    assert.match(
      res.explanation.decisionRationale,
      /does not automatically prescribe drainage/i,
    );
  });

  it("7. hourly ET0 with missing intervals marks partial and blocks IRRIGATION_RECOMMENDED", () => {
    const res = evaluateWithDefaults({
      weatherBundle: createMockWeatherBundle({
        hourlyEt0NullIndices: [2, 3, 4, 5],
      }),
    });
    assert.equal(res.outcome, "CONDITIONAL_OPPORTUNITY");
    assert.equal(res.waterBalance?.hourly24h?.et0Coverage, "partial");
    assert.equal(res.waterBalance?.hourly24h?.isPartial, true);
    assert.equal(res.waterBalance?.hourly24h?.missingEt0Hours, 4);
    assert.equal(res.waterBalance?.hourly24h?.coveredEt0Hours, 20);
  });

  it("8. daily ET0 fallback is informational_estimate and never satisfies hourly ET0 for IRRIGATION_RECOMMENDED", () => {
    const res = evaluateWithDefaults({
      weatherBundle: createMockWeatherBundle({
        omitHourlyEt0: true,
        dailyEt0: 4.5,
      }),
    });
    assert.equal(res.outcome, "CONDITIONAL_OPPORTUNITY");
    assert.equal(res.waterBalance?.hourly24h?.et0Coverage, "missing");
    assert.equal(res.waterBalance?.hourly24h?.etcRangeMm, null);
    assert.equal(res.waterBalance?.dailyInformational?.provenance, "informational_estimate");
    assert.equal(
      res.waterBalance?.dailyInformational?.satisfiesHourlyEt0Requirement,
      false,
    );
    assert.ok(res.waterBalance?.dailyInformational?.etcRangeMm !== null);
  });

  it("9. ETc and rainfall use the exact same [windowStart, windowEnd) period and never label ETc - rain as measured deficit", () => {
    const res = evaluateWithDefaults({
      weatherBundle: createMockWeatherBundle({
        hourlyRainMm: 0.0,
        dailyEt0: 5.0,
      }),
    });
    const h = res.waterBalance?.hourly24h;
    assert.ok(h);
    assert.equal(h.windowStart, NOW.toISOString());
    assert.equal(h.windowEnd, new Date(NOW.getTime() + 24 * 3_600_000).toISOString());
    assert.equal(h.isSoilWaterDeficit, false);
    assert.equal(h.effectiveRainfallUncertain, true);
  });

  it("10. conflicting farmer NOT_RAINING vs provider_reported current rain and forecast_derived previous-hour rain returns WAIT_AND_REASSESS", () => {
    const res = evaluateWithDefaults({
      farmerReportedRainfall: "NOT_RAINING",
      weatherBundle: createMockWeatherBundle({ obsRainMm: 2.4 }),
      previousHourForecastDerived: {
        validAt: "2026-12-12T07:00:00+05:30",
        temperatureC: 23,
        precipitationMm: 1.8,
        precipitationProbabilityPct: 80,
        relativeHumidityPct: 75,
        windSpeedKmh: 6,
        windGustKmh: 10,
        windDirectionDeg: 270,
        cloudCoverPct: null,
        solarRadiationWm2: null,
        et0Mm: 0.1,
      },
    });
    assert.equal(res.outcome, "WAIT_AND_REASSESS");
    assert.equal(res.precedenceRule, "P7_CONFLICTING_EVIDENCE");
    assert.ok(
      res.conflicts.some(
        (c) => c.code === "CONFLICT_FARMER_NO_RAIN_VS_PROVIDER_CURRENT",
      ),
    );
    assert.ok(
      res.conflicts.some(
        (c) => c.code === "CONFLICT_PREVIOUS_HOUR_FORECAST_DERIVED_VS_FARMER",
      ),
    );
  });

  it("11. dry topsoil with moist subsurface root zone returns WAIT_AND_REASSESS", () => {
    const res = evaluateWithDefaults({
      rootZoneCondition: "moist",
    });
    assert.equal(res.outcome, "WAIT_AND_REASSESS");
    assert.ok(
      res.conflicts.some((c) => c.code === "SUBSURFACE_MOISTURE_PRESENT"),
    );
  });

  it("12. high rain probability with 0 mm expected rain does NOT satisfy water demand or trigger rain hold", () => {
    const res = evaluateWithDefaults({
      weatherBundle: createMockWeatherBundle({
        hourlyRainMm: 0,
        hourlyRainProbPct: 80,
      }),
    });
    assert.equal(res.outcome, "IRRIGATION_RECOMMENDED");
    assert.equal(
      res.conflicts.some((c) => c.code === "UPCOMING_FORECAST_RAIN_HOLD"),
      false,
    );
  });

  it("13. unavailable water never recommends irrigation", () => {
    const res = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        waterAvailability: "unavailable",
      }),
    });
    assert.equal(res.outcome, "WAIT_AND_REASSESS");
    assert.equal(res.precedenceRule, "P6_UNAVAILABLE_WATER");
  });

  it("14. unknown water availability blocks IRRIGATION_RECOMMENDED", () => {
    const res = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        waterAvailability: "unknown",
      }),
    });
    assert.equal(res.outcome, "CONDITIONAL_OPPORTUNITY");
    assert.equal(res.precedenceRule, "P10_MISSING_OR_PARTIAL_PREREQUISITE");
  });

  it("15. paddy standing water in mid_season without heavy rain returns WAIT_AND_REASSESS", () => {
    const res = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        cropRaw: "Paddy",
        crop: "rice_paddy",
        plantingDate: "2026-09-25", // ~78 days -> mid_season
        soilCondition: "standing_water",
        stateRaw: "Bihar",
        state: "bihar",
      }),
      paddyPractice: "continuous_flooding",
    });
    assert.equal(res.outcome, "WAIT_AND_REASSESS");
    assert.equal(res.precedenceRule, "P8_MOISTURE_OR_RAIN_HOLD");
  });

  it("16. paddy standing water in estimated late_season triggers potential EXCESS_WATER_CONCERN with harvest confirmation prompt", () => {
    const res = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        cropRaw: "Paddy",
        crop: "rice_paddy",
        plantingDate: "2026-08-20", // ~114 days -> late_season
        soilCondition: "standing_water",
        stateRaw: "Bihar",
        state: "bihar",
      }),
    });
    assert.equal(res.outcome, "EXCESS_WATER_CONCERN");
    assert.equal(res.precedenceRule, "P3_PADDY_STANDING_WATER_LATE_SEASON");
    assert.ok(
      res.explanation.nextChecksForFarmer.some((c) =>
        c.toLowerCase().includes("approaching harvest"),
      ),
    );
  });

  it("17. unconfirmed temporary GPS (locationConfirmed: false) returns INSUFFICIENT_INFORMATION", () => {
    const res = evaluateWithDefaults({
      locationConfirmed: false,
    });
    assert.equal(res.outcome, "INSUFFICIENT_INFORMATION");
    assert.equal(res.precedenceRule, "P3_UNCONFIRMED_LOCATION");
  });

  it("18. drooping/yellowing leaves in fieldOverview never infer plant disease", () => {
    const res = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        fieldOverview: "Some lower leaves look yellowing and drooping in the afternoon",
      }),
    });
    const combinedText = [
      res.explanation.decisionRationale,
      ...res.explanation.knownFacts,
      ...res.explanation.estimatedItems,
      ...res.explanation.nextChecksForFarmer,
    ].join(" ");
    assert.match(combinedText, /no disease diagnosis/i);
    assert.doesNotMatch(combinedText, /fungicide|pesticide|blight|wilt disease/i);
  });

  it("19. M3.6.1: non-paddy standing water with unconfirmed location returns EXCESS_WATER_CONCERN with farmer-reported framing", () => {
    const res = evaluateWithDefaults({
      locationConfirmed: false,
      farmerInput: createBaseFarmerInput({
        cropRaw: "Tomato",
        crop: "tomato",
        soilCondition: "standing_water",
      }),
      weatherBundle: null,
      weatherBrief: null,
    });
    assert.equal(res.outcome, "EXCESS_WATER_CONCERN");
    assert.equal(res.precedenceRule, "P2_NON_PADDY_STANDING_WATER");
    assert.match(res.explanation.decisionRationale, /farmer-reported/i);
    assert.match(res.explanation.decisionRationale, /not independently verified/i);
    assert.match(res.explanation.decisionRationale, /does not diagnose waterlogging/i);
    assert.match(
      res.explanation.decisionRationale,
      /does not automatically prescribe drainage/i,
    );
  });

  it("20. M3.6.1: unsupported crop and paddy standing water with unconfirmed location do NOT bypass validation or paddy rules", () => {
    const unsupported = evaluateWithDefaults({
      locationConfirmed: false,
      farmerInput: createBaseFarmerInput({
        cropRaw: "Sugarcane",
        crop: null,
        soilCondition: "standing_water",
      }),
      weatherBundle: null,
    });
    assert.equal(unsupported.outcome, "INSUFFICIENT_INFORMATION");
    assert.equal(unsupported.precedenceRule, "P1_MISSING_OR_UNSUPPORTED_CROP");

    const paddyUnconfirmed = evaluateWithDefaults({
      locationConfirmed: false,
      farmerInput: createBaseFarmerInput({
        cropRaw: "Dhan",
        crop: "rice_paddy",
        soilCondition: "standing_water",
      }),
      weatherBundle: null,
    });
    assert.equal(paddyUnconfirmed.outcome, "INSUFFICIENT_INFORMATION");
    assert.equal(paddyUnconfirmed.precedenceRule, "P3_UNCONFIRMED_LOCATION");
  });

  it("21. M3.6.2: relative_days allows IRRIGATION_RECOMMENDED while approximate/unknown/ambiguous planting dates cap at CONDITIONAL_OPPORTUNITY", () => {
    const relativeRes = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        plantingDate: "35 days ago",
      }),
    });
    assert.equal(relativeRes.outcome, "IRRIGATION_RECOMMENDED");
    assert.equal(relativeRes.plantingDateInfo?.precision, "relative_days");

    const approxRes = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        plantingDate: "first week of November",
      }),
    });
    assert.equal(approxRes.outcome, "CONDITIONAL_OPPORTUNITY");
    assert.equal(approxRes.precedenceRule, "P10_MISSING_OR_PARTIAL_PREREQUISITE");
    assert.equal(approxRes.plantingDateInfo?.isApproximate, true);
    assert.equal(approxRes.plantingDateInfo?.exactYmd, null);

    const unknownRes = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        plantingDate: "I don't remember the exact date",
      }),
    });
    assert.equal(unknownRes.outcome, "CONDITIONAL_OPPORTUNITY");
    assert.equal(unknownRes.plantingDateInfo?.precision, "unknown");

    // Safety precedence: standing water still triggers EXCESS_WATER_CONCERN even with approximate date
    const standingWaterApprox = evaluateWithDefaults({
      farmerInput: createBaseFarmerInput({
        plantingDate: "around 10 November",
        soilCondition: "standing_water",
      }),
    });
    assert.equal(standingWaterApprox.outcome, "EXCESS_WATER_CONCERN");
    assert.equal(standingWaterApprox.precedenceRule, "P2_NON_PADDY_STANDING_WATER");
  });
});
