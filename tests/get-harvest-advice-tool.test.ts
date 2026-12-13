import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeAdvisorStatus } from "../agent/tools/advisor_status.ts";
import { executeGetHarvestAdvice } from "../agent/tools/get_harvest_advice.ts";

const NOW = new Date("2026-04-05T08:00:00+05:30");
const TEST_SECRET = "test-harvest-location-signing-secret-32chars";

function createMockOpenMeteoPayload(options?: {
  latitude?: number;
  longitude?: number;
  obsRainMm?: number;
  hourlyRainMm?: number;
  hourlyProbPct?: number;
}) {
  // 2026-04-05T08:00:00+05:30 = 1775356200
  const baseHourUnix = Math.floor(NOW.getTime() / 1000);
  const baseDayUnix = baseHourUnix - 8 * 3600;
  const hourlyTimes = Array.from({ length: 26 }, (_, i) => baseHourUnix - 3600 + i * 3600);
  const dailyTimes = Array.from({ length: 7 }, (_, i) => baseDayUnix + i * 86_400);

  return {
    latitude: options?.latitude ?? 25.6,
    longitude: options?.longitude ?? 85.1,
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
      temperature_2m: 28,
      relative_humidity_2m: 45,
      precipitation: options?.obsRainMm ?? 0,
      wind_speed_10m: 8,
      wind_direction_10m: 90,
    },
    hourly_units: {
      time: "unixtime",
      temperature_2m: "°C",
      relative_humidity_2m: "%",
      precipitation_probability: "%",
      precipitation: "mm",
      wind_speed_10m: "km/h",
      wind_direction_10m: "°",
    },
    hourly: {
      time: hourlyTimes,
      temperature_2m: hourlyTimes.map(() => 29),
      relative_humidity_2m: hourlyTimes.map(() => 45),
      precipitation_probability: hourlyTimes.map((_, i) =>
        i === 0 ? 5 : (options?.hourlyProbPct ?? 5),
      ),
      precipitation: hourlyTimes.map((_, i) =>
        i === 0 ? (options?.obsRainMm ?? 0) : (options?.hourlyRainMm ?? 0),
      ),
      wind_speed_10m: hourlyTimes.map(() => 8),
      wind_direction_10m: hourlyTimes.map(() => 90),
    },
    daily_units: {
      time: "unixtime",
      temperature_2m_max: "°C",
      temperature_2m_min: "°C",
      precipitation_sum: "mm",
      precipitation_probability_max: "%",
      wind_speed_10m_max: "km/h",
      wind_gusts_10m_max: "km/h",
    },
    daily: {
      time: dailyTimes,
      temperature_2m_max: dailyTimes.map(() => 34),
      temperature_2m_min: dailyTimes.map(() => 20),
      precipitation_sum: dailyTimes.map(() => 0),
      precipitation_probability_max: dailyTimes.map(() => 5),
      wind_speed_10m_max: dailyTimes.map(() => 12),
      wind_gusts_10m_max: dailyTimes.map(() => 18),
    },
  };
}

describe("Harvest Eve Tool Integration (H4)", () => {
  it("1. clarifies rice vs paddy before any geocoding or weather fetch", async () => {
    let fetchCalls = 0;
    const res = await executeGetHarvestAdvice(
      { crop: "rice", state: "Bihar" },
      {
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("{}", { status: 200 });
        },
        now: NOW,
      },
    );

    assert.equal(fetchCalls, 0);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.advice.outcome, "INSUFFICIENT_INFORMATION");
      assert.equal(res.advice.requiresPaddyClarification, true);
      assert.match(res.advice.followUpQuestion ?? "", /paddy \(dhan\)/i);
    }
  });

  it("2. rejects unsupported crop before any location or weather fetch", async () => {
    let fetchCalls = 0;
    const res = await executeGetHarvestAdvice(
      { crop: "sugarcane" },
      {
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("{}", { status: 200 });
        },
        now: NOW,
      },
    );

    assert.equal(fetchCalls, 0);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.advice.outcome, "INSUFFICIENT_INFORMATION");
      assert.equal(res.advice.crop, null);
    }
  });

  it("3. returns MISSING_LOCATION without calling fetch when location is omitted", async () => {
    let fetchCalls = 0;
    const res = await executeGetHarvestAdvice(
      { crop: "wheat", state: "Bihar" },
      {
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("{}", { status: 200 });
        },
        now: NOW,
      },
    );

    assert.equal(fetchCalls, 0);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.errorCode, "MISSING_LOCATION");
    }
  });

  it("4. never treats unconfirmed GPS coordinates as confirmed farm location", async () => {
    let fetchCalls = 0;
    const res = await executeGetHarvestAdvice(
      {
        crop: "wheat",
        state: "Bihar",
        latitude: 25.59,
        longitude: 85.13,
        isConfirmedFarmLocation: false,
        farmerMaturityStatus: "ready",
      },
      {
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("{}", { status: 200 });
        },
        now: NOW,
      },
    );

    assert.equal(fetchCalls, 0);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.advice.locationConfirmed, false);
      assert.equal(res.advice.outcome, "INSUFFICIENT_INFORMATION");
      assert.ok(res.advice.missingInformation.includes("confirmed_farm_location"));
    }
  });

  it("5. supports two-turn village geocoding confirmation and signed candidate verification", async () => {
    const geocodingFetch: typeof fetch = async () =>
      Response.json(
        {
          results: [
            {
              id: 1,
              name: "Haveli",
              latitude: 18.52,
              longitude: 73.85,
              elevation: 560,
              feature_code: "PPL",
              country_code: "IN",
              country: "India",
              admin1: "Maharashtra",
              admin2: "Pune",
              admin3: "Haveli",
              timezone: "Asia/Kolkata",
            },
          ],
        },
        { status: 200 },
      );

    const turn1 = await executeGetHarvestAdvice(
      {
        crop: "onion",
        village: "Haveli",
        district: "Pune",
        state: "Maharashtra",
        farmerMaturityStatus: "ready",
      },
      {
        geocodingFetchImpl: geocodingFetch,
        fetchImpl: async () =>
          Response.json(
            createMockOpenMeteoPayload({ latitude: 18.52, longitude: 73.85 }),
            { status: 200 },
          ),
        now: NOW,
        signingSecret: TEST_SECRET,
      },
    );

    assert.equal(turn1.ok, false);
    if (turn1.ok) return;
    assert.equal(turn1.errorCode, "LOCATION_NEEDS_CONFIRMATION");
    assert.ok(turn1.candidates && turn1.candidates.length === 1);

    const turn2 = await executeGetHarvestAdvice(
      {
        crop: "onion",
        state: "Maharashtra",
        farmerMaturityStatus: "ready",
        originalQuery: turn1.originalQuery,
        confirmedCandidate: turn1.candidates![0],
      },
      {
        geocodingFetchImpl: geocodingFetch,
        fetchImpl: async () =>
          Response.json(
            createMockOpenMeteoPayload({ latitude: 18.52, longitude: 73.85 }),
            { status: 200 },
          ),
        now: NOW,
        signingSecret: TEST_SECRET,
      },
    );

    assert.equal(turn2.ok, true, JSON.stringify(turn2));
    if (turn2.ok) {
      assert.equal(turn2.advice.locationConfirmed, true);
      assert.equal(turn2.advice.outcome, "HARVEST_NOW", JSON.stringify(turn2.advice));
      assert.equal(turn2.advice.dataQuality.weatherFreshness, "fresh");
      assert.ok(
        turn2.advice.maturitySummary?.calendarProvenance.every(
          (c) => c.provenance === "estimated",
        ),
      );
    }
  });

  it("6. never returns HARVEST_NOW when weather is favourable but maturity is unconfirmed", async () => {
    const res = await executeGetHarvestAdvice(
      {
        crop: "wheat",
        state: "Bihar",
        sowingDate: "120 days ago",
        latitude: 25.59,
        longitude: 85.13,
        isConfirmedFarmLocation: true,
      },
      {
        fetchImpl: async () => Response.json(createMockOpenMeteoPayload(), { status: 200 }),
        now: NOW,
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.advice.outcome, "CROP_MATURITY_UNCONFIRMED");
      assert.ok(res.advice.followUpQuestion);
    }
  });

  it("7. handles weather outage safely as INSUFFICIENT_INFORMATION without leaking URLs", async () => {
    const res = await executeGetHarvestAdvice(
      {
        crop: "paddy",
        state: "Bihar",
        latitude: 25.59,
        longitude: 85.13,
        isConfirmedFarmLocation: true,
        farmerMaturityStatus: "ready",
      },
      {
        fetchImpl: async () => new Response("Gateway Timeout", { status: 504 }),
        now: NOW,
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.advice.outcome, "INSUFFICIENT_INFORMATION");
      assert.equal(res.advice.dataQuality.weatherStatus, "unavailable");
      assert.ok(!JSON.stringify(res).includes("api.open-meteo.com"));
    }
  });

  it("8. advisor_status reports harvestCalendar capability without network calls", async () => {
    const status = await executeAdvisorStatus({ includeDataSources: true }, { env: {} });
    assert.equal(status.status, "ready");
    assert.equal(status.dataSources?.harvestCalendar, "maharashtra_bihar_estimated");
  });
});
