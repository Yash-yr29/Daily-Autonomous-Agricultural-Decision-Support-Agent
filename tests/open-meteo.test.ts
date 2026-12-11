import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fetchOpenMeteoWeather,
  type FarmLocation,
} from "../agent/lib/weather/index.ts";

// MOCK FARM LOCATION & OPEN-METEO PAYLOADS FOR UNIT TESTS ONLY — NO LIVE NETWORK CALLS
const MOCK_FARM_LOCATION: FarmLocation = {
  latitude: 18.5204,
  longitude: 73.8567,
  village: "Haveli",
  block: "Haveli",
  district: "Pune",
  state: "Maharashtra",
  precision: "gps",
  locationSource: "mock-gps",
};

function createMockOpenMeteoPayload(overrides: Record<string, unknown> = {}) {
  // Base Unix timestamp: 2026-12-11T08:00:00+05:30 = 1796956200
  const baseHourUnix = 1796956200;
  // Midnight 2026-12-11T00:00:00+05:30 = 1796927400
  const baseDayUnix = 1796927400;

  const hourlyTimes = Array.from({ length: 26 }, (_, i) => baseHourUnix + i * 3600);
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
      temperature_2m: 22.4,
      relative_humidity_2m: 68,
      precipitation: 0,
      wind_speed_10m: 9.2,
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
      temperature_2m: hourlyTimes.map((_, i) => 22 + (i % 6)),
      relative_humidity_2m: hourlyTimes.map(() => 65),
      precipitation_probability: hourlyTimes.map(() => 15),
      precipitation: hourlyTimes.map(() => 0),
      wind_speed_10m: hourlyTimes.map(() => 10.5),
      wind_direction_10m: hourlyTimes.map(() => 275),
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
      temperature_2m_max: dailyTimes.map(() => 29.5),
      temperature_2m_min: dailyTimes.map(() => 16.0),
      precipitation_sum: dailyTimes.map(() => 0.4),
      precipitation_probability_max: dailyTimes.map(() => 25),
      wind_speed_10m_max: dailyTimes.map(() => 14.0),
      wind_gusts_10m_max: dailyTimes.map(() => 22.0),
    },
    ...overrides,
  };
}

function mockFetchJson(body: unknown, status = 200): typeof fetch {
  return async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
}

describe("Phase W2: Open-Meteo Provider Integration", () => {
  it("normalizes a valid Open-Meteo response into W1 types", async () => {
    const now = new Date("2026-12-11T03:00:00Z"); // 08:30 IST
    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      fetchImpl: mockFetchJson(createMockOpenMeteoPayload()),
      now,
    });

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.bundle.observation?.temperatureC, 22.4);
      assert.equal(res.bundle.observation?.observedAt, "2026-12-11T08:00:00+05:30");
      assert.equal(res.bundle.forecast?.hourly24h.length, 24);
      assert.equal(res.bundle.forecast?.daily7d.length, 7);
      assert.equal(res.bundle.forecast?.daily7d[0].date, "2026-12-11");
      assert.equal(res.bundle.sources[0].provider, "open-meteo");
      assert.ok(res.diagnostics.returnedCoordinates);
      assert.ok(typeof res.diagnostics.distanceKm === "number");
    }
  });

  it("handles DST transitions accurately using returned IANA timezone", async () => {
    // America/New_York spring-forward day: 2026-03-08 (UTC-5 -> UTC-4 at 02:00 local)
    const nyLoc: FarmLocation = {
      latitude: 40.7128,
      longitude: -74.006,
      precision: "gps",
      locationSource: "mock-gps",
    };
    const midnightEstUnix = 1772946000; // 2026-03-08T00:00:00-05:00
    const hourlyTimes = [
      midnightEstUnix + 3600, // 01:00 EST (-05:00)
      midnightEstUnix + 7200, // 03:00 EDT (-04:00)
    ];
    const payload = createMockOpenMeteoPayload({
      latitude: 40.71,
      longitude: -74.0,
      timezone: "America/New_York",
      utc_offset_seconds: -18000,
      current: {
        time: midnightEstUnix + 3600,
        temperature_2m: 8,
        relative_humidity_2m: 60,
        precipitation: 0,
        wind_speed_10m: 10,
        wind_direction_10m: 180,
      },
      hourly: {
        time: hourlyTimes,
        temperature_2m: [8, 9],
        relative_humidity_2m: [60, 58],
        precipitation_probability: [10, 10],
        precipitation: [0, 0],
        wind_speed_10m: [10, 11],
        wind_direction_10m: [180, 185],
      },
      daily: {
        time: [midnightEstUnix],
        temperature_2m_max: [14],
        temperature_2m_min: [5],
        precipitation_sum: [0],
        precipitation_probability_max: [10],
        wind_speed_10m_max: [15],
        wind_gusts_10m_max: [20],
      },
    });

    const res = await fetchOpenMeteoWeather(nyLoc, {
      fetchImpl: mockFetchJson(payload),
      now: new Date("2026-03-08T07:00:00Z"),
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.bundle.forecast?.hourly24h[0].validAt, "2026-03-08T01:00:00-05:00");
      assert.equal(res.bundle.forecast?.hourly24h[1].validAt, "2026-03-08T03:00:00-04:00");
    }
  });

  it("preserves null weather values without coercing to zero", async () => {
    const payload = createMockOpenMeteoPayload();
    payload.current.precipitation = null as unknown as number;
    payload.hourly.temperature_2m[0] = null as unknown as number;

    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      fetchImpl: mockFetchJson(payload),
      now: new Date("2026-12-11T03:00:00Z"),
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.bundle.observation?.rainfallMm, null);
      assert.equal(res.bundle.forecast?.hourly24h[0].temperatureC, null);
      assert.equal(res.bundle.quality.status, "moderate");
    }
  });

  it("rejects invalid coordinates before calling fetch", async () => {
    let called = false;
    const res = await fetchOpenMeteoWeather(
      { ...MOCK_FARM_LOCATION, latitude: 120 },
      {
        fetchImpl: async () => {
          called = true;
          return new Response("{}");
        },
      },
    );
    assert.equal(called, false);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "INVALID_INPUT");
  });

  it("rejects coordinate mismatches exceeding grid-snap tolerance", async () => {
    const payload = createMockOpenMeteoPayload({ latitude: 19.5, longitude: 75.0 });
    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      fetchImpl: mockFetchJson(payload),
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, "COORDINATE_MISMATCH");
      assert.ok(res.error.diagnostics?.requestedCoordinates);
      assert.ok(res.error.diagnostics?.returnedCoordinates);
      assert.ok((res.error.diagnostics?.distanceKm ?? 0) > 30);
    }
  });

  it("handles HTTP failures without exposing raw response bodies", async () => {
    const secretBody = "INTERNAL_STACK_TRACE_SECRET_123";
    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      fetchImpl: async () => new Response(secretBody, { status: 503 }),
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, "HTTP_ERROR");
      assert.equal(res.error.diagnostics?.httpStatus, 503);
      assert.equal(res.error.userMessage.includes(secretBody), false);
    }
  });

  it("handles network timeouts cleanly", async () => {
    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      timeoutMs: 20,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "TIMEOUT");
  });

  it("handles invalid JSON responses", async () => {
    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      fetchImpl: async () => new Response("{not-json", { status: 200 }),
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "INVALID_JSON");
  });

  it("handles Open-Meteo API error payloads", async () => {
    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      fetchImpl: mockFetchJson({ error: true, reason: "Parameter error" }, 200),
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "API_ERROR");
  });

  it("rejects missing hourly fields and unequal array lengths", async () => {
    const bad = createMockOpenMeteoPayload();
    bad.hourly.temperature_2m.pop();
    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      fetchImpl: mockFetchJson(bad),
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "INVALID_RESPONSE");
  });

  it("rejects unexpected measurement units", async () => {
    const bad = createMockOpenMeteoPayload();
    bad.current_units.temperature_2m = "°R";
    bad.hourly_units.temperature_2m = "°R";
    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      fetchImpl: mockFetchJson(bad),
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "INVALID_RESPONSE");
  });

  it("rejects out-of-order hourly timestamps via W1 validation", async () => {
    const bad = createMockOpenMeteoPayload();
    bad.hourly.time[1] = bad.hourly.time[0];
    const res = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      fetchImpl: mockFetchJson(bad),
      now: new Date("2026-12-11T03:00:00Z"),
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "VALIDATION_FAILED");
  });
});
