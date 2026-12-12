import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { schedulePesticideApplication } from "../agent/lib/spray/index.ts";
import { executeScheduleSprayApplication } from "../agent/tools/schedule_spray_application.ts";
import {
  fetchOpenMeteoWeather,
  type HourlyForecastPoint,
  type WeatherBrief,
} from "../agent/lib/weather/index.ts";

function makeWeatherBrief(
  freshness: "fresh" | "stale" = "fresh",
  status: "high" | "insufficient" = "high",
): WeatherBrief {
  return {
    generatedAt: "2026-12-12T03:30:00.000Z",
    location: {
      latitude: 18.5204,
      longitude: 73.8567,
      precision: "gps",
      locationSource: "user-input",
    },
    rainOutlook: {
      windows: {
        next6h: {
          windowStart: null,
          windowEnd: null,
          hourCount: 6,
          expectedHourCount: 6,
          maxProbabilityPct: 0,
          totalExpectedRainfallMm: 0,
          missingHoursCount: 0,
          isPartial: false,
        },
        next12h: {
          windowStart: null,
          windowEnd: null,
          hourCount: 12,
          expectedHourCount: 12,
          maxProbabilityPct: 0,
          totalExpectedRainfallMm: 0,
          missingHoursCount: 0,
          isPartial: false,
        },
        next24h: {
          windowStart: null,
          windowEnd: null,
          hourCount: 24,
          expectedHourCount: 24,
          maxProbabilityPct: 0,
          totalExpectedRainfallMm: 0,
          missingHoursCount: 0,
          isPartial: false,
        },
      },
      firstMeaningfulRain: null,
    },
    wind: {
      currentSpeedKmh: 8,
      currentGustKmh: 12,
      currentDirectionDeg: 270,
      maxForecastSpeed24hKmh: 10,
      maxForecastSpeedAt: null,
      maxForecastGust24hKmh: 14,
      maxForecastGustAt: null,
    },
    temperature: {
      currentC: 24,
      forecast24hMinC: null,
      forecast24hMaxC: null,
      forecast7dMinC: null,
      forecast7dMaxC: null,
    },
    humidity: {
      currentPct: 55,
      forecast24hMinPct: 40,
      forecast24hMaxPct: 70,
      forecast24hAvgPct: 55,
    },
    dataQuality: {
      status,
      sources: [
        {
          provider: "open-meteo",
          fetchedAt: "2026-12-12T03:30:00.000Z",
          forecastIssuedAt: "2026-12-12T03:00:00.000Z",
          ageMinutes: freshness === "stale" ? 1440 : 10,
          freshness,
        },
      ],
      missingVariables: [],
      warnings: [],
    },
    signals: [],
    officialWarnings: [],
  };
}

function makeHourlySeries(
  startIsoUtc: string,
  hours: number,
  perHour?: (index: number) => Partial<HourlyForecastPoint>,
): HourlyForecastPoint[] {
  const startMs = Date.parse(startIsoUtc);
  return Array.from({ length: hours }, (_, i) => {
    const dt = new Date(startMs + i * 3_600_000);
    // Format as +05:30 IST ISO
    const istMs = dt.getTime() + 19_800_000;
    const ist = new Date(istMs);
    const y = ist.getUTCFullYear();
    const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
    const d = String(ist.getUTCDate()).padStart(2, "0");
    const hh = String(ist.getUTCHours()).padStart(2, "0");
    const validAt = `${y}-${m}-${d}T${hh}:00:00+05:30`;

    return {
      validAt,
      temperatureC: 24,
      precipitationMm: 0,
      precipitationProbabilityPct: 0,
      relativeHumidityPct: 55,
      windSpeedKmh: 8,
      windGustKmh: 12,
      windDirectionDeg: 270,
      cloudCoverPct: null,
      solarRadiationWm2: null,
      ...(perHour ? perHour(i) : {}),
    };
  });
}

describe("Phase M2.2: Intelligent Hourly Spray Scheduler", () => {
  // 2026-12-12T09:00:00+05:30
  const now = new Date("2026-12-12T03:30:00Z");
  const startIso = "2026-12-12T03:30:00Z";

  it("1–2. rejects missing required instructions and ambiguous 'avoid high wind' without numeric limit", () => {
    const missing = schedulePesticideApplication(
      {
        crop: "tomato",
        pesticideName: "Chlorantraniliprole", // never inferred from name!
        instructions: {
          requiredDryWindowHours: null,
          maxWindSpeedKmh: null,
          windDescription: "avoid high wind",
          phiDays: null,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );

    assert.equal(missing.outcome, "INSUFFICIENT_INFORMATION");
    assert.equal(missing.reasonCode, "MISSING_OR_AMBIGUOUS_INSTRUCTIONS");
    assert.equal(missing.instructionProvenance, "farmer_reported");
    assert.equal(missing.instructionsVerified, false);
    assert.ok(missing.missingInformation.includes("instructions.requiredDryWindowHours"));
    assert.ok(missing.missingInformation.includes("instructions.maxWindSpeedKmh"));
    assert.ok(missing.missingInformation.includes("instructions.phiDays"));
    assert.ok(missing.followUpQuestions.some((q) => /avoid high wind/i.test(q)));
  });

  it("3. returns WAIT_AND_RECHECK when rain probability is exactly 40% inside the dry window", () => {
    const res = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          windIncludesGusts: false,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 8, () => ({
          precipitationProbabilityPct: 40,
          precipitationMm: 0,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );

    assert.equal(res.outcome, "WAIT_AND_RECHECK");
    assert.equal(res.reasonCode, "RAIN_PROBABILITY_THRESHOLD_EXCEEDED");
    assert.equal(res.rainProbabilityThresholdPct, 40);
    assert.ok(res.nextRecheckAtIso !== null);
  });

  it("4–5. allows spraying when rain probability is below 40% inside window and rain outside window does not block", () => {
    const res = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          windIncludesGusts: true,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12, (i) =>
          i < 6
            ? { precipitationProbabilityPct: 35, precipitationMm: 0, windSpeedKmh: 10, windGustKmh: 14 }
            : { precipitationProbabilityPct: 90, precipitationMm: 8, windSpeedKmh: 10, windGustKmh: 14 },
        ),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );

    assert.equal(res.outcome, "CONDITIONS_SATISFIED");
    assert.equal(res.earliestSuitableApplicationIso, "2026-12-12T09:00:00+05:30");
    assert.equal(res.recommendedApplicationDate, "2026-12-12");
    assert.equal(res.instructionsVerified, false);
  });

  it("6. blocks with DO_NOT_SPRAY when actual rainfall occurs inside every candidate dry window", () => {
    const res = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12, () => ({
          precipitationMm: 1.5,
          precipitationProbabilityPct: 30,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );

    assert.equal(res.outcome, "DO_NOT_SPRAY");
    assert.equal(res.reasonCode, "INSUFFICIENT_DRY_WINDOW");
  });

  it("7. blocks with DO_NOT_SPRAY when wind speed exceeds farmer threshold", () => {
    const res = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 12,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12, () => ({
          windSpeedKmh: 18,
          windGustKmh: 24,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );

    assert.equal(res.outcome, "DO_NOT_SPRAY");
    assert.equal(res.reasonCode, "HIGH_WIND_RESTRICTION");
  });

  it("8. never returns CONDITIONS_SATISFIED when gusts are required and hourly windGustKmh is null", () => {
    const res = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          windIncludesGusts: true,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12, () => ({
          windSpeedKmh: 8,
          windGustKmh: null,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );

    assert.equal(res.outcome, "WAIT_AND_RECHECK");
    assert.equal(res.reasonCode, "MISSING_GUST_DATA");
    assert.equal(res.hourlyGustDataAvailable, false);
    assert.ok(res.missingInformation.includes("hourly.windGustKmh"));
  });

  it("9. finds the earliest valid hourly window after an initial rainy/windy period (including >24h horizon)", () => {
    const res = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          windIncludesGusts: true,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        // First 36 hours unstable/rainy, hours 36..48 clean dry & low wind
        unstableWeatherHours: 36,
        hourlyForecast: makeHourlySeries(startIso, 48, (i) =>
          i < 36
            ? { precipitationProbabilityPct: 60, precipitationMm: 2, windSpeedKmh: 18, windGustKmh: 25 }
            : { precipitationProbabilityPct: 10, precipitationMm: 0, windSpeedKmh: 7, windGustKmh: 11 },
        ),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );

    assert.equal(res.outcome, "CONDITIONS_SATISFIED");
    assert.equal(res.evaluatedHorizonHours, 48);
    assert.equal(res.earliestSuitableApplicationIso, "2026-12-13T21:00:00+05:30");
    assert.equal(res.recommendedApplicationDate, "2026-12-13");
  });

  it("10–11. returns WAIT_AND_RECHECK during 36h unstable period when only 24h hourly data exists (never invents hours from daily summaries)", () => {
    const res = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        unstableWeatherHours: 36,
        hourlyForecast: makeHourlySeries(startIso, 24),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );

    assert.equal(res.outcome, "WAIT_AND_RECHECK");
    assert.equal(res.earliestSuitableApplicationIso, null);
    assert.equal(res.recommendedApplicationDate, null);
    assert.ok(res.nextRecheckAtIso !== null);
  });

  it("12. PHI/harvest conflict overrides otherwise suitable hourly weather", () => {
    const res = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: true,
          expectedHarvestDate: null,
          spoilageDeadlineDays: 3,
          quantityDescription: "12 quintals",
        },
        hourlyForecast: makeHourlySeries(startIso, 12),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );

    assert.equal(res.outcome, "DO_NOT_SPRAY");
    assert.equal(res.reasonCode, "HARVEST_PHI_CONFLICT");
  });

  it("13–14. handles missing/stale hourly forecasts and IST timezone date boundaries", () => {
    const staleRes = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12),
        weatherBrief: makeWeatherBrief("stale"),
      },
      now,
    );

    assert.equal(staleRes.outcome, "WAIT_AND_RECHECK");
    assert.equal(staleRes.reasonCode, "WEATHER_UNCERTAINTY_OR_CONFLICT");

    // 2026-12-12T20:00:00Z is 2026-12-13 01:30 IST
    const istNextDay = new Date("2026-12-12T20:00:00Z");
    const boundaryRes = schedulePesticideApplication(
      {
        crop: "tomato",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-15", // < 2026-12-16 (Dec 13 IST + 3 days)
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries("2026-12-12T20:00:00Z", 12),
        weatherBrief: makeWeatherBrief(),
      },
      istNextDay,
    );
    assert.equal(boundaryRes.outcome, "DO_NOT_SPRAY");
    assert.equal(boundaryRes.reasonCode, "HARVEST_PHI_CONFLICT");
  });

  it("15. never accesses env GPS silently and Open-Meteo populates hourly windGustKmh & hourlyExtended", async () => {
    let fetchCalled = false;
    const noSilentGps = await executeScheduleSprayApplication(
      {
        crop: "tomato",
        requiredDryWindowHours: 6,
        maxWindSpeedKmh: 15,
        phiDays: 3,
        isReadyForHarvest: false,
        expectedHarvestDate: "2026-12-20",
      },
      {
        now,
        env: { FARM_LATITUDE: "18.5204", FARM_LONGITUDE: "73.8567" },
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("{}");
        },
      },
    );

    assert.equal(fetchCalled, false);
    assert.equal(noSilentGps.ok, true);
    if (noSilentGps.ok) {
      assert.equal(noSilentGps.schedule.outcome, "WAIT_AND_RECHECK");
      assert.ok(
        noSilentGps.schedule.missingInformation.includes("confirmed_farm_location_weather"),
      );
    }

    // Verify Open-Meteo adapter parses hourly wind_gusts_10m & 48h hourlyExtended
    const baseUnix = Math.floor(Date.parse(startIso) / 1000);
    const baseDayUnix = Math.floor(Date.parse("2026-12-11T18:30:00Z") / 1000);
    const hourlyTimes = Array.from({ length: 48 }, (_, i) => baseUnix + i * 3600);
    const dailyTimes = Array.from({ length: 7 }, (_, i) => baseDayUnix + i * 86_400);

    const omRes = await fetchOpenMeteoWeather(
      {
        latitude: 18.5204,
        longitude: 73.8567,
        precision: "gps",
        locationSource: "user-input",
      },
      {
        now,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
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
                time: baseUnix,
                temperature_2m: 24,
                relative_humidity_2m: 55,
                precipitation: 0,
                wind_speed_10m: 8,
                wind_direction_10m: 270,
              },
              hourly_units: {
                time: "unixtime",
                temperature_2m: "°C",
                relative_humidity_2m: "%",
                precipitation_probability: "%",
                precipitation: "mm",
                wind_speed_10m: "km/h",
                wind_gusts_10m: "km/h",
                wind_direction_10m: "°",
              },
              hourly: {
                time: hourlyTimes,
                temperature_2m: hourlyTimes.map(() => 24),
                relative_humidity_2m: hourlyTimes.map(() => 55),
                precipitation_probability: hourlyTimes.map(() => 10),
                precipitation: hourlyTimes.map(() => 0),
                wind_speed_10m: hourlyTimes.map(() => 8),
                wind_gusts_10m: hourlyTimes.map(() => 13),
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
                precipitation_sum: dailyTimes.map(() => 0),
                precipitation_probability_max: dailyTimes.map(() => 10),
                wind_speed_10m_max: dailyTimes.map(() => 10),
                wind_gusts_10m_max: dailyTimes.map(() => 15),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );

    assert.equal(omRes.ok, true);
    if (omRes.ok) {
      assert.equal(omRes.hourlyExtended.length, 48);
      assert.equal(omRes.hourlyExtended[0]?.windGustKmh, 13);
      assert.equal(omRes.bundle.forecast?.hourly24h.length, 24);
    }
  });

  it("M2.2.1 (1–4, 14–15): labels previousHour forecast_derived, current provider_reported, nextHour forecast_derived, and ignores missing previousHour", async () => {
    const baseUnix = Math.floor(Date.parse(startIso) / 1000);
    const prevUnix = baseUnix - 3600;
    const baseDayUnix = Math.floor(Date.parse("2026-12-11T18:30:00Z") / 1000);
    const hourlyTimes = [
      prevUnix,
      ...Array.from({ length: 24 }, (_, i) => baseUnix + i * 3600),
    ];
    const dailyTimes = Array.from({ length: 7 }, (_, i) => baseDayUnix + i * 86_400);

    let capturedUrl = "";
    const toolRes = await executeScheduleSprayApplication(
      {
        crop: "tomato",
        urgency: "CRITICAL",
        purpose: "protect flowering stage",
        requiredDryWindowHours: 6,
        maxWindSpeedKmh: 15,
        windIncludesGusts: true,
        phiDays: 3,
        isReadyForHarvest: false,
        expectedHarvestDate: "2026-12-20",
        latitude: 18.5204,
        longitude: 73.8567,
      },
      {
        now,
        fetchImpl: async (url) => {
          capturedUrl = String(url);
          return new Response(
            JSON.stringify({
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
                wind_gusts_10m: "km/h",
                wind_direction_10m: "°",
              },
              current: {
                time: baseUnix,
                temperature_2m: 24,
                relative_humidity_2m: 55,
                precipitation: 0,
                wind_speed_10m: 8,
                wind_gusts_10m: 12,
                wind_direction_10m: 270,
              },
              hourly_units: {
                time: "unixtime",
                temperature_2m: "°C",
                relative_humidity_2m: "%",
                precipitation_probability: "%",
                precipitation: "mm",
                wind_speed_10m: "km/h",
                wind_gusts_10m: "km/h",
                wind_direction_10m: "°",
              },
              hourly: {
                time: hourlyTimes,
                temperature_2m: hourlyTimes.map(() => 24),
                relative_humidity_2m: hourlyTimes.map(() => 55),
                precipitation_probability: hourlyTimes.map(() => 10),
                precipitation: hourlyTimes.map(() => 0),
                wind_speed_10m: hourlyTimes.map(() => 8),
                wind_gusts_10m: hourlyTimes.map(() => 12),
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
                precipitation_sum: dailyTimes.map(() => 0),
                precipitation_probability_max: dailyTimes.map(() => 10),
                wind_speed_10m_max: dailyTimes.map(() => 10),
                wind_gusts_10m_max: dailyTimes.map(() => 15),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );

    assert.equal(new URL(capturedUrl).searchParams.get("past_hours"), "1");
    assert.equal(toolRes.ok, true);
    if (toolRes.ok) {
      assert.equal(toolRes.schedule.outcome, "CONDITIONS_SATISFIED");
      assert.equal(toolRes.schedule.urgency, "CRITICAL");
      assert.equal(toolRes.schedule.nearTermWeather.previousHour.dataType, "forecast_derived");
      assert.equal(toolRes.schedule.nearTermWeather.currentConditions.dataType, "provider_reported");
      assert.equal(toolRes.schedule.nearTermWeather.nextHourForecast.dataType, "forecast_derived");
    }

    // Missing previousHour does NOT block complete future dry-window forecast
    const noPrev = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "CRITICAL",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          windIncludesGusts: true,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        previousHourForecastDerived: null,
        hourlyForecast: makeHourlySeries(startIso, 12),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(noPrev.outcome, "CONDITIONS_SATISFIED");
    assert.equal(noPrev.nearTermWeather.previousHour.dataType, "unavailable");
    assert.ok(noPrev.missingDataClassification.contextual.includes("previousHour.weather"));
  });

  it("M2.2.1 (5–7): prevents CONDITIONS_SATISFIED when essential future rain, wind, or required gust data is missing", () => {
    const missingFutureRain = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "HIGH",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 8, () => ({
          precipitationMm: null,
          precipitationProbabilityPct: null,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(missingFutureRain.outcome, "WAIT_AND_RECHECK");
    assert.ok(missingFutureRain.missingInformation.includes("hourly.coreMetrics"));

    const missingWind = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "HIGH",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 8, () => ({
          windSpeedKmh: null,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(missingWind.outcome, "WAIT_AND_RECHECK");
    assert.ok(missingWind.missingInformation.includes("hourly.coreMetrics"));

    const missingGusts = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "CRITICAL",
        instructions: {
          requiredDryWindowHours: 6,
          maxWindSpeedKmh: 15,
          windIncludesGusts: true,
          phiDays: 3,
        },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 10, () => ({
          windSpeedKmh: 8,
          windGustKmh: null,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(missingGusts.outcome, "WAIT_AND_RECHECK");
    assert.equal(missingGusts.reasonCode, "MISSING_GUST_DATA");
    assert.ok(missingGusts.conditionalOpportunity !== null);
    assert.equal(
      missingGusts.conditionalOpportunity?.earliestPotentialApplicationIso,
      "2026-12-12T09:00:00+05:30",
    );
  });

  it("M2.2.1 (8–9): detects disagreement for farmerReportedRainfall NOT_RAINING vs rainy forecast and RAINING vs dry forecast", () => {
    const notRainingVsRain = schedulePesticideApplication(
      {
        crop: "tomato",
        farmerReportedRainfall: "NOT_RAINING",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 8, () => ({
          precipitationProbabilityPct: 60,
          precipitationMm: 2,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(notRainingVsRain.outcome, "WAIT_AND_RECHECK");
    assert.equal(notRainingVsRain.farmerReportedRainfall?.status, "NOT_RAINING");
    assert.equal(
      notRainingVsRain.farmerReportedRainfall?.disagreesWithProviderOrForecast,
      true,
    );

    const rainingVsDry = schedulePesticideApplication(
      {
        crop: "tomato",
        farmerReportedRainfall: "RAINING",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12, () => ({
          precipitationProbabilityPct: 0,
          precipitationMm: 0,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(rainingVsDry.farmerReportedRainfall?.status, "RAINING");
    assert.equal(
      rainingVsDry.farmerReportedRainfall?.disagreesWithProviderOrForecast,
      true,
    );
    assert.equal(rainingVsDry.outcome, "WAIT_AND_RECHECK");
  });

  it("M2.2.1 (11–13, 17): CRITICAL urgency cannot override PHI, wind, or rain; fertilizer category is rejected cleanly", () => {
    const phiBlocked = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "CRITICAL",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: true,
          expectedHarvestDate: null,
          spoilageDeadlineDays: 3,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(phiBlocked.outcome, "DO_NOT_SPRAY");
    assert.equal(phiBlocked.reasonCode, "HARVEST_PHI_CONFLICT");

    const windBlocked = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "CRITICAL",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 10, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12, () => ({ windSpeedKmh: 18 })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(windBlocked.outcome, "DO_NOT_SPRAY");
    assert.equal(windBlocked.reasonCode, "HIGH_WIND_RESTRICTION");

    const rainBlocked = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "CRITICAL",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12, () => ({
          precipitationMm: 3,
          precipitationProbabilityPct: 80,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(rainBlocked.outcome, "DO_NOT_SPRAY");
    assert.equal(rainBlocked.reasonCode, "INSUFFICIENT_DRY_WINDOW");

    const fertilizer = schedulePesticideApplication(
      {
        crop: "wheat",
        applicationCategory: "fertilizer",
        urgency: "HIGH",
        instructions: { requiredDryWindowHours: null, maxWindSpeedKmh: null, phiDays: null },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: null,
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 12),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(fertilizer.outcome, "INSUFFICIENT_INFORMATION");
    assert.equal(fertilizer.reasonCode, "FERTILIZER_SCHEDULING_NOT_SUPPORTED");
    assert.equal(fertilizer.harvestAssessment.phiDays, null);
  });

  it("M2.2.1.2 (1–7): selects strictly future next-hour forecast (never <= now), preserves timezone, and sets suggested recheckNote", () => {
    // 1. First record === now (09:00+05:30) -> must select 10:00+05:30
    const equalToNowRes = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "HIGH",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 8),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(
      equalToNowRes.nearTermWeather.nextHourForecast.dataType,
      "forecast_derived",
    );
    assert.equal(
      equalToNowRes.nearTermWeather.nextHourForecast.timestamp,
      "2026-12-12T10:00:00+05:30",
    );

    // 2 & 3 & 5. First record earlier than now + out-of-order array + timezone offset preservation
    const earlierAndUnordered = [
      ...makeHourlySeries("2026-12-12T05:30:00Z", 2), // 11:00+05:30, 12:00+05:30
      ...makeHourlySeries("2026-12-12T02:30:00Z", 2), // 08:00+05:30 (past), 09:00+05:30 (=== now)
      ...makeHourlySeries("2026-12-12T04:30:00Z", 1), // 10:00+05:30 (earliest future)
    ];
    const earliestFutureRes = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "HIGH",
        instructions: { requiredDryWindowHours: 2, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: earlierAndUnordered,
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(
      earliestFutureRes.nearTermWeather.nextHourForecast.timestamp,
      "2026-12-12T10:00:00+05:30",
    );

    // 4. No future forecast records -> unavailable
    const noFutureRes = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "HIGH",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries("2026-12-12T02:30:00Z", 2), // 08:00 & 09:00 (<= now)
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(
      noFutureRes.nearTermWeather.nextHourForecast.dataType,
      "unavailable",
    );
    assert.equal(noFutureRes.nearTermWeather.nextHourForecast.timestamp, null);

    // 6 & 7. Recheck intervals (+2h HIGH/CRITICAL, +6h NORMAL) & explicit non-guarantee recheckNote
    const highWait = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "HIGH",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 8, () => ({
          precipitationProbabilityPct: 45,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(
      highWait.nextRecheckAtIso,
      new Date(now.getTime() + 2 * 3_600_000).toISOString(),
    );
    assert.match(
      highWait.recheckNote ?? "",
      /suggested time.*does not guarantee.*published new forecast data/i,
    );

    const normalWait = schedulePesticideApplication(
      {
        crop: "tomato",
        urgency: "NORMAL",
        instructions: { requiredDryWindowHours: 6, maxWindSpeedKmh: 15, phiDays: 3 },
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        hourlyForecast: makeHourlySeries(startIso, 8, () => ({
          precipitationProbabilityPct: 45,
        })),
        weatherBrief: makeWeatherBrief(),
      },
      now,
    );
    assert.equal(
      normalWait.nextRecheckAtIso,
      new Date(now.getTime() + 6 * 3_600_000).toISOString(),
    );
    assert.match(
      normalWait.recheckNote ?? "",
      /does not guarantee/i,
    );
  });
});
