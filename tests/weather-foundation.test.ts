import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_FORECAST_FRESHNESS,
  DEFAULT_OBSERVATION_FRESHNESS,
  evaluateDataFreshness,
  normalizePercentage,
  normalizeRainfallMm,
  normalizeTemperatureC,
  normalizeWindDirectionDeg,
  normalizeWindSpeedKmh,
  validateFarmLocation,
  validateNormalizedWeatherBundle,
  validateSourceMetadata,
  validateWeatherForecast,
  validateWeatherObservation,
  type NormalizedWeatherBundle,
  type WeatherSourceMetadata,
} from "../agent/lib/weather/index.ts";

// MOCK DATA FOR UNIT TESTS ONLY — NOT LIVE WEATHER DATA
function createMockSource(
  overrides: Partial<WeatherSourceMetadata> = {},
): WeatherSourceMetadata {
  return {
    provider: "imd",
    modelName: "IMD-GFS-12km",
    fetchedAt: "2026-12-11T08:30:00+05:30",
    forecastIssuedAt: "2026-12-11T05:30:00+05:30",
    sourceReference: "mock://imd/station/pune-43063",
    freshness: "fresh",
    availableVariables: [
      "temperatureC",
      "rainfallMm",
      "relativeHumidityPct",
      "windSpeedKmh",
      "windGustKmh",
      "windDirectionDeg",
    ],
    missingVariables: ["solarRadiationWm2"],
    ...overrides,
  };
}

// MOCK DATA FOR UNIT TESTS ONLY — NOT LIVE WEATHER DATA
function createMockBundle(): NormalizedWeatherBundle {
  const source = createMockSource();
  return {
    location: {
      latitude: 18.5204,
      longitude: 73.8567,
      village: "Haveli",
      block: "Haveli",
      district: "Pune",
      state: "Maharashtra",
      elevationMeters: 560,
      precision: "gps",
      locationSource: "mock-gps-sensor",
    },
    observation: {
      temperatureC: 21.4,
      rainfallMm: 0,
      relativeHumidityPct: 74,
      windSpeedKmh: 9.5,
      windGustKmh: 14.2,
      windDirectionDeg: 270,
      observedAt: "2026-12-11T08:00:00+05:30",
      source: createMockSource({
        forecastIssuedAt: null,
        modelName: null,
        sourceReference: "mock://imd/aws/pune-01",
      }),
    },
    forecast: {
      issuedAt: "2026-12-11T05:30:00+05:30",
      retrievedAt: "2026-12-11T08:30:00+05:30",
      validFrom: "2026-12-11T09:00:00+05:30",
      validTo: "2026-12-18T09:00:00+05:30",
      hourly24h: [
        {
          validAt: "2026-12-11T09:00:00+05:30",
          temperatureC: 23.1,
          precipitationMm: 0.2,
          precipitationProbabilityPct: 20,
          relativeHumidityPct: 68,
          windSpeedKmh: 10.0,
          windGustKmh: 16.0,
          windDirectionDeg: 280,
          cloudCoverPct: 35,
          solarRadiationWm2: null,
        },
        {
          validAt: "2026-12-11T10:00:00+05:30",
          temperatureC: 25.0,
          precipitationMm: 0,
          precipitationProbabilityPct: 10,
          relativeHumidityPct: 60,
          windSpeedKmh: 11.2,
          windGustKmh: 18.0,
          windDirectionDeg: 285,
          cloudCoverPct: 25,
          solarRadiationWm2: 520,
        },
      ],
      daily7d: [
        {
          date: "2026-12-11",
          validFrom: "2026-12-11T09:00:00+05:30",
          validTo: "2026-12-12T09:00:00+05:30",
          temperatureMinC: 16.5,
          temperatureMaxC: 29.2,
          precipitationMm: 0.2,
          precipitationProbabilityPct: 20,
          relativeHumidityPct: 62,
          windSpeedKmh: 11.0,
          windGustKmh: 19.0,
          windDirectionDeg: 280,
          cloudCoverPct: 30,
          solarRadiationWm2: null,
        },
      ],
      source,
    },
    warnings: [
      {
        warningType: "thunderstorm",
        severity: "advisory",
        description: "Mock advisory: isolated light rain possible in evening.",
        affectedArea: "Pune District",
        issuedAt: "2026-12-11T06:00:00+05:30",
        validFrom: "2026-12-11T15:00:00+05:30",
        validTo: "2026-12-11T21:00:00+05:30",
        issuingAuthority: "IMD Regional Meteorological Centre (Mock)",
      },
    ],
    sources: [source],
    quality: {
      status: "high",
      reasons: ["Mock primary IMD source is fresh and covers core variables."],
      missingVariables: ["solarRadiationWm2"],
      sourceDisagreements: [],
    },
  };
}

describe("Phase W1: Weather Data Foundation", () => {
  it("accepts a valid normalized weather bundle", () => {
    const bundle = createMockBundle();
    const result = validateNormalizedWeatherBundle(
      bundle,
      "2026-12-11T08:45:00+05:30",
    );
    assert.equal(result.ok, true);
  });

  it("preserves missing optional variables as null without coercing to zero", () => {
    assert.equal(normalizeTemperatureC(null, "fahrenheit"), null);
    assert.equal(normalizeRainfallMm(undefined, "inches"), null);
    assert.equal(normalizeWindSpeedKmh(null, "ms"), null);
    assert.equal(normalizeWindDirectionDeg(undefined), null);
    assert.equal(normalizePercentage(null, "fraction"), null);

    const bundle = createMockBundle();
    assert.ok(bundle.observation);
    bundle.observation.rainfallMm = null;
    bundle.observation.windGustKmh = null;
    const res = validateWeatherObservation(bundle.observation);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.rainfallMm, null);
      assert.equal(res.value.windGustKmh, null);
    }
  });

  it("rejects invalid coordinates and incomplete village/block precision", () => {
    const badLat = validateFarmLocation({
      latitude: 95,
      longitude: 73.8,
      precision: "gps",
      locationSource: "mock-gps",
    });
    assert.equal(badLat.ok, false);

    const badLon = validateFarmLocation({
      latitude: 18.5,
      longitude: -181,
      precision: "gps",
      locationSource: "mock-gps",
    });
    assert.equal(badLon.ok, false);

    const missingVillage = validateFarmLocation({
      latitude: 18.5,
      longitude: 73.8,
      precision: "village",
      locationSource: "mock-lookup",
    });
    assert.equal(missingVillage.ok, false);
  });

  it("rejects invalid timestamps and missing timezone offsets", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.observation);
    bundle.observation.observedAt = "2026-12-11 08:00:00"; // missing T and timezone
    const res = validateWeatherObservation(bundle.observation);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.field === "observation.observedAt"));
    }
  });

  it("rejects out-of-range percentages (< 0 or > 100)", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.observation);
    bundle.observation.relativeHumidityPct = 105;
    const res = validateWeatherObservation(bundle.observation);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(
        res.errors.some((e) => e.field === "observation.relativeHumidityPct"),
      );
    }
  });

  it("rejects negative rainfall", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.observation);
    bundle.observation.rainfallMm = -1.5;
    const res = validateWeatherObservation(bundle.observation);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.field === "observation.rainfallMm"));
    }
  });

  it("rejects invalid wind speed, gust < speed, and out-of-range direction", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.observation);
    bundle.observation.windSpeedKmh = 25;
    bundle.observation.windGustKmh = 15; // gust < sustained wind
    bundle.observation.windDirectionDeg = 360; // must be [0, 360)
    const res = validateWeatherObservation(bundle.observation);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.field === "observation.windGustKmh"));
      assert.ok(
        res.errors.some((e) => e.field === "observation.windDirectionDeg"),
      );
    }
  });

  it("rejects missing or non-increasing hourly timestamps", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.forecast);
    bundle.forecast.hourly24h[1].validAt = bundle.forecast.hourly24h[0].validAt;
    const res = validateWeatherForecast(bundle.forecast);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(
        res.errors.some((e) => e.field === "forecast.hourly24h[1].validAt"),
      );
    }
  });

  it("rejects incorrect forecast validity periods", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.forecast);
    bundle.forecast.validTo = bundle.forecast.validFrom;
    const res = validateWeatherForecast(bundle.forecast);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.field === "forecast.validTo"));
    }
  });

  it("normalizes provider units accurately", () => {
    assert.equal(normalizeTemperatureC(68, "fahrenheit"), 20);
    assert.equal(normalizeTemperatureC(293.15, "kelvin"), 20);
    assert.equal(normalizeRainfallMm(1, "inches"), 25.4);
    assert.equal(normalizeRainfallMm(2.5, "cm"), 25);
    assert.equal(normalizeWindSpeedKmh(10, "ms"), 36);
    assert.equal(normalizeWindSpeedKmh(10, "knots"), 18.52);
    assert.equal(normalizeWindDirectionDeg("SW"), 225);
    assert.equal(normalizeWindDirectionDeg(360), 0);
    assert.equal(normalizePercentage(0.75, "fraction"), 75);
  });

  it("detects stale observation and forecast data", () => {
    const obsFreshness = evaluateDataFreshness(
      "2026-12-11T03:00:00+05:30",
      "2026-12-11T08:30:00+05:30",
      DEFAULT_OBSERVATION_FRESHNESS,
    );
    assert.equal(obsFreshness, "stale");

    const staleMarkedFresh = validateSourceMetadata(
      createMockSource({
        forecastIssuedAt: "2026-12-10T10:00:00+05:30",
        freshness: "fresh",
      }),
      "source",
      "2026-12-11T08:30:00+05:30",
      DEFAULT_FORECAST_FRESHNESS,
    );
    assert.equal(staleMarkedFresh.ok, false);
  });

  it("rejects incomplete source metadata", () => {
    const res = validateSourceMetadata(
      createMockSource({ provider: "", sourceReference: "  " }),
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.field === "source.provider"));
      assert.ok(res.errors.some((e) => e.field === "source.sourceReference"));
    }
  });

  it("handles coordinate boundaries and non-finite coordinates", () => {
    assert.equal(
      validateFarmLocation({
        latitude: -90,
        longitude: 180,
        precision: "gps",
        locationSource: "mock-gps",
      }).ok,
      true,
    );
    assert.equal(
      validateFarmLocation({
        latitude: Number.NaN,
        longitude: 73.8,
        precision: "gps",
        locationSource: "mock-gps",
      }).ok,
      false,
    );
  });

  it("preserves missing hourly values as null and rejects negative hourly values", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.forecast);
    bundle.forecast.hourly24h[0].temperatureC = null;
    bundle.forecast.hourly24h[0].precipitationMm = null;
    bundle.forecast.hourly24h[0].precipitationProbabilityPct = null;
    bundle.forecast.hourly24h[0].windSpeedKmh = null;
    bundle.forecast.hourly24h[0].windGustKmh = null;
    assert.equal(validateWeatherForecast(bundle.forecast).ok, true);

    bundle.forecast.hourly24h[0].precipitationMm = -0.1;
    bundle.forecast.hourly24h[0].solarRadiationWm2 = -10;
    const negRes = validateWeatherForecast(bundle.forecast);
    assert.equal(negRes.ok, false);
    if (!negRes.ok) {
      assert.ok(
        negRes.errors.some(
          (e) => e.field === "forecast.hourly24h[0].precipitationMm",
        ),
      );
      assert.ok(
        negRes.errors.some(
          (e) => e.field === "forecast.hourly24h[0].solarRadiationWm2",
        ),
      );
    }
  });

  it("rejects negative percentages, negative wind speed, and decreasing hourly timestamps", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.observation);
    bundle.observation.relativeHumidityPct = -1;
    bundle.observation.windSpeedKmh = -5;
    const obsRes = validateWeatherObservation(bundle.observation);
    assert.equal(obsRes.ok, false);
    if (!obsRes.ok) {
      assert.ok(
        obsRes.errors.some((e) => e.field === "observation.relativeHumidityPct"),
      );
      assert.ok(obsRes.errors.some((e) => e.field === "observation.windSpeedKmh"));
    }

    assert.ok(bundle.forecast);
    bundle.forecast.hourly24h[1].validAt = "2026-12-11T08:55:00+05:30";
    const fcRes = validateWeatherForecast(bundle.forecast);
    assert.equal(fcRes.ok, false);
  });

  it("rejects invalid calendar dates (Feb 30) and invalid timezone offsets", () => {
    const bundle = createMockBundle();
    assert.ok(bundle.observation);
    bundle.observation.observedAt = "2026-02-30T08:00:00Z";
    assert.equal(validateWeatherObservation(bundle.observation).ok, false);

    bundle.observation.observedAt = "2026-12-11T08:00:00+25:00";
    assert.equal(validateWeatherObservation(bundle.observation).ok, false);
  });

  it("normalizes boundary unit conversions including 359.96 deg -> 0", () => {
    assert.equal(normalizeTemperatureC(32, "fahrenheit"), 0);
    assert.equal(normalizeTemperatureC(273.15, "kelvin"), 0);
    assert.equal(normalizeTemperatureC(-40, "fahrenheit"), -40);
    assert.equal(normalizeWindDirectionDeg(359.96), 0);
    assert.equal(normalizeWindDirectionDeg(-90), 270);
    assert.equal(normalizePercentage(0, "fraction"), 0);
    assert.equal(normalizePercentage(1, "fraction"), 100);
  });

  it("requires quality.status 'insufficient' when both observation and forecast are null", () => {
    const bundle = createMockBundle();
    bundle.observation = null;
    bundle.forecast = null;
    bundle.quality.status = "high";
    const res = validateNormalizedWeatherBundle(bundle);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.field === "quality.status"));
    }
  });
});
