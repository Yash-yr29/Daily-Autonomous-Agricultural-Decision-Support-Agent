import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fetchOpenMeteoWeather,
  validateNormalizedWeatherBundle,
  type FarmLocation,
} from "../agent/lib/weather/index.ts";
import {
  REGIONAL_CROP_CALENDARS,
  checkRegionalCropSeason,
  estimateCropStageFromParsedPlantingDate,
  estimateCropStageFromPlantingDate,
  lookupCropCoefficientReference,
  normalizeIrrigationCrop,
  normalizeIrrigationState,
  parseFarmerPlantingDate,
  parseStrictYmdDate,
} from "../agent/lib/irrigation/index.ts";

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

function createMockOpenMeteoEt0Payload(options?: {
  includeEt0?: boolean;
  hourlyEt0NullAtIndex?: number;
  dailyEt0NullAtIndex?: number;
  dailyEt0Unit?: string;
  dailyEt0LengthMismatch?: boolean;
}) {
  const baseHourUnix = 1796956200; // 2026-12-11T08:00:00+05:30
  const baseDayUnix = 1796927400; // 2026-12-11T00:00:00+05:30
  const hourlyTimes = Array.from({ length: 26 }, (_, i) => baseHourUnix + i * 3600);
  const dailyTimes = Array.from({ length: 7 }, (_, i) => baseDayUnix + i * 86_400);

  const includeEt0 = options?.includeEt0 ?? true;

  const hourlyEt0 = hourlyTimes.map((_, i) =>
    options?.hourlyEt0NullAtIndex === i ? null : 0.18,
  );
  const dailyEt0Base = dailyTimes.map((_, i) =>
    options?.dailyEt0NullAtIndex === i ? null : 4.2,
  );
  const dailyEt0 = options?.dailyEt0LengthMismatch ? dailyEt0Base.slice(0, 3) : dailyEt0Base;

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
      temperature_2m: 24.0,
      relative_humidity_2m: 60,
      precipitation: 0,
      wind_speed_10m: 8.5,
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
      ...(includeEt0 ? { et0_fao_evapotranspiration: "mm" } : {}),
    },
    hourly: {
      time: hourlyTimes,
      temperature_2m: hourlyTimes.map(() => 24),
      relative_humidity_2m: hourlyTimes.map(() => 60),
      precipitation_probability: hourlyTimes.map(() => 10),
      precipitation: hourlyTimes.map(() => 0),
      wind_speed_10m: hourlyTimes.map(() => 9.0),
      wind_direction_10m: hourlyTimes.map(() => 265),
      ...(includeEt0 ? { et0_fao_evapotranspiration: hourlyEt0 } : {}),
    },
    daily_units: {
      time: "unixtime",
      temperature_2m_max: "°C",
      temperature_2m_min: "°C",
      precipitation_sum: "mm",
      precipitation_probability_max: "%",
      wind_speed_10m_max: "km/h",
      wind_gusts_10m_max: "km/h",
      ...(includeEt0
        ? { et0_fao_evapotranspiration: options?.dailyEt0Unit ?? "mm" }
        : {}),
    },
    daily: {
      time: dailyTimes,
      temperature_2m_max: dailyTimes.map(() => 30.0),
      temperature_2m_min: dailyTimes.map(() => 16.5),
      precipitation_sum: dailyTimes.map(() => 0),
      precipitation_probability_max: dailyTimes.map(() => 10),
      wind_speed_10m_max: dailyTimes.map(() => 14.0),
      wind_gusts_10m_max: dailyTimes.map(() => 24.0),
      ...(includeEt0 ? { et0_fao_evapotranspiration: dailyEt0 } : {}),
    },
  };
}

describe("M3.1 — Open-Meteo ET0 integration", () => {
  it("requests hourly & daily et0_fao_evapotranspiration and normalizes mm values while preserving nulls", async () => {
    let capturedUrl = "";
    const payload = createMockOpenMeteoEt0Payload({
      includeEt0: true,
      hourlyEt0NullAtIndex: 1,
      dailyEt0NullAtIndex: 2,
    });

    const result = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      now: new Date("2026-12-11T08:05:00+05:30"),
      fetchImpl: async (input: string | URL | Request) => {
        capturedUrl = String(input);
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.ok(result.bundle.forecast);

    assert.match(capturedUrl, /et0_fao_evapotranspiration/);
    assert.equal(result.bundle.forecast.hourly24h[0]?.et0Mm, 0.18);
    assert.equal(result.bundle.forecast.hourly24h[1]?.et0Mm, null);
    assert.equal(result.bundle.forecast.daily7d[0]?.et0Mm, 4.2);
    assert.equal(result.bundle.forecast.daily7d[2]?.et0Mm, null);
    assert.ok(result.bundle.forecast.source.availableVariables.includes("et0Mm"));
    assert.ok(result.bundle.forecast.source.availableVariables.includes("hourlyEt0Mm"));
    assert.ok(result.bundle.forecast.source.availableVariables.includes("dailyEt0Mm"));
  });

  it("distinguishes partial hourly vs daily ET0 availability and treats all-null ET0 as missing", async () => {
    const partialPayload = createMockOpenMeteoEt0Payload({ includeEt0: true });
    delete (partialPayload.daily as Record<string, unknown>).et0_fao_evapotranspiration;
    delete (partialPayload.daily_units as Record<string, unknown>).et0_fao_evapotranspiration;

    const partialRes = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      now: new Date("2026-12-11T08:05:00+05:30"),
      fetchImpl: async () => new Response(JSON.stringify(partialPayload), { status: 200 }),
    });
    assert.equal(partialRes.ok, true);
    if (!partialRes.ok) return;
    assert.ok(partialRes.bundle.forecast);
    assert.ok(partialRes.bundle.forecast.source.availableVariables.includes("hourlyEt0Mm"));
    assert.ok(partialRes.bundle.forecast.source.missingVariables.includes("dailyEt0Mm"));
    assert.equal(partialRes.bundle.forecast.daily7d[0]?.et0Mm, null);

    const allNullPayload = createMockOpenMeteoEt0Payload({ includeEt0: true });
    allNullPayload.hourly.et0_fao_evapotranspiration = allNullPayload.hourly.time.map(() => null);
    allNullPayload.daily.et0_fao_evapotranspiration = allNullPayload.daily.time.map(() => null);

    const allNullRes = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      now: new Date("2026-12-11T08:05:00+05:30"),
      fetchImpl: async () => new Response(JSON.stringify(allNullPayload), { status: 200 }),
    });
    assert.equal(allNullRes.ok, true);
    if (!allNullRes.ok) return;
    assert.ok(allNullRes.bundle.forecast);
    assert.ok(allNullRes.bundle.forecast.source.missingVariables.includes("hourlyEt0Mm"));
    assert.ok(allNullRes.bundle.forecast.source.missingVariables.includes("dailyEt0Mm"));
    assert.ok(allNullRes.bundle.forecast.source.missingVariables.includes("et0Mm"));
  });

  it("rejects negative and non-finite ET0 values in validateNormalizedWeatherBundle while preserving null", async () => {
    const basePayload = createMockOpenMeteoEt0Payload({ includeEt0: true });
    const baseRes = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      now: new Date("2026-12-11T08:05:00+05:30"),
      fetchImpl: async () => new Response(JSON.stringify(basePayload), { status: 200 }),
    });
    assert.equal(baseRes.ok, true);
    if (!baseRes.ok || !baseRes.bundle.forecast) return;

    const negHourlyBundle = structuredClone(baseRes.bundle);
    negHourlyBundle.forecast!.hourly24h[0].et0Mm = -0.2;
    const negHourlyCheck = validateNormalizedWeatherBundle(
      negHourlyBundle,
      "2026-12-11T08:05:00+05:30",
    );
    assert.equal(negHourlyCheck.ok, false);

    const nanDailyBundle = structuredClone(baseRes.bundle);
    nanDailyBundle.forecast!.daily7d[0].et0Mm = Number.NaN;
    const nanDailyCheck = validateNormalizedWeatherBundle(
      nanDailyBundle,
      "2026-12-11T08:05:00+05:30",
    );
    assert.equal(nanDailyCheck.ok, false);

    const nullEt0Bundle = structuredClone(baseRes.bundle);
    nullEt0Bundle.forecast!.hourly24h[0].et0Mm = null;
    nullEt0Bundle.forecast!.daily7d[0].et0Mm = null;
    const nullCheck = validateNormalizedWeatherBundle(
      nullEt0Bundle,
      "2026-12-11T08:05:00+05:30",
    );
    assert.equal(nullCheck.ok, true);
  });

  it("remains backward compatible when mocked Open-Meteo payload omits ET0 fields", async () => {
    const payload = createMockOpenMeteoEt0Payload({ includeEt0: false });

    const result = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      now: new Date("2026-12-11T08:05:00+05:30"),
      fetchImpl: async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.ok(result.bundle.forecast);

    assert.equal(result.bundle.forecast.hourly24h[0]?.et0Mm, null);
    assert.equal(result.bundle.forecast.daily7d[0]?.et0Mm, null);
    assert.ok(result.bundle.forecast.source.missingVariables.includes("et0Mm"));
  });

  it("rejects mismatched daily ET0 array length and unsupported ET0 units", async () => {
    const badLengthPayload = createMockOpenMeteoEt0Payload({
      includeEt0: true,
      dailyEt0LengthMismatch: true,
    });
    const res1 = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      now: new Date("2026-12-11T08:05:00+05:30"),
      fetchImpl: async () => new Response(JSON.stringify(badLengthPayload), { status: 200 }),
    });
    assert.equal(res1.ok, false);

    const badUnitPayload = createMockOpenMeteoEt0Payload({
      includeEt0: true,
      dailyEt0Unit: "invalid_unit",
    });
    const res2 = await fetchOpenMeteoWeather(MOCK_FARM_LOCATION, {
      now: new Date("2026-12-11T08:05:00+05:30"),
      fetchImpl: async () => new Response(JSON.stringify(badUnitPayload), { status: 200 }),
    });
    assert.equal(res2.ok, false);
  });
});

describe("M3.1 — Regional Crop Calendar & Provenance", () => {
  it("preserves farmer crop wording while normalizing supported crops and states", () => {
    assert.equal(normalizeIrrigationCrop("Dhan"), "rice_paddy");
    assert.equal(normalizeIrrigationCrop("Paddy"), "rice_paddy");
    assert.equal(normalizeIrrigationCrop("Tomato"), "tomato");
    assert.equal(normalizeIrrigationCrop("Soybean"), null);
    assert.equal(normalizeIrrigationState("Maharashtra"), "maharashtra");
    assert.equal(normalizeIrrigationState("Bihar"), "bihar");
    assert.equal(normalizeIrrigationState("Punjab"), null);
  });

  it("supports multiple onion seasons in Maharashtra (Kharif, Late Kharif/Rangda, Rabi)", () => {
    const kharif = checkRegionalCropSeason({
      cropRaw: "Onion",
      stateRaw: "Maharashtra",
      plantingDate: "2026-07-15",
    });
    assert.equal(kharif.status, "consistent");
    assert.equal(kharif.matchedSeasons[0]?.season, "kharif");

    const lateKharif = checkRegionalCropSeason({
      cropRaw: "Onion",
      stateRaw: "Maharashtra",
      plantingDate: "2026-09-25",
    });
    assert.equal(lateKharif.status, "consistent");
    assert.equal(lateKharif.matchedSeasons[0]?.season, "late_kharif");

    const rabi = checkRegionalCropSeason({
      cropRaw: "Onion",
      stateRaw: "Maharashtra",
      plantingDate: "2026-11-20",
    });
    assert.equal(rabi.status, "consistent");
    assert.equal(rabi.matchedSeasons[0]?.season, "rabi");
  });

  it("captures regional paddy differences: Boro rice in Bihar vs Kharif-only paddy in Maharashtra", () => {
    const biharBoro = checkRegionalCropSeason({
      cropRaw: "Dhan",
      stateRaw: "Bihar",
      plantingDate: "2026-12-10",
    });
    assert.equal(biharBoro.status, "consistent");
    assert.equal(biharBoro.cropRaw, "Dhan");
    assert.equal(biharBoro.matchedSeasons[0]?.season, "boro");
    assert.equal(biharBoro.provenance, "estimated");
    assert.ok(biharBoro.matchedSeasons[0]?.sourceReference.length > 0);
    assert.ok(
      REGIONAL_CROP_CALENDARS.every(
        (entry) => entry.provenance === "estimated" && entry.sourceReference.length > 0,
      ),
    );

    const mhDecPaddy = checkRegionalCropSeason({
      cropRaw: "Paddy",
      stateRaw: "Maharashtra",
      plantingDate: "2026-12-10",
    });
    assert.equal(mhDecPaddy.status, "unusual_needs_confirmation");
    assert.equal(mhDecPaddy.confirmationRequired, true);
  });

  it("flags unusual planting dates as advisory confirmation rather than rejecting, and rejects impossible calendar dates", () => {
    assert.equal(parseStrictYmdDate("2026-02-30"), null);

    const unusualWheat = checkRegionalCropSeason({
      cropRaw: "Wheat",
      stateRaw: "Bihar",
      plantingDate: "2026-05-15",
    });
    assert.equal(unusualWheat.status, "unusual_needs_confirmation");
    assert.equal(unusualWheat.confirmationRequired, true);
    assert.ok(unusualWheat.availableRegionalSeasons.length > 0);

    const badDate = checkRegionalCropSeason({
      cropRaw: "Tomato",
      stateRaw: "Bihar",
      plantingDate: "2026-02-30",
    });
    assert.equal(badDate.status, "unusual_needs_confirmation");
    assert.equal(badDate.plantingMonth, null);
  });

  it("returns calendar_unavailable when regional calendar data is missing for state or crop", () => {
    const unsupportedState = checkRegionalCropSeason({
      cropRaw: "Wheat",
      stateRaw: "Punjab",
      plantingDate: "2026-11-15",
    });
    assert.equal(unsupportedState.status, "calendar_unavailable");
    assert.equal(unsupportedState.provenance, "unknown");
    assert.equal(unsupportedState.stateRaw, "Punjab");

    const unsupportedCrop = checkRegionalCropSeason({
      cropRaw: "Sugarcane",
      stateRaw: "Maharashtra",
      plantingDate: "2026-01-15",
    });
    assert.equal(unsupportedCrop.status, "calendar_unavailable");
    assert.equal(unsupportedCrop.cropRaw, "Sugarcane");
  });

  it("provides corrected FAO-56 Table 12 Kc values, distinguishes interpolated development stage, and preserves plantingMethod", () => {
    const tomato = lookupCropCoefficientReference("tomato");
    assert.equal(tomato.provenance, "scientific_reference");
    assert.deepEqual(tomato.stages[0].kcRange, { min: 0.6, max: 0.6 });
    assert.equal(tomato.stages[0].kcProvenance, "fao56_tabulated");
    assert.equal(tomato.stages[1].kcProvenance, "fao56_interpolated_estimate");
    assert.deepEqual(tomato.stages[2].kcRange, { min: 1.15, max: 1.15 });
    assert.deepEqual(tomato.stages[3].kcRange, { min: 0.7, max: 0.9 });

    const onion = lookupCropCoefficientReference("onion");
    assert.deepEqual(onion.stages[0].kcRange, { min: 0.7, max: 0.7 });
    assert.deepEqual(onion.stages[2].kcRange, { min: 1.05, max: 1.05 });
    assert.deepEqual(onion.stages[3].kcRange, { min: 0.75, max: 0.75 });

    const wheat = lookupCropCoefficientReference("wheat");
    assert.deepEqual(wheat.stages[0].kcRange, { min: 0.3, max: 0.4 });
    assert.deepEqual(wheat.stages[2].kcRange, { min: 1.15, max: 1.15 });
    assert.deepEqual(wheat.stages[3].kcRange, { min: 0.25, max: 0.4 });

    const rice = lookupCropCoefficientReference("rice_paddy");
    assert.deepEqual(rice.stages[0].kcRange, { min: 1.05, max: 1.05 });
    assert.deepEqual(rice.stages[2].kcRange, { min: 1.2, max: 1.2 });
    assert.deepEqual(rice.stages[3].kcRange, { min: 0.6, max: 0.9 });
    assert.match(rice.stages[3].managementNotes ?? "", /drained/i);

    const stageEst = estimateCropStageFromPlantingDate({
      crop: "wheat",
      plantingDate: "2026-11-01",
      asOfDate: "2026-12-11", // 40 days -> development stage
      plantingMethod: "sowing",
    });
    assert.equal(stageEst.daysSincePlanting, 40);
    assert.equal(stageEst.plantingMethod, "sowing");
    assert.equal(stageEst.estimatedStage, "development");
    assert.equal(stageEst.kcProvenance, "fao56_interpolated_estimate");
    assert.equal(stageEst.provenance, "estimated");
    assert.equal(stageEst.ageAloneDoesNotEstablishMaturity, true);
    assert.ok(stageEst.kcRange !== null);

    const transplantedEst = estimateCropStageFromPlantingDate({
      crop: "tomato",
      plantingDate: "2026-11-25",
      asOfDate: "2026-12-11",
      plantingMethod: "transplanting",
    });
    assert.equal(transplantedEst.plantingMethod, "transplanting");
    assert.equal(transplantedEst.kcProvenance, "fao56_tabulated");
    assert.ok(
      transplantedEst.uncertaintyNotes.some((n) => n.toLowerCase().includes("transplanting")),
    );

    const futurePlanting = estimateCropStageFromPlantingDate({
      crop: "onion",
      plantingDate: "2026-12-20",
      asOfDate: "2026-12-11",
    });
    assert.equal(futurePlanting.plantingMethod, "not_sure");
    assert.equal(futurePlanting.estimatedStage, null);
    assert.equal(futurePlanting.kcRange, null);
    assert.equal(futurePlanting.kcProvenance, null);
    assert.equal(futurePlanting.ageAloneDoesNotEstablishMaturity, true);
  });

  it("parses exact, relative, approximate, week-of-month, month/year boundary, unknown, ambiguous, and impossible planting dates", () => {
    const asOf = "2026-12-12";

    // Exact
    const exact = parseFarmerPlantingDate("2026-10-20", asOf);
    assert.equal(exact.precision, "exact");
    assert.equal(exact.exactYmd, "2026-10-20");
    assert.equal(exact.isApproximate, false);

    // Relative days & weeks
    const relDays = parseFarmerPlantingDate("15 days ago", asOf);
    assert.equal(relDays.precision, "relative_days");
    assert.equal(relDays.exactYmd, "2026-11-27");

    const relWeeks = parseFarmerPlantingDate("2 weeks ago", asOf);
    assert.equal(relWeeks.precision, "relative_days");
    assert.equal(relWeeks.exactYmd, "2026-11-28");

    // Approximate day & relative ranges
    const aroundNov = parseFarmerPlantingDate("around 10 November", asOf);
    assert.equal(aroundNov.precision, "approximate");
    assert.equal(aroundNov.exactYmd, null);
    assert.deepEqual(aroundNov.rangeYmd, { earliest: "2026-11-07", latest: "2026-11-13" });
    assert.equal(aroundNov.isApproximate, true);

    const approxRel = parseFarmerPlantingDate("about 15 days ago", asOf);
    assert.equal(approxRel.precision, "approximate");
    assert.equal(approxRel.exactYmd, null);
    assert.deepEqual(approxRel.rangeYmd, { earliest: "2026-11-25", latest: "2026-11-29" });

    // First, second, third, fourth week of a month
    assert.deepEqual(
      parseFarmerPlantingDate("first week of November", asOf).rangeYmd,
      { earliest: "2026-11-01", latest: "2026-11-07" },
    );
    assert.deepEqual(
      parseFarmerPlantingDate("second week of November", asOf).rangeYmd,
      { earliest: "2026-11-08", latest: "2026-11-14" },
    );
    assert.deepEqual(
      parseFarmerPlantingDate("third week of November", asOf).rangeYmd,
      { earliest: "2026-11-15", latest: "2026-11-21" },
    );
    assert.deepEqual(
      parseFarmerPlantingDate("fourth week of November", asOf).rangeYmd,
      { earliest: "2026-11-22", latest: "2026-11-30" },
    );

    // Month/year boundary: in Jan 2027, "first week of November" -> Nov 2026
    const janBoundary = parseFarmerPlantingDate("first week of November", "2027-01-10");
    assert.deepEqual(janBoundary.rangeYmd, { earliest: "2026-11-01", latest: "2026-11-07" });

    // Approximate range spanning same stage vs different stages
    const sameStageApprox = estimateCropStageFromParsedPlantingDate({
      crop: "tomato",
      parsedDate: parseFarmerPlantingDate("first week of November", asOf), // 35..41d -> both development
      asOfDate: asOf,
    });
    assert.equal(sameStageApprox.estimatedStage, "development");
    assert.equal(sameStageApprox.isApproximate, true);
    assert.equal(sameStageApprox.daysSincePlanting, null);

    const crossStageApprox = estimateCropStageFromParsedPlantingDate({
      crop: "wheat",
      parsedDate: parseFarmerPlantingDate("around 22 November", asOf), // Nov 19 (23d dev) .. Nov 25 (17d init)
      asOfDate: asOf,
    });
    assert.equal(crossStageApprox.estimatedStage, null);
    assert.equal(crossStageApprox.isApproximate, true);

    // Unknown
    const unknown = parseFarmerPlantingDate("I don't remember the exact date", asOf);
    assert.equal(unknown.precision, "unknown");
    assert.equal(unknown.exactYmd, null);

    // Ambiguous
    const ambWeek = parseFarmerPlantingDate("first week", asOf);
    assert.equal(ambWeek.precision, "ambiguous");
    assert.equal(ambWeek.clarificationNeeded, true);

    const ambSlash = parseFarmerPlantingDate("10/11", asOf);
    assert.equal(ambSlash.precision, "ambiguous");
    assert.equal(ambSlash.clarificationNeeded, true);

    // Impossible
    const impossible = parseFarmerPlantingDate("2026-02-30", asOf);
    assert.equal(impossible.precision, "invalid");
    assert.equal(impossible.clarificationNeeded, true);
  });
});
