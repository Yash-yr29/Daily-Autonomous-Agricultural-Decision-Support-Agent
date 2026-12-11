import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeGetWeatherBrief } from "../agent/tools/get_weather_brief.ts";

// MOCK OPEN-METEO PAYLOADS FOR OFFLINE TOOL TESTS — NO LIVE NETWORK CALLS
function createMockOpenMeteoPayload() {
  const baseHourUnix = 1796956200; // 2026-12-11T08:00:00+05:30
  const baseDayUnix = 1796927400; // 2026-12-11T00:00:00+05:30
  const hourlyTimes = Array.from({ length: 24 }, (_, i) => baseHourUnix + i * 3600);
  const dailyTimes = Array.from({ length: 7 }, (_, i) => baseDayUnix + i * 86_400);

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
      temperature_2m: 22.0,
      relative_humidity_2m: 65,
      precipitation: 0,
      wind_speed_10m: 10,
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
    },
    hourly: {
      time: hourlyTimes,
      temperature_2m: hourlyTimes.map((_, i) => 22 + (i % 5)),
      relative_humidity_2m: hourlyTimes.map(() => 65),
      precipitation_probability: hourlyTimes.map((_, i) => (i === 2 ? 75 : 15)),
      precipitation: hourlyTimes.map((_, i) => (i === 2 ? 3.2 : 0)),
      wind_speed_10m: hourlyTimes.map(() => 11),
      wind_direction_10m: hourlyTimes.map(() => 270),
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
      temperature_2m_max: dailyTimes.map(() => 29),
      temperature_2m_min: dailyTimes.map(() => 16),
      precipitation_sum: dailyTimes.map(() => 1),
      precipitation_probability_max: dailyTimes.map(() => 30),
      wind_speed_10m_max: dailyTimes.map(() => 14),
      wind_gusts_10m_max: dailyTimes.map(() => 22),
    },
  };
}

describe("Phase W4: get_weather_brief Eve Tool", () => {
  const now = new Date("2026-12-11T03:00:00Z"); // 08:30 IST

  it("executes successfully with explicit coordinates and returns a structured WeatherBrief", async () => {
    const res = await executeGetWeatherBrief(
      {
        latitude: 18.5204,
        longitude: 73.8567,
        village: "Haveli",
        district: "Pune",
        state: "Maharashtra",
      },
      {
        now,
        env: {},
        fetchImpl: async () =>
          new Response(JSON.stringify(createMockOpenMeteoPayload()), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.brief.location.locationSource, "user-input");
      assert.equal(res.brief.location.village, "Haveli");
      assert.equal(res.brief.temperature.currentC, 22);
      assert.equal(res.brief.rainOutlook.windows.next6h.maxProbabilityPct, 75);
      assert.equal(res.brief.rainOutlook.windows.next6h.totalExpectedRainfallMm, 3.2);
      assert.ok(res.brief.signals.some((s) => s.id === "HIGH_RAIN_PROBABILITY"));
      assert.deepEqual(res.brief.officialWarnings, []);
    }
  });

  it("returns MISSING_LOCATION without network access when no coordinates are provided", async () => {
    let called = false;
    const res = await executeGetWeatherBrief(
      {},
      {
        env: {},
        fetchImpl: async () => {
          called = true;
          return new Response("{}");
        },
      },
    );

    assert.equal(called, false);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.errorCode, "MISSING_LOCATION");
    }
  });

  it("rejects partial and out-of-range coordinates before network access", async () => {
    let called = false;
    const mockFetch: typeof fetch = async () => {
      called = true;
      return new Response("{}");
    };

    const partial = await executeGetWeatherBrief(
      { latitude: 18.5 },
      { env: {}, fetchImpl: mockFetch },
    );
    assert.equal(partial.ok, false);
    if (!partial.ok) assert.equal(partial.errorCode, "INVALID_LOCATION");

    const outOfRange = await executeGetWeatherBrief(
      { latitude: 95, longitude: 73.8 },
      { env: {}, fetchImpl: mockFetch },
    );
    assert.equal(outOfRange.ok, false);
    if (!outOfRange.ok) assert.equal(outOfRange.errorCode, "INVALID_LOCATION");
    assert.equal(called, false);
  });

  it("falls back to environment coordinates when input coordinates are omitted", async () => {
    const res = await executeGetWeatherBrief(
      {},
      {
        now,
        env: {
          FARM_LATITUDE: "18.5204",
          FARM_LONGITUDE: "73.8567",
          FARM_DISTRICT: "Pune",
        },
        fetchImpl: async () =>
          new Response(JSON.stringify(createMockOpenMeteoPayload()), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.brief.location.locationSource, "env-config");
      assert.equal(res.brief.location.district, "Pune");
    }
  });

  it("handles provider timeout cleanly", async () => {
    const res = await executeGetWeatherBrief(
      { latitude: 18.5204, longitude: 73.8567 },
      {
        timeoutMs: 20,
        env: {},
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      },
    );

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.errorCode, "TIMEOUT");
    }
  });

  it("sanitizes HTTP errors without leaking raw API bodies or internal diagnostics", async () => {
    const secretStack = "SECRET_DB_PASSWORD_OR_STACK_TRACE";
    const res = await executeGetWeatherBrief(
      { latitude: 18.5204, longitude: 73.8567 },
      {
        env: {},
        fetchImpl: async () => new Response(secretStack, { status: 502 }),
      },
    );

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.errorCode, "HTTP_ERROR");
      assert.equal(res.message.includes(secretStack), false);
      assert.equal("diagnostics" in res, false);
    }
  });

  it("preserves stale data warnings and INSUFFICIENT_WEATHER_DATA signal", async () => {
    // Ask with `now` 24 hours after the payload's current.time
    const staleNow = new Date("2026-12-12T04:00:00Z");
    const res = await executeGetWeatherBrief(
      { latitude: 18.5204, longitude: 73.8567 },
      {
        now: staleNow,
        env: {},
        fetchImpl: async () =>
          new Response(JSON.stringify(createMockOpenMeteoPayload()), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.brief.dataQuality.status, "low");
      assert.ok(
        res.brief.dataQuality.warnings.some((w) => w.includes("stale")),
      );
      assert.ok(
        res.brief.signals.some((s) => s.id === "INSUFFICIENT_WEATHER_DATA"),
      );
    }
  });
});
