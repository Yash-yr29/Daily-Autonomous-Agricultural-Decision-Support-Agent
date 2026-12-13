import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  FarmerContextManager,
  InMemoryFarmerContextStore,
} from '../agent/lib/context/index.ts';
import { generateMorningBriefing } from '../agent/lib/morning/index.ts';
import { schedulePesticideApplication } from '../agent/lib/spray/index.ts';
import type { NormalizedWeatherBundle } from '../agent/lib/weather/types.ts';

const NOW = new Date('2026-04-05T06:00:00+05:30');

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
      temperatureC: 27,
      rainfallMm: 0,
      relativeHumidityPct: 48,
      windSpeedKmh: 8,
      windGustKmh: 12,
      windDirectionDeg: 90,
      observedAt: '2026-04-05T05:45:00+05:30',
      source: {
        provider: 'open-meteo',
        modelName: 'best_match',
        fetchedAt: '2026-04-05T05:50:00+05:30',
        forecastIssuedAt: null,
        sourceReference: 'mock',
        freshness: 'fresh',
        availableVariables: ['temperatureC', 'rainfallMm'],
        missingVariables: [],
      },
    },
    forecast: {
      issuedAt: '2026-04-05T05:30:00+05:30',
      retrievedAt: '2026-04-05T05:50:00+05:30',
      validFrom: '2026-04-05T06:00:00+05:30',
      validTo: '2026-04-06T06:00:00+05:30',
      hourly24h: [
        {
          validAt: '2026-04-05T07:00:00+05:30',
          temperatureC: 28,
          precipitationMm: 0,
          precipitationProbabilityPct: 0,
          relativeHumidityPct: 45,
          windSpeedKmh: 8,
          windGustKmh: 12,
          windDirectionDeg: 90,
          cloudCoverPct: 5,
          solarRadiationWm2: 500,
          et0Mm: 0.2,
        },
      ],
      daily7d: [],
      source: {
        provider: 'open-meteo',
        modelName: 'best_match',
        fetchedAt: '2026-04-05T05:50:00+05:30',
        forecastIssuedAt: '2026-04-05T05:30:00+05:30',
        sourceReference: 'mock',
        freshness: 'fresh',
        availableVariables: ['precipitationMm', 'precipitationProbabilityPct', 'hourlyEt0Mm'],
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

describe('Morning Briefing Orchestrator & Conflict Engine (M7.2)', () => {
  it('1. generates unified briefing with one weather fetch per farm across multiple crops', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({ store, now: () => NOW });

    await manager.upsertFarm('farmer-1', {
      farmId: 'f1',
      label: 'North Plot',
      location: {
        latitude: 25.59,
        longitude: 85.13,
        state: 'Bihar',
        district: 'Patna',
        precision: 'village',
        locationSource: 'confirmed_geocoding',
      },
      locationConfirmed: true,
      waterAvailability: 'available',
    });
    await manager.upsertCropPlot('farmer-1', {
      farmId: 'f1',
      plotId: 'p1',
      cropRaw: 'Wheat',
      sowingDateRaw: '2025-12-01',
      maturityStatus: 'ready',
    });
    await manager.upsertCropPlot('farmer-1', {
      farmId: 'f1',
      plotId: 'p2',
      cropRaw: 'Tomato',
      sowingDateRaw: '2026-02-15',
      soilCondition: 'dry',
      rootZoneCondition: 'dry',
    });

    let weatherFetches = 0;
    const result = await generateMorningBriefing('farmer-1', {
      contextStore: store,
      now: () => NOW,
      fetchWeather: async () => {
        weatherFetches += 1;
        return { ok: true, bundle: makeDryFreshWeather() };
      },
      fetchMandi: async ({ cropRaw, state }) => ({
        cropRaw,
        state,
        status: 'available',
        modalInrPerKg: 24,
        arrivalDate: '2026-04-05',
        isBenchmark: false,
        isStale: false,
        note: 'Reported local mandi.',
      }),
    });

    assert.equal(weatherFetches, 1);
    assert.equal(result.farms.length, 1);
    assert.equal(result.farms[0]!.plots.length, 2);
    assert.equal(result.farms[0]!.plots[0]!.harvest?.outcome, 'HARVEST_NOW');
    assert.equal(result.farms[0]!.plots[1]!.irrigation?.outcome, 'CONDITIONAL_OPPORTUNITY');
    assert.match(result.formattedText, /North Plot/);
    assert.match(result.formattedText, /₹24\/kg/);
    assert.ok(result.chunks.length >= 1);
  });

  it('2. skips weather fetch when farm location is unconfirmed', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({ store, now: () => NOW });

    await manager.upsertFarm('farmer-1', {
      farmId: 'f1',
      label: 'Unconfirmed Plot',
      location: {
        latitude: 25.59,
        longitude: 85.13,
        precision: 'gps',
        locationSource: 'temporary_gps',
      },
      locationConfirmed: false,
    });
    await manager.upsertCropPlot('farmer-1', {
      farmId: 'f1',
      plotId: 'p1',
      cropRaw: 'Wheat',
    });

    let weatherFetches = 0;
    const result = await generateMorningBriefing('farmer-1', {
      contextStore: store,
      now: () => NOW,
      fetchWeather: async () => {
        weatherFetches += 1;
        return { ok: true, bundle: makeDryFreshWeather() };
      },
    });

    assert.equal(weatherFetches, 0);
    assert.ok(result.farms[0]!.missingInformation.includes('confirmed_farm_location'));
    assert.match(result.formattedText, /not yet confirmed/i);
  });

  it('3. handles weather outage gracefully without discarding mandi data', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({ store, now: () => NOW });

    await manager.upsertFarm('farmer-1', {
      farmId: 'f1',
      label: 'Patna Farm',
      location: {
        latitude: 25.59,
        longitude: 85.13,
        state: 'Bihar',
        precision: 'village',
        locationSource: 'confirmed_geocoding',
      },
      locationConfirmed: true,
    });
    await manager.upsertCropPlot('farmer-1', {
      farmId: 'f1',
      plotId: 'p1',
      cropRaw: 'Wheat',
      maturityStatus: 'ready',
    });

    const result = await generateMorningBriefing('farmer-1', {
      contextStore: store,
      now: () => NOW,
      fetchWeather: async () => ({ ok: false, error: { code: 'TIMEOUT' } }),
      fetchMandi: async ({ cropRaw, state }) => ({
        cropRaw,
        state,
        status: 'available',
        modalInrPerKg: 25,
        arrivalDate: '2026-04-05',
        isBenchmark: false,
        isStale: false,
        note: 'Local mandi.',
      }),
    });

    assert.equal(result.farms[0]!.weatherStatus, 'unavailable');
    assert.equal(result.farms[0]!.plots[0]!.harvest?.outcome, 'INSUFFICIENT_INFORMATION');
    assert.equal(result.farms[0]!.plots[0]!.mandi?.modalInrPerKg, 25);
  });

  it('4. detects HARVEST_PHI_CONFLICT, SPRAY_WEATHER_RISK, STANDING_WATER_CONCERN, stale mandi, and context conflicts', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({ store, now: () => NOW });

    await manager.upsertFarm('farmer-1', {
      farmId: 'f1',
      label: 'Nashik Plot',
      location: {
        latitude: 19.99,
        longitude: 73.78,
        state: 'Maharashtra',
        precision: 'village',
        locationSource: 'confirmed_geocoding',
      },
      locationConfirmed: true,
    });
    await manager.upsertCropPlot('farmer-1', {
      farmId: 'f1',
      plotId: 'p1',
      cropRaw: 'Tomato',
      sowingDateRaw: '2026-01-01',
      soilCondition: 'standing_water',
      maturityStatus: 'ready',
    });
    // Trigger context conflict on sowingDateRaw
    await manager.upsertCropPlot('farmer-1', {
      farmId: 'f1',
      plotId: 'p1',
      cropRaw: 'Tomato',
      sowingDateRaw: '2026-01-20',
    });

    const result = await generateMorningBriefing('farmer-1', {
      contextStore: store,
      now: () => NOW,
      fetchWeather: async () => ({ ok: true, bundle: makeDryFreshWeather() }),
      fetchMandi: async ({ cropRaw, state }) => ({
        cropRaw,
        state,
        status: 'available',
        modalInrPerKg: 18,
        arrivalDate: '2026-04-02',
        isBenchmark: true,
        isStale: true,
        note: 'Stale benchmark.',
      }),
      sprayContextByPlot: {
        p1: {
          activePhiRemainingDays: 5,
          sprayStatus: 'DO_NOT_SPRAY',
          spraySummary: 'Do not spray Tomato today.',
        },
      },
    });

    const codes = new Set(result.conflicts.map((c) => c.code));
    assert.ok(codes.has('HARVEST_PHI_CONFLICT'));
    assert.ok(codes.has('SPRAY_WEATHER_RISK'));
    assert.ok(codes.has('STANDING_WATER_CONCERN'));
    assert.ok(codes.has('HARVEST_URGENCY_STALE_MANDI'));
    assert.ok(codes.has('FARMER_CONTEXT_CONFLICT'));
  });

  it('5. handles multiple farms, missing mandi data, and partial weather data cleanly', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({ store, now: () => NOW });

    await manager.upsertFarm('farmer-multi', {
      farmId: 'f1',
      label: 'Farm One',
      location: {
        latitude: 25.59,
        longitude: 85.13,
        state: 'Bihar',
        precision: 'village',
        locationSource: 'confirmed_geocoding',
      },
      locationConfirmed: true,
    });
    await manager.upsertCropPlot('farmer-multi', {
      farmId: 'f1',
      plotId: 'p1',
      cropRaw: 'Wheat',
      maturityStatus: 'ready',
    });

    await manager.upsertFarm('farmer-multi', {
      farmId: 'f2',
      label: 'Farm Two',
      location: {
        latitude: 18.52,
        longitude: 73.85,
        state: 'Maharashtra',
        precision: 'village',
        locationSource: 'confirmed_geocoding',
      },
      locationConfirmed: true,
    });
    await manager.upsertCropPlot('farmer-multi', {
      farmId: 'f2',
      plotId: 'p2',
      cropRaw: 'Onion',
      maturityStatus: 'ready',
    });

    const partialWeather = makeDryFreshWeather();
    partialWeather.forecast!.hourly24h.push({
      validAt: '2026-04-05T08:00:00+05:30',
      temperatureC: 29,
      precipitationMm: null,
      precipitationProbabilityPct: null,
      relativeHumidityPct: 45,
      windSpeedKmh: 8,
      windGustKmh: 12,
      windDirectionDeg: 90,
      cloudCoverPct: 5,
      solarRadiationWm2: 500,
    });

    let weatherFetches = 0;
    const result = await generateMorningBriefing('farmer-multi', {
      contextStore: store,
      now: () => NOW,
      fetchWeather: async () => {
        weatherFetches += 1;
        return { ok: true, bundle: partialWeather };
      },
      fetchMandi: async ({ cropRaw, state }) => ({
        cropRaw,
        state,
        status: 'unavailable',
        modalInrPerKg: null,
        arrivalDate: null,
        isBenchmark: false,
        isStale: false,
        note: 'No mandi records available.',
      }),
    });

    assert.equal(weatherFetches, 2);
    assert.equal(result.farms.length, 2);
    assert.equal(result.farms[0]!.plots[0]!.harvest?.outcome, 'INSUFFICIENT_INFORMATION');
    assert.equal(result.farms[1]!.plots[0]!.mandi?.status, 'unavailable');
    assert.match(result.formattedText, /Farm One/);
    assert.match(result.formattedText, /Farm Two/);
  });

  it('6. invokes real spray engine with shared weather bundle, handles PHI conflict, and isolates spray errors', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({ store, now: () => NOW });

    await manager.upsertFarm('farmer-spray', {
      farmId: 'f1',
      label: 'Spray Plot',
      location: {
        latitude: 25.59,
        longitude: 85.13,
        state: 'Bihar',
        precision: 'village',
        locationSource: 'confirmed_geocoding',
      },
      locationConfirmed: true,
    });
    await manager.upsertCropPlot('farmer-spray', {
      farmId: 'f1',
      plotId: 'p-phi',
      cropRaw: 'Tomato',
      maturityStatus: 'ready',
    });
    await manager.upsertCropPlot('farmer-spray', {
      farmId: 'f1',
      plotId: 'p-incomplete',
      cropRaw: 'Wheat',
      maturityStatus: 'not_ready',
    });
    await manager.upsertCropPlot('farmer-spray', {
      farmId: 'f1',
      plotId: 'p-err',
      cropRaw: 'Onion',
      maturityStatus: 'not_ready',
    });

    const sharedBundle = makeDryFreshWeather();
    let weatherFetches = 0;
    const seenSprayWeatherRefs: unknown[] = [];

    const result = await generateMorningBriefing('farmer-spray', {
      contextStore: store,
      now: () => NOW,
      fetchWeather: async () => {
        weatherFetches += 1;
        return { ok: true, bundle: sharedBundle };
      },
      sprayInputsByPlot: {
        'p-phi': {
          pesticideName: 'Test Fungicide',
          urgency: 'NORMAL',
          instructions: {
            requiredDryWindowHours: 4,
            maxWindSpeedKmh: 15,
            phiDays: 7,
            phiCountingConvention: 'clear_days',
          },
          harvest: {
            isReadyForHarvest: null,
            expectedHarvestDate: '2026-04-08',
            spoilageDeadlineDays: null,
            quantityDescription: null,
          },
        },
        'p-incomplete': {
          instructions: {
            requiredDryWindowHours: null,
            maxWindSpeedKmh: null,
            phiDays: null,
          },
        },
        'p-err': {
          instructions: {
            requiredDryWindowHours: 4,
            maxWindSpeedKmh: 15,
            phiDays: 3,
          },
        },
      },
      scheduleSpray: (input, nowArg) => {
        seenSprayWeatherRefs.push(input.currentObservation);
        if (input.crop === 'Onion') {
          throw new Error('Simulated spray engine failure');
        }
        return schedulePesticideApplication(input, nowArg);
      },
    });

    assert.equal(weatherFetches, 1);
    assert.equal(seenSprayWeatherRefs.length, 3);
    assert.equal(seenSprayWeatherRefs[0], sharedBundle.observation);

    const phiPlot = result.farms[0]!.plots[0]!;
    assert.equal(phiPlot.sprayResult?.outcome, 'DO_NOT_SPRAY');
    assert.equal(phiPlot.sprayResult?.reasonCode, 'HARVEST_PHI_CONFLICT');
    assert.ok(result.conflicts.some((c) => c.code === 'HARVEST_PHI_CONFLICT'));

    const incompletePlot = result.farms[0]!.plots[1]!;
    assert.equal(incompletePlot.sprayResult?.outcome, 'INSUFFICIENT_INFORMATION');
    assert.ok(!result.conflicts.some((c) => c.plotId === 'p-incomplete' && c.code === 'HARVEST_PHI_CONFLICT'));

    const errPlot = result.farms[0]!.plots[2]!;
    assert.equal(errPlot.sprayResult, null);
    assert.equal(errPlot.spray?.sprayStatus, 'UNKNOWN');
  });
});
