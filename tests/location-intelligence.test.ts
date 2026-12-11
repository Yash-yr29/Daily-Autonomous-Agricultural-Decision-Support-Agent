import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  CANDIDATE_TTL_MS,
  OPEN_METEO_GEOCODING_ATTRIBUTION,
  geocodeVillage,
  normalizeQueryKey,
  resolveLocation,
} from "../agent/lib/location/index.ts";
import { executeGetWeatherBrief } from "../agent/tools/get_weather_brief.ts";

// MOCK GEOCODING & WEATHER PAYLOADS FOR OFFLINE TESTS — NO LIVE NETWORK CALLS
const TEST_SIGNING_SECRET = "test-location-signing-secret-32-chars-min";
const BASE_NOW = new Date("2026-12-11T03:00:00.000Z");

function createMockGeocodingResponse(results: Array<Record<string, unknown>>) {
  return { results };
}

const NANDGAON_NASHIK = {
  id: 1262171,
  name: "Nandgaon",
  latitude: 20.3095,
  longitude: 74.6584,
  elevation: 547,
  feature_code: "PPL",
  country_code: "IN",
  country: "India",
  admin1: "Maharashtra",
  admin2: "Nashik",
  admin3: "Nandgaon",
  timezone: "Asia/Kolkata",
};

const NANDGAON_AMRAVATI = {
  id: 1262172,
  name: "Nandgaon Khandeshwar",
  latitude: 20.71,
  longitude: 77.77,
  elevation: 310,
  feature_code: "PPL",
  country_code: "IN",
  country: "India",
  admin1: "Maharashtra",
  admin2: "Amravati",
  timezone: "Asia/Kolkata",
};

function createMockOpenMeteoWeather() {
  const baseHourUnix = 1796956200; // 2026-12-11T08:00:00+05:30
  const baseDayUnix = 1796927400; // 2026-12-11T00:00:00+05:30
  const hourlyTimes = Array.from({ length: 24 }, (_, i) => baseHourUnix + i * 3600);
  const dailyTimes = Array.from({ length: 7 }, (_, i) => baseDayUnix + i * 86_400);

  return {
    latitude: 20.3,
    longitude: 74.66,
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
      temperature_2m: 23.0,
      relative_humidity_2m: 62,
      precipitation: 0,
      wind_speed_10m: 8,
      wind_direction_10m: 260,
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
      temperature_2m: hourlyTimes.map(() => 24),
      relative_humidity_2m: hourlyTimes.map(() => 60),
      precipitation_probability: hourlyTimes.map(() => 10),
      precipitation: hourlyTimes.map(() => 0),
      wind_speed_10m: hourlyTimes.map(() => 9),
      wind_direction_10m: hourlyTimes.map(() => 260),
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
      temperature_2m_max: dailyTimes.map(() => 30),
      temperature_2m_min: dailyTimes.map(() => 15),
      precipitation_sum: dailyTimes.map(() => 0),
      precipitation_probability_max: dailyTimes.map(() => 10),
      wind_speed_10m_max: dailyTimes.map(() => 12),
      wind_gusts_10m_max: dailyTimes.map(() => 18),
    },
  };
}

describe("Phase L1 & L1.1: Farmer Location Intelligence & Security", () => {
  it("resolves valid GPS coordinates with trusted provenance and temporary vs permanent flags", async () => {
    const tempRes = await resolveLocation({
      channelUserId: "wa:+919876543210",
      input: {
        kind: "gps",
        latitude: 20.3095,
        longitude: 74.6584,
        accuracyMeters: 12.5,
        provenance: "whatsapp_location",
        receivedAt: "2026-12-11T08:15:00+05:30",
      },
    });
    assert.equal(tempRes.status, "resolved");
    if (tempRes.status === "resolved") {
      assert.equal(tempRes.location.precision, "gps");
      assert.equal(tempRes.location.locationSource, "whatsapp_location");
      assert.equal(tempRes.accuracyMeters, 12.5);
      assert.equal(tempRes.isPermanentFarmLocation, false);
    }

    const permRes = await resolveLocation({
      input: {
        kind: "gps",
        latitude: 20.3095,
        longitude: 74.6584,
        provenance: "whatsapp_location",
        receivedAt: "2026-12-11T08:15:00+05:30",
        isConfirmedPermanentFarm: true,
      },
    });
    assert.equal(permRes.status, "resolved");
    if (permRes.status === "resolved") {
      assert.equal(permRes.isPermanentFarmLocation, true);
    }
  });

  it("rejects invalid GPS coordinates, negative accuracy, and bad timestamps", async () => {
    const badLat = await resolveLocation({
      input: {
        kind: "gps",
        latitude: 91,
        longitude: 74.6,
        provenance: "browser_gps",
        receivedAt: "2026-12-11T08:15:00+05:30",
      },
    });
    assert.equal(badLat.status, "error");
    if (badLat.status === "error") assert.equal(badLat.code, "INVALID_GPS");

    const badAcc = await resolveLocation({
      input: {
        kind: "gps",
        latitude: 20.3,
        longitude: 74.6,
        accuracyMeters: -5,
        provenance: "browser_gps",
        receivedAt: "2026-12-11T08:15:00+05:30",
      },
    });
    assert.equal(badAcc.status, "error");

    const badTs = await resolveLocation({
      input: {
        kind: "gps",
        latitude: 20.3,
        longitude: 74.6,
        provenance: "browser_gps",
        receivedAt: "2026-12-11 08:15:00",
      },
    });
    assert.equal(badTs.status, "error");
  });

  it("never auto-selects even a single geocoding candidate and requires explicit confirmation", async () => {
    const res = await resolveLocation(
      {
        input: {
          kind: "village",
          village: "Nandgaon",
          district: "Nashik",
          state: "Maharashtra",
          countryCode: "IN",
        },
      },
      {
        now: BASE_NOW,
        signingSecret: TEST_SIGNING_SECRET,
        fetchImpl: async () =>
          new Response(
            JSON.stringify(createMockGeocodingResponse([NANDGAON_NASHIK])),
            { status: 200 },
          ),
      },
    );

    assert.equal(res.status, "needs_confirmation");
    if (res.status === "needs_confirmation") {
      assert.equal(res.candidates.length, 1);
      assert.equal(res.attribution, OPEN_METEO_GEOCODING_ATTRIBUTION);
      assert.ok(res.candidates[0].displayLabel.includes("Nandgaon"));
      assert.ok(res.candidates[0].displayLabel.includes("Nashik"));
      assert.ok(res.candidates[0].displayLabel.includes("Maharashtra"));
      assert.ok(res.candidates[0].displayLabel.includes("India"));
    }
  });

  it("ranks district/state matches first when multiple candidates are returned", async () => {
    const res = await resolveLocation(
      {
        input: {
          kind: "village",
          village: "Nandgaon",
          district: "Nashik",
          state: "Maharashtra",
        },
      },
      {
        now: BASE_NOW,
        signingSecret: TEST_SIGNING_SECRET,
        fetchImpl: async () =>
          new Response(
            JSON.stringify(
              createMockGeocodingResponse([NANDGAON_AMRAVATI, NANDGAON_NASHIK]),
            ),
            { status: 200 },
          ),
      },
    );

    assert.equal(res.status, "needs_confirmation");
    if (res.status === "needs_confirmation") {
      assert.equal(res.candidates.length, 2);
      assert.equal(res.candidates[0].candidateId, NANDGAON_NASHIK.id);
    }
  });

  it("resolves a confirmed candidate with HMAC verification and provider re-query", async () => {
    const query = {
      kind: "village" as const,
      village: "Nandgaon",
      district: "Nashik",
      state: "Maharashtra",
      countryCode: "IN",
    };
    const mockGeoFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify(createMockGeocodingResponse([NANDGAON_NASHIK])),
        { status: 200 },
      );

    const lookup = await resolveLocation(
      { input: query },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(lookup.status, "needs_confirmation");
    if (lookup.status !== "needs_confirmation") return;

    const confirmed = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: query,
          candidate: lookup.candidates[0],
        },
      },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(confirmed.status, "resolved");
    if (confirmed.status === "resolved") {
      assert.equal(confirmed.location.village, "Nandgaon");
      assert.equal(confirmed.location.district, "Nashik");
      assert.equal(confirmed.location.state, "Maharashtra");
      assert.equal(confirmed.location.block, "Nandgaon");
      assert.equal(confirmed.location.elevationMeters, 547);
      assert.equal(confirmed.location.locationSource, "open-meteo-geocoding");
    }
  });

  it("rejects forged unkeyed SHA-256 digests and tampered coordinates, displayLabel, candidateId, and query", async () => {
    const query = {
      kind: "village" as const,
      village: "Nandgaon",
      district: "Nashik",
      state: "Maharashtra",
    };
    const mockGeoFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify(createMockGeocodingResponse([NANDGAON_NASHIK])),
        { status: 200 },
      );

    const lookup = await resolveLocation(
      { input: query },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(lookup.status, "needs_confirmation");
    if (lookup.status !== "needs_confirmation") return;
    const validCandidate = lookup.candidates[0];

    // 1. Forged unkeyed SHA-256 digest
    const forgedPayload = JSON.stringify({
      queryKey: normalizeQueryKey(query),
      candidateId: 999999,
      name: "Fake",
      latitude: 0,
      longitude: 0,
      elevationMeters: null,
      featureCode: null,
      timezone: null,
      admin: validCandidate.admin,
      displayLabel: "Fake",
      issuedAt: validCandidate.issuedAt,
      expiresAt: validCandidate.expiresAt,
    });
    const forgedDigest = createHash("sha256").update(forgedPayload).digest("hex");
    const forgedRes = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: query,
          candidate: {
            ...validCandidate,
            candidateId: 999999,
            name: "Fake",
            latitude: 0,
            longitude: 0,
            displayLabel: "Fake",
            confirmationDigest: forgedDigest,
          },
        },
      },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(forgedRes.status, "error");
    if (forgedRes.status === "error") assert.equal(forgedRes.code, "INVALID_CONFIRMATION");

    // 2. Modified coordinates
    const badCoords = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: query,
          candidate: { ...validCandidate, latitude: 21.9999 },
        },
      },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(badCoords.status, "error");

    // 3. Modified displayLabel
    const badLabel = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: query,
          candidate: { ...validCandidate, displayLabel: "Tampered Label" },
        },
      },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(badLabel.status, "error");

    // 4. Modified candidateId
    const badId = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: query,
          candidate: { ...validCandidate, candidateId: 123456 },
        },
      },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(badId.status, "error");

    // 5. Mismatched originalQuery
    const badQuery = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: { ...query, village: "OtherVillage" },
          candidate: validCandidate,
        },
      },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(badQuery.status, "error");
  });

  it("rejects expired confirmation tokens (> 15 min TTL)", async () => {
    const query = { kind: "village" as const, village: "Nandgaon" };
    const mockGeoFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify(createMockGeocodingResponse([NANDGAON_NASHIK])),
        { status: 200 },
      );

    const lookup = await resolveLocation(
      { input: query },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(lookup.status, "needs_confirmation");
    if (lookup.status !== "needs_confirmation") return;

    const expiredNow = new Date(BASE_NOW.getTime() + CANDIDATE_TTL_MS + 1000);
    const expiredRes = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: query,
          candidate: lookup.candidates[0],
        },
      },
      { now: expiredNow, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockGeoFetch },
    );
    assert.equal(expiredRes.status, "error");
    if (expiredRes.status === "error") {
      assert.equal(expiredRes.code, "INVALID_CONFIRMATION");
      assert.ok(expiredRes.userMessage.toLowerCase().includes("expired"));
    }
  });

  it("fails closed in production when LOCATION_SIGNING_SECRET is missing or too short", async () => {
    const missingProd = await geocodeVillage(
      { kind: "village", village: "Nandgaon" },
      { env: { NODE_ENV: "production" } },
    );
    assert.equal(missingProd.ok, false);
    if (!missingProd.ok) assert.equal(missingProd.code, "SIGNING_CONFIG_ERROR");

    const shortSecret = await geocodeVillage(
      { kind: "village", village: "Nandgaon" },
      { env: { NODE_ENV: "production", LOCATION_SIGNING_SECRET: "too-short" } },
    );
    assert.equal(shortSecret.ok, false);
    if (!shortSecret.ok) assert.equal(shortSecret.code, "SIGNING_CONFIG_ERROR");
  });

  it("fails closed if geocoding provider verification fails during confirmation", async () => {
    const query = { kind: "village" as const, village: "Nandgaon" };
    const lookup = await resolveLocation(
      { input: query },
      {
        now: BASE_NOW,
        signingSecret: TEST_SIGNING_SECRET,
        fetchImpl: async () =>
          new Response(
            JSON.stringify(createMockGeocodingResponse([NANDGAON_NASHIK])),
            { status: 200 },
          ),
      },
    );
    assert.equal(lookup.status, "needs_confirmation");
    if (lookup.status !== "needs_confirmation") return;

    const failedVerify = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: query,
          candidate: lookup.candidates[0],
        },
      },
      {
        now: BASE_NOW,
        signingSecret: TEST_SIGNING_SECRET,
        fetchImpl: async () => new Response("Down", { status: 503 }),
      },
    );
    assert.equal(failedVerify.status, "error");
    if (failedVerify.status === "error") assert.equal(failedVerify.code, "HTTP_ERROR");
  });

  it("preserves raw admin metadata without falling back to unverified query strings", async () => {
    const nonIndia = {
      id: 2950159,
      name: "Berlin",
      latitude: 52.52437,
      longitude: 13.41053,
      country_code: "DE",
      country: "Germany",
      admin1: "Land Berlin",
      admin2: "Berlin",
      admin3: "Mitte",
    };
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify(createMockGeocodingResponse([nonIndia])), {
        status: 200,
      });

    const query = {
      kind: "village" as const,
      village: "Berlin",
      district: "UnverifiedDistrict",
      state: "UnverifiedState",
      countryCode: "DE",
    };

    const lookup = await resolveLocation(
      { input: query },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockFetch },
    );
    assert.equal(lookup.status, "needs_confirmation");
    if (lookup.status !== "needs_confirmation") return;

    const confirmed = await resolveLocation(
      {
        input: {
          kind: "confirmed_candidate",
          originalQuery: query,
          candidate: lookup.candidates[0],
        },
      },
      { now: BASE_NOW, signingSecret: TEST_SIGNING_SECRET, fetchImpl: mockFetch },
    );
    assert.equal(confirmed.status, "resolved");
    if (confirmed.status === "resolved") {
      assert.equal(confirmed.adminMetadata?.admin1, "Land Berlin");
      assert.equal(confirmed.location.state, null);
      assert.equal(confirmed.location.district, null);
      assert.equal(confirmed.location.block, null);
    }
  });

  it("handles missing input and all consent actions (decline_gps, change_location, delete_saved)", async () => {
    const missing = await resolveLocation({});
    assert.equal(missing.status, "needs_location");
    if (missing.status === "needs_location") assert.equal(missing.reason, "missing");

    const declined = await resolveLocation({ consentAction: "decline_gps" });
    assert.equal(declined.status, "needs_location");
    if (declined.status === "needs_location") assert.equal(declined.reason, "gps_declined");

    const changed = await resolveLocation({ consentAction: "change_location" });
    assert.equal(changed.status, "needs_location");
    if (changed.status === "needs_location") assert.equal(changed.reason, "location_cleared");

    const deleted = await resolveLocation({ consentAction: "delete_saved" });
    assert.equal(deleted.status, "needs_location");
    if (deleted.status === "needs_location") assert.equal(deleted.reason, "location_cleared");
  });

  it("handles LOCATION_NOT_FOUND, HTTP error, and timeout through executeGetWeatherBrief", async () => {
    const notFound = await executeGetWeatherBrief(
      { village: "NonExistentVillageXYZ" },
      {
        env: {},
        signingSecret: TEST_SIGNING_SECRET,
        geocodingFetchImpl: async () =>
          new Response(JSON.stringify({}), { status: 200 }),
      },
    );
    assert.equal(notFound.ok, false);
    if (!notFound.ok) assert.equal(notFound.errorCode, "LOCATION_NOT_FOUND");

    const httpErr = await executeGetWeatherBrief(
      { village: "Nandgaon" },
      {
        env: {},
        signingSecret: TEST_SIGNING_SECRET,
        geocodingFetchImpl: async () => new Response("Error", { status: 502 }),
      },
    );
    assert.equal(httpErr.ok, false);
    if (!httpErr.ok) assert.equal(httpErr.errorCode, "HTTP_ERROR");

    const timeout = await executeGetWeatherBrief(
      { village: "Nandgaon" },
      {
        timeoutMs: 15,
        env: {},
        signingSecret: TEST_SIGNING_SECRET,
        geocodingFetchImpl: (_u, init) =>
          new Promise((_res, rej) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("Aborted");
              e.name = "AbortError";
              rej(e);
            });
          }),
      },
    );
    assert.equal(timeout.ok, false);
    if (!timeout.ok) assert.equal(timeout.errorCode, "TIMEOUT");
  });

  it("integrates village geocoding -> signed confirmation -> get_weather_brief end-to-end", async () => {
    const mockGeoFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify(createMockGeocodingResponse([NANDGAON_NASHIK])),
        { status: 200 },
      );

    const step1 = await executeGetWeatherBrief(
      { village: "Nandgaon", district: "Nashik", state: "Maharashtra" },
      {
        now: BASE_NOW,
        env: {},
        signingSecret: TEST_SIGNING_SECRET,
        geocodingFetchImpl: mockGeoFetch,
      },
    );

    assert.equal(step1.ok, false);
    if (step1.ok) return;
    assert.equal(step1.errorCode, "LOCATION_NEEDS_CONFIRMATION");
    assert.ok(step1.candidates && step1.candidates.length === 1);
    assert.ok(step1.originalQuery);

    const step2 = await executeGetWeatherBrief(
      {
        originalQuery: step1.originalQuery,
        confirmedCandidate: step1.candidates[0],
      },
      {
        now: BASE_NOW,
        env: {},
        signingSecret: TEST_SIGNING_SECRET,
        geocodingFetchImpl: mockGeoFetch,
        fetchImpl: async () =>
          new Response(JSON.stringify(createMockOpenMeteoWeather()), {
            status: 200,
          }),
      },
    );

    assert.equal(step2.ok, true);
    if (step2.ok) {
      assert.equal(step2.brief.location.village, "Nandgaon");
      assert.equal(step2.brief.location.district, "Nashik");
      assert.equal(step2.brief.temperature.currentC, 23);
      assert.equal(step2.attribution, OPEN_METEO_GEOCODING_ATTRIBUTION);
    }
  });
});
