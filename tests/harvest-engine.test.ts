import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateHarvestDecision } from '../agent/lib/harvest/index.ts';
import type { NormalizedWeatherBundle } from '../agent/lib/weather/types.ts';

function makeDryFreshWeather(): NormalizedWeatherBundle {
  return {
    location: {
      latitude: 25.59,
      longitude: 85.13,
      state: 'Bihar',
      district: 'Patna',
      precision: 'village',
      locationSource: 'confirmed_geocoding',
    },
    observation: {
      temperatureC: 28,
      rainfallMm: 0,
      relativeHumidityPct: 48,
      windSpeedKmh: 8,
      windGustKmh: 12,
      windDirectionDeg: 90,
      observedAt: '2026-04-05T09:00:00+05:30',
      source: {
        provider: 'open-meteo',
        modelName: 'best_match',
        fetchedAt: '2026-04-05T09:05:00+05:30',
        forecastIssuedAt: null,
        sourceReference: 'mock',
        freshness: 'fresh',
        availableVariables: ['temperatureC', 'rainfallMm'],
        missingVariables: [],
      },
    },
    forecast: {
      issuedAt: '2026-04-05T09:00:00+05:30',
      retrievedAt: '2026-04-05T09:05:00+05:30',
      validFrom: '2026-04-05T09:00:00+05:30',
      validTo: '2026-04-06T09:00:00+05:30',
      hourly24h: [
        {
          validAt: '2026-04-05T10:00:00+05:30',
          temperatureC: 30,
          precipitationMm: 0,
          precipitationProbabilityPct: 5,
          relativeHumidityPct: 42,
          windSpeedKmh: 9,
          windGustKmh: 14,
          windDirectionDeg: 90,
          cloudCoverPct: 10,
          solarRadiationWm2: 650,
        },
      ],
      daily7d: [],
      source: {
        provider: 'open-meteo',
        modelName: 'best_match',
        fetchedAt: '2026-04-05T09:05:00+05:30',
        forecastIssuedAt: '2026-04-05T09:00:00+05:30',
        sourceReference: 'mock',
        freshness: 'fresh',
        availableVariables: ['precipitationMm', 'precipitationProbabilityPct'],
        missingVariables: [],
      },
    },
    warnings: [],
    sources: [],
    quality: {
      status: 'high',
      reasons: [],
      missingVariables: [],
      sourceDisagreements: [],
    },
  };
}

describe('Harvest Decision Engine (H3)', () => {
  it('1. clarifies rice vs paddy without silently converting rice to paddy', () => {
    const res = evaluateHarvestDecision({
      crop: 'rice',
      state: 'bihar',
      isConfirmedFarmLocation: true,
      weather: makeDryFreshWeather(),
    });

    assert.equal(res.outcome, 'INSUFFICIENT_INFORMATION');
    assert.equal(res.crop, 'rice');
    assert.equal(res.requiresPaddyClarification, true);
    assert.match(res.followUpQuestion ?? '', /paddy \(dhan\)/i);
  });

  it('2. never returns HARVEST_NOW from calendar/age alone when farmer maturity is unconfirmed', () => {
    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      sowingDate: '120 days ago',
      isConfirmedFarmLocation: true,
      weather: makeDryFreshWeather(),
      asOfDate: new Date('2026-04-05T10:00:00+05:30'),
    });

    assert.equal(res.outcome, 'CROP_MATURITY_UNCONFIRMED');
    assert.notEqual(res.outcome, 'HARVEST_NOW');
    assert.ok(res.followUpQuestion);
  });

  it('3. returns HARVEST_NOW when farmer reports ready and fresh weather is dry', () => {
    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      sowingDate: '120 days ago',
      farmerMaturityStatus: 'ready',
      maturityObservations: 'Golden earheads and hard grain',
      isConfirmedFarmLocation: true,
      weather: makeDryFreshWeather(),
      asOfDate: new Date('2026-04-05T10:00:00+05:30'),
    });

    assert.equal(res.outcome, 'HARVEST_NOW');
    assert.equal(res.followUpQuestion, null);
    assert.ok(res.operationAssessments.some((op) => op.operation === 'harvesting'));
    assert.ok(res.operationAssessments.some((op) => op.operation === 'threshing'));
    assert.ok(res.operationAssessments.some((op) => op.operation === 'drying'));
    assert.ok(res.operationAssessments.some((op) => op.operation === 'storage'));
    for (const op of res.operationAssessments) {
      assert.equal(op.capabilities.canAssessGrainMoisture, false);
      assert.equal(op.capabilities.canAssessSoilTrafficability, false);
      assert.equal(op.capabilities.canGuaranteeDrying, false);
    }
  });

  it('4. returns WAIT_FOR_BETTER_WEATHER when mature crop faces forecast rain', () => {
    const weather = makeDryFreshWeather();
    weather.forecast!.hourly24h.push({
      validAt: '2026-04-05T15:00:00+05:30',
      temperatureC: 25,
      precipitationMm: 4.5,
      precipitationProbabilityPct: 80,
      relativeHumidityPct: 78,
      windSpeedKmh: 16,
      windGustKmh: 24,
      windDirectionDeg: 120,
      cloudCoverPct: 85,
      solarRadiationWm2: 120,
    });

    const res = evaluateHarvestDecision({
      crop: 'onion',
      state: 'maharashtra',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather,
    });

    assert.equal(res.outcome, 'WAIT_FOR_BETTER_WEATHER');
    const curing = res.operationAssessments.find((op) => op.operation === 'onion_curing');
    assert.ok(curing && curing.suitability === 'unfavourable');
  });

  it('5. returns WEATHER_RISK_WARNING when actual rainfall or warning is active', () => {
    const weather = makeDryFreshWeather();
    weather.observation!.rainfallMm = 3.2;

    const res = evaluateHarvestDecision({
      crop: 'paddy',
      state: 'bihar',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather,
    });

    assert.equal(res.outcome, 'WEATHER_RISK_WARNING');
  });

  it('6. classifies stale or missing weather as INSUFFICIENT_INFORMATION, never WEATHER_RISK_WARNING', () => {
    const staleWeather = makeDryFreshWeather();
    staleWeather.observation!.source.freshness = 'stale';
    staleWeather.forecast!.source.freshness = 'stale';

    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather: staleWeather,
    });

    assert.equal(res.outcome, 'INSUFFICIENT_INFORMATION');
    assert.ok(res.missingInformation.includes('fresh_weather_data'));
  });

  it('7. requires confirmed farm location before weather-dependent harvest advice', () => {
    const res = evaluateHarvestDecision({
      crop: 'tomato',
      state: 'maharashtra',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: false,
      weather: makeDryFreshWeather(),
    });

    assert.equal(res.outcome, 'INSUFFICIENT_INFORMATION');
    assert.ok(res.missingInformation.includes('confirmed_farm_location'));
  });

  it('8. blocks harvest when sowingDate and approximateAgeDays conflict', () => {
    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      sowingDate: '30 days ago',
      approximateAgeDays: 120,
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather: makeDryFreshWeather(),
      asOfDate: new Date('2026-04-05T10:00:00+05:30'),
    });

    assert.equal(res.outcome, 'CROP_MATURITY_UNCONFIRMED');
    assert.equal(res.maturityAssessment?.ageConflictDetected, true);
  });

  it('9. returns INSUFFICIENT_INFORMATION for empty hourly forecast while preserving observation', () => {
    const weather = makeDryFreshWeather();
    weather.forecast!.hourly24h = [];

    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather,
    });

    assert.equal(res.outcome, 'INSUFFICIENT_INFORMATION');
    assert.ok(res.missingInformation.includes('hourly_forecast_coverage'));
    assert.ok(res.reasons.some((r) => r.includes('0 mm')));
  });

  it('10. returns INSUFFICIENT_INFORMATION when all hourly precipitation fields are null', () => {
    const weather = makeDryFreshWeather();
    weather.forecast!.hourly24h[0]!.precipitationMm = null;
    weather.forecast!.hourly24h[0]!.precipitationProbabilityPct = null;

    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather,
    });

    assert.equal(res.outcome, 'INSUFFICIENT_INFORMATION');
    assert.ok(res.missingInformation.includes('hourly_forecast_coverage'));
  });

  it('11. returns INSUFFICIENT_INFORMATION on partial hourly forecast coverage', () => {
    const weather = makeDryFreshWeather();
    weather.forecast!.hourly24h.push({
      validAt: '2026-04-05T11:00:00+05:30',
      temperatureC: 31,
      precipitationMm: null,
      precipitationProbabilityPct: null,
      relativeHumidityPct: 40,
      windSpeedKmh: 10,
      windGustKmh: 15,
      windDirectionDeg: 90,
      cloudCoverPct: 10,
      solarRadiationWm2: 700,
    });

    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather,
    });

    assert.equal(res.outcome, 'INSUFFICIENT_INFORMATION');
    assert.ok(res.missingInformation.includes('complete_hourly_forecast_coverage'));
  });

  it('12. handles missing precipitation probability conservatively without claiming guaranteed dry', () => {
    const weather = makeDryFreshWeather();
    weather.forecast!.hourly24h[0]!.precipitationProbabilityPct = null;

    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather,
    });

    assert.equal(res.outcome, 'HARVEST_NOW');
    assert.equal(res.confidence, 'low');
    assert.ok(res.reasons.some((r) => /not guaranteed/i.test(r)));
    const harvestOp = res.operationAssessments.find((op) => op.operation === 'harvesting');
    assert.equal(harvestOp?.suitability, 'caution');
  });

  it('13. preserves moderate rain probability (35%) without false hazard or guaranteed dry claim', () => {
    const weather = makeDryFreshWeather();
    weather.forecast!.hourly24h[0]!.precipitationProbabilityPct = 35;

    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather,
    });

    assert.equal(res.outcome, 'HARVEST_NOW');
    assert.ok(res.reasons.some((r) => r.includes('35%')));
    const harvestOp = res.operationAssessments.find((op) => op.operation === 'harvesting');
    assert.ok(harvestOp?.summary.includes('35%'));
  });

  it('14. rejects unsupported state such as Punjab with INSUFFICIENT_INFORMATION', () => {
    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'Punjab',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather: makeDryFreshWeather(),
    });

    assert.equal(res.outcome, 'INSUFFICIENT_INFORMATION');
    assert.ok(res.missingInformation.includes('supported_state'));
  });

  it('15. reports high wind speed and gust evidence separately from rainfall', () => {
    const weather = makeDryFreshWeather();
    weather.observation!.windSpeedKmh = 32;
    weather.observation!.windGustKmh = 48;

    const res = evaluateHarvestDecision({
      crop: 'wheat',
      state: 'bihar',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather,
    });

    const threshing = res.operationAssessments.find((op) => op.operation === 'threshing');
    assert.ok(threshing?.summary.includes('32'));
    assert.ok(threshing?.summary.includes('48'));
  });

  it('15. M7.10.11: active PHI blocks HARVEST_NOW even with confirmed maturity, dry weather, and over-ripening risk; farmer-reported PHI remains unverified', () => {
    const res = evaluateHarvestDecision({
      crop: 'tomato',
      state: 'maharashtra',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather: makeDryFreshWeather(),
      asOfDate: new Date('2026-04-05T06:00:00+05:30'),
      lastSprayDate: '2026-04-04',
      phiDays: 3,
      phiProvenance: 'farmer_reported',
      phiCountingConvention: 'elapsed_calendar_days',
    });

    assert.equal(res.outcome, 'ACTIVE_PHI_RESTRICTION');
    assert.equal(res.phiAssessment?.status, 'active_restriction');
    assert.equal(res.phiAssessment?.phiVerified, false);
    assert.equal(res.phiAssessment?.earliestPermissibleHarvestDate, '2026-04-07');
  });

  it('16. M7.10.11: unknown spray date or missing counting convention returns PHI_EXPIRY_UNKNOWN', () => {
    const missingDate = evaluateHarvestDecision({
      crop: 'tomato',
      state: 'maharashtra',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather: makeDryFreshWeather(),
      asOfDate: new Date('2026-04-05T06:00:00+05:30'),
      phiDays: 3,
      phiCountingConvention: 'elapsed_calendar_days',
    });
    assert.equal(missingDate.outcome, 'PHI_EXPIRY_UNKNOWN');
    assert.equal(missingDate.phiAssessment?.status, 'expiry_unknown');

    const missingConvention = evaluateHarvestDecision({
      crop: 'tomato',
      state: 'maharashtra',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather: makeDryFreshWeather(),
      asOfDate: new Date('2026-04-05T06:00:00+05:30'),
      lastSprayDate: '2026-04-04',
      phiDays: 3,
    });
    assert.equal(missingConvention.outcome, 'PHI_EXPIRY_UNKNOWN');
  });

  it('17. M7.10.11: expired PHI no longer blocks HARVEST_NOW', () => {
    const res = evaluateHarvestDecision({
      crop: 'tomato',
      state: 'maharashtra',
      farmerMaturityStatus: 'ready',
      isConfirmedFarmLocation: true,
      weather: makeDryFreshWeather(),
      asOfDate: new Date('2026-04-08T06:00:00+05:30'),
      lastSprayDate: '2026-04-04',
      phiDays: 3,
      phiProvenance: 'verified_label',
      phiCountingConvention: 'elapsed_calendar_days',
    });
    assert.equal(res.outcome, 'HARVEST_NOW');
  });
});
