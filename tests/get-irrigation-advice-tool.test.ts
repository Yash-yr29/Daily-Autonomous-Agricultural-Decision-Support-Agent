import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  executeGetIrrigationAdvice,
  type GetIrrigationAdviceOutput,
} from "../agent/tools/get_irrigation_advice.ts";

const NOW = new Date("2026-12-12T08:00:00+05:30");
const TEST_SECRET = "test-location-signing-secret-at-least-32-chars";

function createMockOpenMeteoPayload(options?: {
  omitHourlyEt0?: boolean;
  dailyEt0?: number | null;
  obsRainMm?: number;
  hourlyRainMm?: number;
}) {
  // Base Unix timestamp: 2026-12-12T08:00:00+05:30 = 1797042600
  const baseHourUnix = 1797042600;
  // Midnight 2026-12-12T00:00:00+05:30 = 1797013800
  const baseDayUnix = 1797013800;

  // Include 1 past hour (index 0) + 25 future/current hours (index 1..25)
  const hourlyTimes = Array.from({ length: 26 }, (_, i) => baseHourUnix - 3600 + i * 3600);
  const dailyTimes = Array.from({ length: 7 }, (_, i) => baseDayUnix + i * 86_400);

  const hourlyRain = hourlyTimes.map((_, i) =>
    i === 0 ? (options?.obsRainMm ?? 0) : (options?.hourlyRainMm ?? 0),
  );

  return {
    latitude: 18.5,
    longitude: 73.875,
    timezone: "Asia/Kolkata",
    utc_offset_seconds: 19800,
    current_units: {
      time: "unixtime",
      temperature_2m: "°C",
      relative_humidity_2m: "%",
      precipitation: "mm",
      wind_speed_10m: "km/h",
      wind_direction_10m: "°",
    },
    current: {
      time: baseHourUnix,
      temperature_2m: 25.0,
      relative_humidity_2m: 58,
      precipitation: options?.obsRainMm ?? 0,
      wind_speed_10m: 8.0,
      wind_direction_10m: 270,
    },
    hourly_units: {
      time: "unixtime",
      temperature_2m: "°C",
      relative_humidity_2m: "%",
      precipitation_probability: "%",
      precipitation: "mm",
      wind_speed_10m: "km/h",
      wind_direction_10m: "°",
      ...(options?.omitHourlyEt0 ? {} : { et0_fao_evapotranspiration: "mm" }),
    },
    hourly: {
      time: hourlyTimes,
      temperature_2m: hourlyTimes.map(() => 26),
      relative_humidity_2m: hourlyTimes.map(() => 55),
      precipitation_probability: hourlyTimes.map(() => 10),
      precipitation: hourlyRain,
      wind_speed_10m: hourlyTimes.map(() => 8.5),
      wind_direction_10m: hourlyTimes.map(() => 270),
      ...(options?.omitHourlyEt0
        ? {}
        : { et0_fao_evapotranspiration: hourlyTimes.map(() => 0.2) }),
    },
    daily_units: {
      time: "unixtime",
      temperature_2m_max: "°C",
      temperature_2m_min: "°C",
      precipitation_sum: "mm",
      precipitation_probability_max: "%",
      wind_speed_10m_max: "km/h",
      wind_gusts_10m_max: "km/h",
      et0_fao_evapotranspiration: "mm",
    },
    daily: {
      time: dailyTimes,
      temperature_2m_max: dailyTimes.map(() => 30.0),
      temperature_2m_min: dailyTimes.map(() => 16.0),
      precipitation_sum: dailyTimes.map(() => (options?.hourlyRainMm ?? 0) * 24),
      precipitation_probability_max: dailyTimes.map(() => 10),
      wind_speed_10m_max: dailyTimes.map(() => 12.0),
      wind_gusts_10m_max: dailyTimes.map(() => 20.0),
      et0_fao_evapotranspiration: dailyTimes.map(() =>
        options?.dailyEt0 === undefined ? 4.4 : options.dailyEt0,
      ),
    },
  };
}

function createMockGeocodingPayload() {
  return {
    results: [
      {
        id: 1269920,
        name: "Haveli",
        latitude: 18.5204,
        longitude: 73.8567,
        elevation: 560,
        feature_code: "PPLA2",
        country_code: "IN",
        country: "India",
        admin1: "Maharashtra",
        admin2: "Pune",
        admin3: "Haveli",
        timezone: "Asia/Kolkata",
      },
    ],
  };
}

describe("M3.3 — get_irrigation_advice Eve Tool", () => {
  it("1 & 12. executes successfully with confirmed farm coordinates and validates output schema", async () => {
    let fetchCount = 0;
    const res = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        plantingDate: "2026-10-20",
        plantingMethod: "transplanting",
        soilCondition: "dry",
        rootZoneCondition: "dry",
        waterAvailability: "available",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
        state: "Maharashtra",
      },
      {
        now: NOW,
        fetchImpl: async () => {
          fetchCount += 1;
          return new Response(JSON.stringify(createMockOpenMeteoPayload()), {
            status: 200,
          });
        },
      },
    );

    assert.equal(fetchCount, 1); // Weather fetched only once
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.advice.outcome, "IRRIGATION_RECOMMENDED");
    assert.equal(res.advice.locationConfirmed, true);
    assert.equal(res.advice.waterBalance?.hourly24h?.et0Coverage, "complete");
    assert.ok(res.advice.waterBalance?.hourly24h?.etcRangeMm !== null);
  });

  it("2. returns MISSING_LOCATION without calling fetch when no location is provided", async () => {
    let called = false;
    const res = await executeGetIrrigationAdvice(
      { crop: "Tomato" },
      {
        now: NOW,
        fetchImpl: async () => {
          called = true;
          return new Response("{}", { status: 200 });
        },
      },
    );

    assert.equal(called, false);
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.errorCode, "MISSING_LOCATION");
  });

  it("3. supports village geocoding confirmation flow without auto-selecting candidate", async () => {
    const geocodeMock = async () =>
      new Response(JSON.stringify(createMockGeocodingPayload()), { status: 200 });

    const step1 = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        village: "Haveli",
        district: "Pune",
        state: "Maharashtra",
      },
      {
        now: NOW,
        signingSecret: TEST_SECRET,
        geocodingFetchImpl: geocodeMock,
        fetchImpl: async () => {
          throw new Error("Should not fetch weather before village confirmation");
        },
      },
    );

    assert.equal(step1.ok, false);
    if (step1.ok) return;
    assert.equal(step1.errorCode, "LOCATION_NEEDS_CONFIRMATION");
    assert.ok(step1.candidates && step1.candidates.length === 1);
    assert.ok(step1.originalQuery);

    const step2 = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        plantingDate: "2026-10-20",
        soilCondition: "dry",
        rootZoneCondition: "dry",
        waterAvailability: "available",
        originalQuery: step1.originalQuery,
        confirmedCandidate: step1.candidates[0],
      },
      {
        now: NOW,
        signingSecret: TEST_SECRET,
        geocodingFetchImpl: geocodeMock,
        fetchImpl: async () =>
          new Response(JSON.stringify(createMockOpenMeteoPayload()), { status: 200 }),
      },
    );

    assert.equal(step2.ok, true);
    if (!step2.ok) return;
    assert.equal(step2.advice.locationConfirmed, true);
    assert.equal(step2.advice.outcome, "IRRIGATION_RECOMMENDED");
  });

  it("4. never silently treats unconfirmed GPS coordinates as confirmed farm location", async () => {
    let weatherFetched = false;
    const res = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        soilCondition: "dry",
        rootZoneCondition: "dry",
        waterAvailability: "available",
        latitude: 18.5204,
        longitude: 73.8567,
        // isConfirmedFarmLocation omitted / false
      },
      {
        now: NOW,
        fetchImpl: async () => {
          weatherFetched = true;
          return new Response(JSON.stringify(createMockOpenMeteoPayload()), {
            status: 200,
          });
        },
      },
    );

    assert.equal(weatherFetched, false);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.advice.locationConfirmed, false);
    assert.equal(res.advice.outcome, "INSUFFICIENT_INFORMATION");
  });

  it("5, 6 & 13. handles weather timeout and HTTP 500 safely without leaking URLs or API keys", async () => {
    const secretUrl = "https://api.open-meteo.com/v1/forecast?secret_key=MY_SECRET_123";

    const timeoutRes = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
        soilCondition: "dry",
        rootZoneCondition: "dry",
        waterAvailability: "available",
      },
      {
        now: NOW,
        fetchImpl: async () => {
          const err = new Error(`Request to ${secretUrl} aborted`);
          err.name = "AbortError";
          throw err;
        },
      },
    );

    assert.equal(timeoutRes.ok, true);
    if (timeoutRes.ok) {
      assert.equal(timeoutRes.advice.outcome, "INSUFFICIENT_INFORMATION");
      assert.equal(timeoutRes.advice.dataQuality.weatherStatus, "unavailable");
      const serialized = JSON.stringify(timeoutRes);
      assert.doesNotMatch(serialized, /MY_SECRET_123/);
      assert.doesNotMatch(serialized, /secret_key/);
    }

    const httpRes = await executeGetIrrigationAdvice(
      {
        crop: "Wheat",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
        soilCondition: "dry",
      },
      {
        now: NOW,
        fetchImpl: async () =>
          new Response(`Internal upstream body with token=SECRET_TOKEN_XYZ`, {
            status: 500,
          }),
      },
    );

    assert.equal(httpRes.ok, true);
    if (httpRes.ok) {
      assert.equal(httpRes.advice.outcome, "INSUFFICIENT_INFORMATION");
      const serialized = JSON.stringify(httpRes);
      assert.doesNotMatch(serialized, /SECRET_TOKEN_XYZ/);
    }
  });

  it("7. preserves farmer-reported standing water EXCESS_WATER_CONCERN during weather outage", async () => {
    const res = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        soilCondition: "standing_water",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
      },
      {
        now: NOW,
        fetchImpl: async () => new Response("Service Unavailable", { status: 503 }),
      },
    );

    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.advice.outcome, "EXCESS_WATER_CONCERN");
    assert.equal(res.advice.dataQuality.weatherStatus, "unavailable");
    assert.ok(res.advice.warnings.some((w) => w.includes("Weather provider unavailable")));
  });

  it("8, 9 & 10. returns CONDITIONAL_OPPORTUNITY when root-zone, planting date, or hourly ET0 is missing", async () => {
    // Missing root-zone
    const noRootZone = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        plantingDate: "2026-10-20",
        soilCondition: "dry",
        waterAvailability: "available",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
      },
      {
        now: NOW,
        fetchImpl: async () =>
          new Response(JSON.stringify(createMockOpenMeteoPayload()), { status: 200 }),
      },
    );
    assert.equal(noRootZone.ok, true);
    if (noRootZone.ok) assert.equal(noRootZone.advice.outcome, "CONDITIONAL_OPPORTUNITY");

    // Missing planting date
    const noPlantingDate = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        soilCondition: "dry",
        rootZoneCondition: "dry",
        waterAvailability: "available",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
      },
      {
        now: NOW,
        fetchImpl: async () =>
          new Response(JSON.stringify(createMockOpenMeteoPayload()), { status: 200 }),
      },
    );
    assert.equal(noPlantingDate.ok, true);
    if (noPlantingDate.ok) {
      assert.equal(noPlantingDate.advice.outcome, "CONDITIONAL_OPPORTUNITY");
      assert.equal(noPlantingDate.advice.estimatedStage, null);
    }

    // Missing hourly ET0 (daily ET0 present -> informational_estimate)
    const noHourlyEt0 = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        plantingDate: "2026-10-20",
        soilCondition: "dry",
        rootZoneCondition: "dry",
        waterAvailability: "available",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
      },
      {
        now: NOW,
        fetchImpl: async () =>
          new Response(
            JSON.stringify(createMockOpenMeteoPayload({ omitHourlyEt0: true, dailyEt0: 4.6 })),
            { status: 200 },
          ),
      },
    );
    assert.equal(noHourlyEt0.ok, true);
    if (noHourlyEt0.ok) {
      assert.equal(noHourlyEt0.advice.outcome, "CONDITIONAL_OPPORTUNITY");
      assert.equal(
        noHourlyEt0.advice.waterBalance?.dailyInformational?.provenance,
        "informational_estimate",
      );
      assert.equal(
        noHourlyEt0.advice.waterBalance?.dailyInformational?.satisfiesHourlyEt0Requirement,
        false,
      );
    }
  });

  it("11. preserves conflict details and provenance timestamps between farmer and provider/forecast", async () => {
    const res: GetIrrigationAdviceOutput = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        plantingDate: "2026-10-20",
        soilCondition: "dry",
        rootZoneCondition: "dry",
        farmerReportedRainfall: "NOT_RAINING",
        waterAvailability: "available",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
      },
      {
        now: NOW,
        fetchImpl: async () =>
          new Response(
            JSON.stringify(createMockOpenMeteoPayload({ obsRainMm: 2.1 })),
            { status: 200 },
          ),
      },
    );

    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.advice.outcome, "WAIT_AND_REASSESS");
    assert.ok(
      res.advice.conflicts.some(
        (c) =>
          c.code === "CONFLICT_FARMER_NO_RAIN_VS_PROVIDER_CURRENT" &&
          c.streamA.provenance === "provider_reported" &&
          c.streamA.timestamp !== null,
      ),
    );
    assert.ok(
      res.advice.conflicts.some(
        (c) =>
          c.code === "CONFLICT_PREVIOUS_HOUR_FORECAST_DERIVED_VS_FARMER" &&
          c.streamA.provenance === "forecast_derived",
      ),
    );
  });

  it("14. M3.6.1: non-paddy standing water surfaces EXCESS_WATER_CONCERN even with missing location, pending village confirmation, or unconfirmed GPS (without fetching weather)", async () => {
    let weatherFetched = false;
    const noWeatherFetch = async () => {
      weatherFetched = true;
      return new Response("{}", { status: 200 });
    };

    // Missing location + Tomato standing_water
    const missingLocRes = await executeGetIrrigationAdvice(
      { crop: "Tomato", soilCondition: "standing_water" },
      { now: NOW, fetchImpl: noWeatherFetch },
    );
    assert.equal(weatherFetched, false);
    assert.equal(missingLocRes.ok, true);
    if (missingLocRes.ok) {
      assert.equal(missingLocRes.advice.outcome, "EXCESS_WATER_CONCERN");
      assert.equal(missingLocRes.advice.locationConfirmed, false);
      assert.equal(missingLocRes.advice.dataQuality.weatherStatus, "unavailable");
    }

    // Pending village confirmation + Onion standing_water
    const pendingVillageRes = await executeGetIrrigationAdvice(
      { crop: "Onion", soilCondition: "standing_water", village: "Haveli", state: "Maharashtra" },
      {
        now: NOW,
        signingSecret: TEST_SECRET,
        geocodingFetchImpl: async () =>
          new Response(JSON.stringify(createMockGeocodingPayload()), { status: 200 }),
        fetchImpl: noWeatherFetch,
      },
    );
    assert.equal(weatherFetched, false);
    assert.equal(pendingVillageRes.ok, true);
    if (pendingVillageRes.ok) {
      assert.equal(pendingVillageRes.advice.outcome, "EXCESS_WATER_CONCERN");
      assert.equal(pendingVillageRes.advice.locationConfirmed, false);
      assert.ok(
        pendingVillageRes.advice.warnings.some((w) => w.includes("confirmation is still pending")),
      );
    }

    // Unconfirmed GPS + Wheat standing_water
    const unconfirmedGpsRes = await executeGetIrrigationAdvice(
      {
        crop: "Wheat",
        soilCondition: "standing_water",
        latitude: 18.5204,
        longitude: 73.8567,
      },
      { now: NOW, fetchImpl: noWeatherFetch },
    );
    assert.equal(weatherFetched, false);
    assert.equal(unconfirmedGpsRes.ok, true);
    if (unconfirmedGpsRes.ok) {
      assert.equal(unconfirmedGpsRes.advice.outcome, "EXCESS_WATER_CONCERN");
      assert.equal(unconfirmedGpsRes.advice.locationConfirmed, false);
    }

    // Unsupported crop + standing_water + missing location must still reject/clarify location
    const unsupportedCropRes = await executeGetIrrigationAdvice(
      { crop: "Sugarcane", soilCondition: "standing_water" },
      { now: NOW, fetchImpl: noWeatherFetch },
    );
    assert.equal(unsupportedCropRes.ok, false);
    if (!unsupportedCropRes.ok) {
      assert.equal(unsupportedCropRes.errorCode, "MISSING_LOCATION");
    }
  });

  it("15. M3.6.2: supports natural relative and approximate planting dates in get_irrigation_advice without false precision", async () => {
    const relRes = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        plantingDate: "35 days ago",
        plantingMethod: "transplanting",
        soilCondition: "dry",
        rootZoneCondition: "dry",
        waterAvailability: "available",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
        state: "Maharashtra",
      },
      {
        now: NOW,
        fetchImpl: async () =>
          new Response(JSON.stringify(createMockOpenMeteoPayload()), { status: 200 }),
      },
    );
    assert.equal(relRes.ok, true);
    if (relRes.ok) {
      assert.equal(relRes.advice.outcome, "IRRIGATION_RECOMMENDED");
      assert.equal(relRes.advice.plantingDateInfo?.precision, "relative_days");
      assert.equal(relRes.advice.plantingDateInfo?.exactYmd, "2026-11-07");
    }

    const approxRes = await executeGetIrrigationAdvice(
      {
        crop: "Tomato",
        plantingDate: "first week of November",
        soilCondition: "dry",
        rootZoneCondition: "dry",
        waterAvailability: "available",
        latitude: 18.5204,
        longitude: 73.8567,
        isConfirmedFarmLocation: true,
        state: "Maharashtra",
      },
      {
        now: NOW,
        fetchImpl: async () =>
          new Response(JSON.stringify(createMockOpenMeteoPayload()), { status: 200 }),
      },
    );
    assert.equal(approxRes.ok, true);
    if (approxRes.ok) {
      assert.equal(approxRes.advice.outcome, "CONDITIONAL_OPPORTUNITY");
      assert.equal(approxRes.advice.plantingDateInfo?.isApproximate, true);
      assert.equal(approxRes.advice.plantingDateInfo?.exactYmd, null);
      assert.deepEqual(approxRes.advice.plantingDateInfo?.rangeYmd, {
        earliest: "2026-11-01",
        latest: "2026-11-07",
      });
    }
  });
});
