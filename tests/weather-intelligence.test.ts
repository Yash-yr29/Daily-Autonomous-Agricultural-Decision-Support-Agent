import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildWeatherBrief,
  type HourlyForecastPoint,
  type NormalizedWeatherBundle,
  type WeatherSourceMetadata,
} from "../agent/lib/weather/index.ts";

// MOCK DATA FOR UNIT TESTS ONLY — NOT LIVE WEATHER DATA
function createMockSource(
  overrides: Partial<WeatherSourceMetadata> = {},
): WeatherSourceMetadata {
  return {
    provider: "open-meteo",
    modelName: null,
    fetchedAt: "2026-12-11T08:30:00+05:30",
    forecastIssuedAt: "2026-12-11T08:00:00+05:30",
    sourceReference: "mock://open-meteo/forecast",
    freshness: "fresh",
    availableVariables: [
      "temperatureC",
      "precipitationMm",
      "precipitationProbabilityPct",
      "relativeHumidityPct",
      "windSpeedKmh",
    ],
    missingVariables: ["solarRadiationWm2"],
    ...overrides,
  };
}

function createHourly24h(
  baseMs: number,
  overrideAt: Record<number, Partial<HourlyForecastPoint>> = {},
): HourlyForecastPoint[] {
  return Array.from({ length: 24 }, (_, i) => {
    const dt = new Date(baseMs + i * 3_600_000);
    // Format as +05:30 ISO string
    const ist = new Date(dt.getTime() + 19_800_000);
    const yyyy = ist.getUTCFullYear();
    const mm = String(ist.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(ist.getUTCDate()).padStart(2, "0");
    const hh = String(ist.getUTCHours()).padStart(2, "0");
    return {
      validAt: `${yyyy}-${mm}-${dd}T${hh}:00:00+05:30`,
      temperatureC: 22 + (i % 8),
      precipitationMm: 0,
      precipitationProbabilityPct: 10,
      relativeHumidityPct: 60,
      windSpeedKmh: 12,
      windGustKmh: null,
      windDirectionDeg: 270,
      cloudCoverPct: null,
      solarRadiationWm2: null,
      ...overrideAt[i],
    };
  });
}

function createMockBundle(
  hourlyOverride: Record<number, Partial<HourlyForecastPoint>> = {},
): NormalizedWeatherBundle {
  const baseMs = Date.parse("2026-12-11T09:00:00+05:30");
  const source = createMockSource();
  return {
    location: {
      latitude: 18.5204,
      longitude: 73.8567,
      village: "Haveli",
      block: "Haveli",
      district: "Pune",
      state: "Maharashtra",
      precision: "gps",
      locationSource: "mock-gps",
    },
    observation: {
      temperatureC: 21.5,
      rainfallMm: 0,
      relativeHumidityPct: 70,
      windSpeedKmh: 10,
      windGustKmh: null,
      windDirectionDeg: 270,
      observedAt: "2026-12-11T08:00:00+05:30",
      source: createMockSource({ forecastIssuedAt: null }),
    },
    forecast: {
      issuedAt: "2026-12-11T08:00:00+05:30",
      retrievedAt: "2026-12-11T08:30:00+05:30",
      validFrom: "2026-12-11T09:00:00+05:30",
      validTo: "2026-12-18T09:00:00+05:30",
      hourly24h: createHourly24h(baseMs, hourlyOverride),
      daily7d: [
        {
          date: "2026-12-11",
          validFrom: "2026-12-11T00:00:00+05:30",
          validTo: "2026-12-12T00:00:00+05:30",
          temperatureMinC: 16.0,
          temperatureMaxC: 30.0,
          precipitationMm: 0,
          precipitationProbabilityPct: 10,
          relativeHumidityPct: null,
          windSpeedKmh: 15,
          windGustKmh: 24,
          windDirectionDeg: null,
          cloudCoverPct: null,
          solarRadiationWm2: null,
        },
        {
          date: "2026-12-12",
          validFrom: "2026-12-12T00:00:00+05:30",
          validTo: "2026-12-13T00:00:00+05:30",
          temperatureMinC: 14.5,
          temperatureMaxC: 33.5,
          precipitationMm: 2,
          precipitationProbabilityPct: 30,
          relativeHumidityPct: null,
          windSpeedKmh: 14,
          windGustKmh: 21,
          windDirectionDeg: null,
          cloudCoverPct: null,
          solarRadiationWm2: null,
        },
      ],
      source,
    },
    warnings: [],
    sources: [source],
    quality: {
      status: "high",
      reasons: ["Mock weather bundle is fresh."],
      missingVariables: ["solarRadiationWm2"],
      sourceDisagreements: [],
    },
  };
}

describe("Phase W3: Weather Intelligence Engine", () => {
  const now = new Date("2026-12-11T08:30:00+05:30");

  it("computes 6h, 12h, and 24h rain windows and distinguishes probability from amount", () => {
    const bundle = createMockBundle({
      2: { precipitationProbabilityPct: 45, precipitationMm: 0.2 },
      8: { precipitationProbabilityPct: 80, precipitationMm: 4.5 },
      15: { precipitationProbabilityPct: 60, precipitationMm: 10.0 },
    });

    const brief = buildWeatherBrief(bundle, {}, now);
    assert.equal(brief.rainOutlook.windows.next6h.maxProbabilityPct, 45);
    assert.equal(brief.rainOutlook.windows.next6h.totalExpectedRainfallMm, 0.2);

    assert.equal(brief.rainOutlook.windows.next12h.maxProbabilityPct, 80);
    assert.equal(brief.rainOutlook.windows.next12h.totalExpectedRainfallMm, 4.7);

    assert.equal(brief.rainOutlook.windows.next24h.maxProbabilityPct, 80);
    assert.equal(brief.rainOutlook.windows.next24h.totalExpectedRainfallMm, 14.7);
    assert.equal(
      brief.rainOutlook.firstMeaningfulRain?.validAt,
      bundle.forecast?.hourly24h[8].validAt,
    );
    assert.ok(brief.signals.some((s) => s.id === "HIGH_RAIN_PROBABILITY"));
    assert.equal(
      brief.signals.some((s) => s.id === "MODERATE_RAIN_PROBABILITY"),
      false,
    );
  });

  it("handles DST/timezone boundaries accurately when windowing hourly timestamps", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.forecast);
    bundle.forecast.validFrom = "2026-03-08T00:00:00-05:00";
    bundle.forecast.validTo = "2026-03-09T00:00:00-04:00";
    bundle.forecast.issuedAt = "2026-03-08T00:00:00-05:00";
    bundle.forecast.retrievedAt = "2026-03-08T00:30:00-05:00";
    bundle.forecast.source.fetchedAt = "2026-03-08T00:30:00-05:00";
    bundle.forecast.source.forecastIssuedAt = "2026-03-08T00:00:00-05:00";
    bundle.sources = [bundle.forecast.source];
    bundle.observation = null;
    bundle.forecast.daily7d = [];
    // Spring-forward: 01:00-05:00 -> 03:00-04:00 is 1 hour elapsed, 08:00-04:00 is 6 hours elapsed
    bundle.forecast.hourly24h = [
      {
        validAt: "2026-03-08T01:00:00-05:00",
        temperatureC: 8,
        precipitationMm: 1,
        precipitationProbabilityPct: 20,
        relativeHumidityPct: 70,
        windSpeedKmh: 10,
        windGustKmh: null,
        windDirectionDeg: 180,
        cloudCoverPct: null,
        solarRadiationWm2: null,
      },
      {
        validAt: "2026-03-08T03:00:00-04:00",
        temperatureC: 9,
        precipitationMm: 2,
        precipitationProbabilityPct: 30,
        relativeHumidityPct: 72,
        windSpeedKmh: 12,
        windGustKmh: null,
        windDirectionDeg: 180,
        cloudCoverPct: null,
        solarRadiationWm2: null,
      },
      {
        validAt: "2026-03-08T08:00:00-04:00",
        temperatureC: 12,
        precipitationMm: 5,
        precipitationProbabilityPct: 60,
        relativeHumidityPct: 65,
        windSpeedKmh: 14,
        windGustKmh: null,
        windDirectionDeg: 180,
        cloudCoverPct: null,
        solarRadiationWm2: null,
      },
    ];

    const brief = buildWeatherBrief(
      bundle,
      {},
      new Date("2026-03-08T00:45:00-05:00"),
    );
    // 08:00-04:00 is exactly +6h after 01:00-05:00, so next6h [0, 6h) excludes it
    assert.equal(brief.rainOutlook.windows.next6h.hourCount, 2);
    assert.equal(brief.rainOutlook.windows.next6h.totalExpectedRainfallMm, 3);
    assert.equal(brief.rainOutlook.windows.next12h.hourCount, 3);
    assert.equal(brief.rainOutlook.windows.next12h.totalExpectedRainfallMm, 8);
  });

  it("computes wind maximum and preserves null gusts without fabricating values", () => {
    const bundle = createMockBundle({
      4: { windSpeedKmh: 34, windGustKmh: null },
    });
    const brief = buildWeatherBrief(bundle, {}, now);
    assert.equal(brief.wind.maxForecastSpeed24hKmh, 34);
    assert.equal(brief.wind.maxForecastGust24hKmh, null);
    assert.ok(brief.signals.some((s) => s.id === "HIGH_WIND"));
  });

  it("computes 24h and 7d temperature extrema and triggers HIGH_TEMPERATURE", () => {
    const bundle = createMockBundle({
      5: { temperatureC: 39.2 },
    });
    const brief = buildWeatherBrief(bundle, {}, now);
    assert.equal(brief.temperature.forecast24hMaxC?.value, 39.2);
    assert.equal(brief.temperature.forecast7dMinC?.value, 14.5);
    assert.equal(brief.temperature.forecast7dMaxC?.value, 33.5);
    assert.ok(brief.signals.some((s) => s.id === "HIGH_TEMPERATURE"));
  });

  it("preserves null values without coercing missing hours to zero", () => {
    const bundle = createMockBundle({
      0: { precipitationMm: null, precipitationProbabilityPct: null },
      1: { precipitationMm: 2.0, precipitationProbabilityPct: 40 },
    });
    const brief = buildWeatherBrief(bundle, {}, now);
    assert.equal(brief.rainOutlook.windows.next6h.isPartial, true);
    assert.equal(brief.rainOutlook.windows.next6h.missingHoursCount, 1);
    assert.equal(brief.rainOutlook.windows.next6h.totalExpectedRainfallMm, 2);
  });

  it("flags stale data and emits INSUFFICIENT_WEATHER_DATA", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.observation);
    assert.ok(bundle.forecast);
    bundle.observation.source.freshness = "stale";
    bundle.forecast.source.freshness = "stale";
    bundle.sources = [bundle.forecast.source];
    const staleNow = new Date("2026-12-12T12:00:00+05:30");
    const brief = buildWeatherBrief(bundle, {}, staleNow);
    assert.equal(brief.dataQuality.status, "low");
    assert.ok(
      brief.signals.some((s) => s.id === "INSUFFICIENT_WEATHER_DATA"),
    );
    assert.ok(brief.dataQuality.warnings.some((w) => w.includes("stale")));
  });

  it("handles insufficient data when observation and forecast are null", () => {
    const bundle = createMockBundle();
    bundle.observation = null;
    bundle.forecast = null;
    bundle.quality.status = "insufficient";
    const brief = buildWeatherBrief(bundle, {}, now);
    assert.equal(brief.dataQuality.status, "insufficient");
    assert.ok(
      brief.signals.some((s) => s.id === "INSUFFICIENT_WEATHER_DATA"),
    );
  });

  it("rejects contradictory/invalid bundles into INSUFFICIENT_WEATHER_DATA", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.observation);
    bundle.observation.rainfallMm = -5; // invalid
    const brief = buildWeatherBrief(bundle, {}, now);
    assert.equal(brief.dataQuality.status, "insufficient");
    assert.equal(brief.signals[0].id, "INSUFFICIENT_WEATHER_DATA");
  });

  it("evaluates exact threshold boundaries deterministically", () => {
    const atThreshold = createMockBundle({
      0: {
        precipitationProbabilityPct: 40, // exact moderate threshold
        windSpeedKmh: 30, // exact high wind threshold
        temperatureC: 38, // exact high temp threshold
      },
    });
    const brief = buildWeatherBrief(atThreshold, {}, now);
    assert.ok(
      brief.signals.some((s) => s.id === "MODERATE_RAIN_PROBABILITY"),
    );
    assert.ok(brief.signals.some((s) => s.id === "HIGH_WIND"));
    assert.ok(brief.signals.some((s) => s.id === "HIGH_TEMPERATURE"));

    const belowThreshold = createMockBundle({
      0: {
        precipitationProbabilityPct: 39.9,
        windSpeedKmh: 29.9,
        temperatureC: 37.9,
      },
    });
    // Ensure no other hour exceeds 29°C
    const briefBelow = buildWeatherBrief(belowThreshold, {}, now);
    assert.equal(briefBelow.signals.length, 0);
  });

  it("produces identical deterministic output for identical inputs", () => {
    const bundle = createMockBundle({
      3: { precipitationProbabilityPct: 75, precipitationMm: 26 },
    });
    const a = buildWeatherBrief(bundle, {}, now);
    const b = buildWeatherBrief(bundle, {}, now);
    assert.deepEqual(a, b);
  });
});
