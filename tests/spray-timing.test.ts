import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeEarliestPermissibleHarvestDate,
  evaluateSprayTiming,
  formatCalendarDateInTimezone,
  lookupVerifiedLabelReference,
  type SprayLabelSpec,
} from "../agent/lib/spray/index.ts";
import { executeCheckSprayTiming } from "../agent/tools/check_spray_timing.ts";
import type { WeatherBrief } from "../agent/lib/weather/index.ts";

function makeDryWeatherBrief(overrides: Partial<WeatherBrief> = {}): WeatherBrief {
  return {
    generatedAt: "2026-12-12T03:00:00.000Z",
    location: {
      latitude: 18.5204,
      longitude: 73.8567,
      village: "Haveli",
      block: "Haveli",
      district: "Pune",
      state: "Maharashtra",
      precision: "gps",
      locationSource: "user-input",
    },
    rainOutlook: {
      windows: {
        next6h: {
          windowStart: "2026-12-12T09:00:00+05:30",
          windowEnd: "2026-12-12T14:00:00+05:30",
          hourCount: 6,
          expectedHourCount: 6,
          maxProbabilityPct: 0,
          totalExpectedRainfallMm: 0,
          missingHoursCount: 0,
          isPartial: false,
        },
        next12h: {
          windowStart: "2026-12-12T09:00:00+05:30",
          windowEnd: "2026-12-12T20:00:00+05:30",
          hourCount: 12,
          expectedHourCount: 12,
          maxProbabilityPct: 0,
          totalExpectedRainfallMm: 0,
          missingHoursCount: 0,
          isPartial: false,
        },
        next24h: {
          windowStart: "2026-12-12T09:00:00+05:30",
          windowEnd: "2026-12-13T08:00:00+05:30",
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
      maxForecastSpeedAt: "2026-12-12T12:00:00+05:30",
      maxForecastGust24hKmh: 14,
      maxForecastGustAt: "2026-12-12T12:00:00+05:30",
    },
    temperature: {
      currentC: 24,
      forecast24hMinC: { value: 16, validAt: "2026-12-13T06:00:00+05:30" },
      forecast24hMaxC: { value: 29, validAt: "2026-12-12T14:00:00+05:30" },
      forecast7dMinC: { value: 15, date: "2026-12-13" },
      forecast7dMaxC: { value: 30, date: "2026-12-12" },
    },
    humidity: {
      currentPct: 55,
      forecast24hMinPct: 40,
      forecast24hMaxPct: 70,
      forecast24hAvgPct: 55,
    },
    dataQuality: {
      status: "high",
      sources: [
        {
          provider: "open-meteo",
          fetchedAt: "2026-12-12T03:00:00.000Z",
          forecastIssuedAt: "2026-12-12T02:00:00.000Z",
          ageMinutes: 5,
          freshness: "fresh",
        },
      ],
      missingVariables: [],
      warnings: [],
    },
    signals: [],
    officialWarnings: [],
    ...overrides,
  };
}

function makeVerifiedLabel(overrides: Partial<SprayLabelSpec> = {}): SprayLabelSpec {
  return {
    productName: "Chlorantraniliprole 18.5% SC",
    activeIngredient: "Chlorantraniliprole",
    formulation: "18.5% SC",
    crop: "tomato",
    phiDays: 3,
    phiCountingConvention: "elapsed_calendar_days",
    requiredDryWindowHours: 6,
    reiHours: 12,
    maxWindSpeedKmh: 15,
    sourceType: "manufacturer_label_verified",
    sourceReference: "Approved manufacturer leaflet (CIBRC Reg.)",
    publishedOrUpdatedAt: "2025-01-01",
    retrievedAt: "2026-12-12T03:00:00.000Z",
    ...overrides,
  };
}

describe("Phase M2.1: Spray Timing, Weather Risk & Harvest Safety", () => {
  // 2026-12-12 09:00 IST
  const now = new Date("2026-12-12T03:30:00Z");

  it("Scenario A: evaluates 40% rain probability + radio disagreement as WAIT_AND_RECHECK without fabricating certainty", () => {
    const res = evaluateSprayTiming(
      {
        crop: "tomato",
        label: makeVerifiedLabel({ requiredDryWindowHours: 6 }),
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        weatherBrief: makeDryWeatherBrief(),
        hourlyForecast24h: [
          {
            validAt: "2026-12-12T09:00:00+05:30",
            precipitationMm: 0,
            precipitationProbabilityPct: 10,
            windSpeedKmh: 8,
          },
          {
            validAt: "2026-12-12T15:00:00+05:30",
            precipitationMm: 0,
            precipitationProbabilityPct: 40,
            windSpeedKmh: 9,
          },
        ],
        externalWeatherReports: [
          {
            sourceName: "Local Radio Bulletin",
            sourceType: "radio_broadcast",
            rainExpected: true,
            rainProbabilityPct: null,
            windowHours: 48,
            issuedAt: "2026-12-12T07:00:00+05:30",
            summary: "Rain expected over the next two days",
          },
        ],
      },
      now,
    );

    assert.equal(res.outcome, "WAIT_AND_RECHECK");
    assert.equal(res.reasonCode, "WEATHER_UNCERTAINTY_OR_CONFLICT");
    assert.equal(res.weatherAnalysis.maxRainProbabilityInDryWindowPct, 40);
    assert.ok(res.weatherAnalysis.forecastDisagreements.length >= 1);
    assert.ok(
      res.reasons.some((r) => /40%.*uncertain|not guaranteed/i.test(r)),
    );
  });

  it("blocks spraying with DO_NOT_SPRAY when actual rainfall is forecast inside the dry window", () => {
    const res = evaluateSprayTiming(
      {
        crop: "tomato",
        label: makeVerifiedLabel({ requiredDryWindowHours: 6 }),
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        weatherBrief: makeDryWeatherBrief(),
        hourlyForecast24h: [
          {
            validAt: "2026-12-12T12:00:00+05:30",
            precipitationMm: 2.5,
            precipitationProbabilityPct: 80,
            windSpeedKmh: 10,
          },
        ],
      },
      now,
    );

    assert.equal(res.outcome, "DO_NOT_SPRAY");
    assert.equal(res.reasonCode, "INSUFFICIENT_DRY_WINDOW");
  });

  it("Scenario B: Harvest/PHI conflict is highest priority and overrides favourable weather", () => {
    const res = evaluateSprayTiming(
      {
        crop: "tomato",
        label: makeVerifiedLabel({ phiDays: 3 }),
        harvest: {
          isReadyForHarvest: true,
          expectedHarvestDate: null,
          spoilageDeadlineDays: 3,
          quantityDescription: "12 quintals",
        },
        weatherBrief: makeDryWeatherBrief(), // 0 mm, 0% rain, fresh, high quality
        hourlyForecast24h: [
          {
            validAt: "2026-12-12T10:00:00+05:30",
            precipitationMm: 0,
            precipitationProbabilityPct: 0,
            windSpeedKmh: 6,
          },
        ],
      },
      now,
    );

    assert.equal(res.outcome, "DO_NOT_SPRAY");
    assert.equal(res.reasonCode, "HARVEST_PHI_CONFLICT");
    assert.equal(res.harvestAnalysis.hasPhiConflict, true);
    assert.equal(res.harvestAnalysis.earliestPermissibleHarvestDate, "2026-12-15");
    assert.equal(res.harvestAnalysis.spoilageDeadlineDate, "2026-12-15");
    assert.ok(res.harvestAnalysis.postHarvestNote !== null);
  });

  it("handles PHI boundary dates, clear_days vs elapsed_calendar_days, and IST timezone rollover", () => {
    // 2026-12-12T20:00:00Z is 2026-12-13 01:30 IST
    const istNextDay = new Date("2026-12-12T20:00:00Z");
    assert.equal(formatCalendarDateInTimezone(istNextDay, "Asia/Kolkata"), "2026-12-13");
    assert.equal(
      computeEarliestPermissibleHarvestDate("2026-12-12", 3, "elapsed_calendar_days"),
      "2026-12-15",
    );
    assert.equal(
      computeEarliestPermissibleHarvestDate("2026-12-12", 3, "clear_days"),
      "2026-12-16",
    );

    // Boundary: expectedHarvestDate === 2026-12-15 passes elapsed_calendar_days, fails clear_days
    const elapsedRes = evaluateSprayTiming(
      {
        crop: "tomato",
        label: makeVerifiedLabel({
          phiDays: 3,
          phiCountingConvention: "elapsed_calendar_days",
        }),
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-15",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        weatherBrief: makeDryWeatherBrief(),
        hourlyForecast24h: [
          {
            validAt: "2026-12-12T10:00:00+05:30",
            precipitationMm: 0,
            precipitationProbabilityPct: 0,
            windSpeedKmh: 6,
          },
        ],
      },
      now,
    );
    assert.equal(elapsedRes.outcome, "CONDITIONS_SATISFIED");

    const clearDaysRes = evaluateSprayTiming(
      {
        crop: "tomato",
        label: makeVerifiedLabel({
          phiDays: 3,
          phiCountingConvention: "clear_days",
        }),
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-15",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        weatherBrief: makeDryWeatherBrief(),
      },
      now,
    );
    assert.equal(clearDaysRes.outcome, "DO_NOT_SPRAY");
    assert.equal(clearDaysRes.reasonCode, "HARVEST_PHI_CONFLICT");
  });

  it("never authorizes CONDITIONS_SATISFIED for farmer-reported or WhatsApp-derived labels", () => {
    for (const sourceType of ["farmer_reported", "whatsapp_forward"] as const) {
      const res = evaluateSprayTiming(
        {
          crop: "tomato",
          label: makeVerifiedLabel({
            sourceType,
            sourceReference:
              sourceType === "whatsapp_forward"
                ? "Unverified WhatsApp forward"
                : "Farmer-reported label",
          }),
          harvest: {
            isReadyForHarvest: false,
            expectedHarvestDate: "2026-12-20",
            spoilageDeadlineDays: null,
            quantityDescription: null,
          },
          weatherBrief: makeDryWeatherBrief(),
          hourlyForecast24h: [
            {
              validAt: "2026-12-12T10:00:00+05:30",
              precipitationMm: 0,
              precipitationProbabilityPct: 0,
              windSpeedKmh: 6,
            },
          ],
        },
        now,
      );

      assert.equal(res.outcome, "INSUFFICIENT_INFORMATION");
      assert.equal(res.reasonCode, "UNVERIFIED_LABEL_SOURCE");
      assert.equal(res.provenance.officialLabelRestrictions.verified, false);
      assert.equal(
        res.provenance.farmerReportedInformation.usedForConditionalCalculation,
        true,
      );
    }
  });

  it("blocks on conflicting authoritative label instructions", () => {
    const res = evaluateSprayTiming(
      {
        crop: "tomato",
        label: makeVerifiedLabel({
          hasConflictingAuthoritativeSources: true,
          conflictDetails: "CIBRC table says 3 days PHI, leaflet says 7 days PHI.",
        }),
        harvest: {
          isReadyForHarvest: false,
          expectedHarvestDate: "2026-12-20",
          spoilageDeadlineDays: null,
          quantityDescription: null,
        },
        weatherBrief: makeDryWeatherBrief(),
      },
      now,
    );

    assert.equal(res.outcome, "INSUFFICIENT_INFORMATION");
    assert.equal(res.reasonCode, "AUTHORITATIVE_LABEL_CONFLICT");
  });

  it("never invents dry-window hours in verified CIBRC registry and never uses env location silently in Eve tool", async () => {
    const cibrc = lookupVerifiedLabelReference(
      "tomato",
      "Chlorantraniliprole 18.5% SC",
      now.toISOString(),
    );
    assert.ok(cibrc !== null);
    assert.equal(cibrc.phiDays, 3);
    assert.equal(cibrc.requiredDryWindowHours, null); // Not invented!

    // Tool should NOT use env.FARM_LATITUDE silently
    let fetchCalled = false;
    const toolRes = await executeCheckSprayTiming(
      {
        crop: "tomato",
        productName: "Chlorantraniliprole 18.5% SC",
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
    assert.equal(toolRes.ok, true);
    if (toolRes.ok) {
      assert.equal(toolRes.decision.outcome, "INSUFFICIENT_INFORMATION");
      assert.ok(
        toolRes.decision.missingInformation.includes("label.requiredDryWindowHours"),
      );
      assert.ok(toolRes.decision.missingInformation.includes("weather_forecast"));
    }

    // Tool handles Scenario B PHI conflict immediately even before location is provided
    const scenarioB = await executeCheckSprayTiming(
      {
        crop: "tomato",
        productName: "Chlorantraniliprole 18.5% SC",
        isReadyForHarvest: true,
        spoilageDeadlineDays: 3,
        quantityDescription: "12 quintals",
      },
      { now, env: {} },
    );
    assert.equal(scenarioB.ok, true);
    if (scenarioB.ok) {
      assert.equal(scenarioB.decision.outcome, "DO_NOT_SPRAY");
      assert.equal(scenarioB.decision.reasonCode, "HARVEST_PHI_CONFLICT");
    }
  });
});
