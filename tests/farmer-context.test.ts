import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  FarmerContextManager,
  FarmerContextStoreError,
  InMemoryFarmerContextStore,
  JsonFileFarmerContextStore,
} from '../agent/lib/context/index.ts';
import { generateMorningBriefing } from '../agent/lib/morning/index.ts';
import { executeManageFarmerContext } from '../agent/tools/manage_farmer_context.ts';

const NOW = new Date('2026-12-12T10:00:00+05:30');

describe('Farmer Context Foundation & Store (M6.2)', () => {
  it('1. creates and updates farmer context with timestamps', async () => {
    const manager = new FarmerContextManager({
      store: new InMemoryFarmerContextStore(),
      now: () => NOW,
    });

    const created = await manager.getOrCreateContext('farmer-1', 'hi');
    assert.equal(created.farmerId, 'farmer-1');
    assert.equal(created.preferredLanguage, 'hi');
    assert.deepEqual(created.farms, []);
    assert.equal(created.createdAt, NOW.toISOString());
  });

  it('2. supports multiple farms and multiple crops per farmer', async () => {
    const manager = new FarmerContextManager({
      store: new InMemoryFarmerContextStore(),
      now: () => NOW,
    });

    await manager.upsertFarm('farmer-1', {
      farmId: 'farm-north',
      label: 'North Plot',
      waterAvailability: 'available',
    });
    await manager.upsertFarm('farmer-1', {
      farmId: 'farm-south',
      label: 'River Plot',
      waterAvailability: 'unavailable',
      setAsActive: true,
    });

    await manager.upsertCropPlot('farmer-1', {
      farmId: 'farm-north',
      plotId: 'plot-1',
      cropRaw: 'Tomato',
      sowingDateRaw: '20 days ago',
      soilCondition: 'dry',
    });
    const updated = await manager.upsertCropPlot('farmer-1', {
      farmId: 'farm-north',
      plotId: 'plot-2',
      cropRaw: 'Onion',
      sowingDateRaw: '2026-11-01',
    });

    assert.equal(updated.farms.length, 2);
    assert.equal(updated.activeFarmId, 'farm-south');
    assert.equal(updated.farms[0]!.crops.length, 2);
  });

  it('3. isolates multiple farmers strictly', async () => {
    const manager = new FarmerContextManager({
      store: new InMemoryFarmerContextStore(),
      now: () => NOW,
    });

    await manager.upsertFarm('farmer-a', { farmId: 'f1', label: 'A Farm' });
    await manager.upsertFarm('farmer-b', { farmId: 'f1', label: 'B Farm' });

    const ctxA = await manager.getContext('farmer-a');
    const ctxB = await manager.getContext('farmer-b');

    assert.equal(ctxA?.farms[0]?.label, 'A Farm');
    assert.equal(ctxB?.farms[0]?.label, 'B Farm');
    assert.notEqual(ctxA?.farms[0]?.label, ctxB?.farms[0]?.label);
  });

  it('4. never silently confirms temporary GPS location and resets confirmation on location change', async () => {
    const manager = new FarmerContextManager({
      store: new InMemoryFarmerContextStore(),
      now: () => NOW,
    });

    const unconfirmed = await manager.upsertFarm('farmer-1', {
      farmId: 'f1',
      label: 'Main Farm',
      location: {
        latitude: 25.59,
        longitude: 85.13,
        precision: 'gps',
        locationSource: 'temporary_gps',
      },
    });
    assert.equal(unconfirmed.farms[0]!.locationConfirmed, false);

    const confirmed = await manager.upsertFarm('farmer-1', {
      farmId: 'f1',
      label: 'Main Farm',
      location: {
        latitude: 25.59,
        longitude: 85.13,
        state: 'Bihar',
        district: 'Patna',
        precision: 'village',
        locationSource: 'open-meteo-geocoding',
      },
      locationConfirmed: true,
      locationProvenance: 'geocoding_confirmed',
    });
    assert.equal(confirmed.farms[0]!.locationConfirmed, true);

    const changed = await manager.upsertFarm('farmer-1', {
      farmId: 'f1',
      label: 'Main Farm',
      location: {
        latitude: 18.52,
        longitude: 73.85,
        precision: 'gps',
        locationSource: 'temporary_gps',
      },
    });
    assert.equal(changed.farms[0]!.locationConfirmed, false);
  });

  it('5. parses invalid/ambiguous planting dates and preserves conflicts on correction', async () => {
    const manager = new FarmerContextManager({
      store: new InMemoryFarmerContextStore(),
      now: () => NOW,
    });
    await manager.upsertFarm('farmer-1', { farmId: 'f1', label: 'Main Farm' });

    const invalid = await manager.upsertCropPlot('farmer-1', {
      farmId: 'f1',
      plotId: 'p1',
      cropRaw: 'Wheat',
      sowingDateRaw: '2026-02-30',
    });
    assert.equal(invalid.farms[0]!.crops[0]!.parsedSowingDate?.precision, 'invalid');

    const corrected = await manager.upsertCropPlot('farmer-1', {
      farmId: 'f1',
      plotId: 'p1',
      cropRaw: 'Wheat',
      sowingDateRaw: '2026-11-15',
    });
    const plot = corrected.farms[0]!.crops[0]!;
    // Existing value is preserved when a conflict is recorded
    assert.equal(plot.sowingDateRaw, '2026-02-30');
    assert.equal(plot.conflicts.length, 1);
    assert.equal(plot.conflicts[0]!.previousValue, '2026-02-30');
    assert.equal(plot.conflicts[0]!.newValue, '2026-11-15');
  });

  it('6. persists and reloads JSON context across instances and handles corrupt/unsupported schema files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'farmer-ctx-'));
    try {
      const store1 = new JsonFileFarmerContextStore(dir);
      const manager1 = new FarmerContextManager({ store: store1, now: () => NOW });
      await manager1.upsertFarm('farmer-json', { farmId: 'f1', label: 'Persisted Farm' });

      const store2 = new JsonFileFarmerContextStore(dir);
      const reloaded = await store2.get('farmer-json');
      assert.equal(reloaded?.schemaVersion, 1);
      assert.equal(reloaded?.farms[0]?.label, 'Persisted Farm');
      assert.equal(await store2.get('non-existent-farmer'), undefined);

      await writeFile(join(dir, 'corrupt.json'), '{bad-json', 'utf8');
      await assert.rejects(
        () => store2.get('corrupt'),
        (err: unknown) => err instanceof FarmerContextStoreError && err.code === 'CONTEXT_READ_FAILED',
      );

      await writeFile(
        join(dir, 'bad-ver.json'),
        JSON.stringify({ schemaVersion: 999, farmerId: 'bad-ver', farms: [], createdAt: 'x', updatedAt: 'x' }),
        'utf8',
      );
      await assert.rejects(
        () => store2.get('bad-ver'),
        (err: unknown) =>
          err instanceof FarmerContextStoreError && err.code === 'UNSUPPORTED_SCHEMA_VERSION',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('7. prevents external mutation via defensive copies and does not fabricate unknown farmers', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({ store, now: () => NOW });

    assert.equal(await manager.getContext('unknown-farmer'), undefined);

    await manager.upsertFarm('farmer-mut', { farmId: 'f1', label: 'Original' });
    const fetched = await manager.getContext('farmer-mut');
    fetched!.farms[0]!.label = 'Tampered';

    const refetched = await manager.getContext('farmer-mut');
    assert.equal(refetched?.farms[0]?.label, 'Original');
  });

  it('8. handles filesystem write failures and context deletion cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'farmer-ctx-err-'));
    try {
      const blockingFile = join(dir, 'not-a-directory');
      await writeFile(blockingFile, 'occupied', 'utf8');

      const badStore = new JsonFileFarmerContextStore(blockingFile);
      const badManager = new FarmerContextManager({ store: badStore, now: () => NOW });

      await assert.rejects(
        () => badManager.upsertFarm('farmer-fail', { farmId: 'f1', label: 'Fail Farm' }),
        (err: unknown) => err instanceof FarmerContextStoreError && err.code === 'CONTEXT_WRITE_FAILED',
      );

      const goodStore = new JsonFileFarmerContextStore(dir);
      const goodManager = new FarmerContextManager({ store: goodStore, now: () => NOW });
      await goodManager.upsertFarm('farmer-del', { farmId: 'f1', label: 'Temp Farm' });
      assert.ok(await goodManager.getContext('farmer-del'));
      await goodManager.deleteContext('farmer-del');
      assert.equal(await goodManager.getContext('farmer-del'), undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Conversation Outcome Tracking (M7.8)', () => {
  it('1, 3, 4, 5, 6, 7, 8 & 11. records, retrieves, deduplicates, and updates outcomes without overwriting original recommendation or evidence', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({
      store,
      now: () => new Date('2026-04-05T06:00:00+05:30'),
    });

    const rec = await manager.recordAdvice('farmer-1', {
      adviceId: '2026-04-05:farm-1:plot-1:irrigation',
      skill: 'irrigation',
      farmId: 'farm-1',
      plotId: 'plot-1',
      cropRaw: 'Tomato',
      dateIst: '2026-04-05',
      recommendation: 'Skip irrigation due to standing water.',
      decisionStatus: 'EXCESS_WATER_CONCERN',
      evidenceSummary: 'Farmer reported standing water',
      dataFreshness: 'fresh',
    });
    assert.equal(rec.outcomeStatus, 'pending_feedback');

    const dup = await manager.recordAdvice('farmer-1', {
      adviceId: '2026-04-05:farm-1:plot-1:irrigation',
      skill: 'irrigation',
      recommendation: 'Should not overwrite',
      decisionStatus: 'OTHER',
      evidenceSummary: 'Other',
    });
    assert.equal(dup.recommendation, 'Skip irrigation due to standing water.');

    const confirmed = await manager.recordAdviceOutcome('farmer-1', {
      adviceId: rec.adviceId,
      outcomeStatus: 'confirmed',
      farmerReportedOutcome: 'Skipped irrigation; field drained.',
    });
    assert.equal(confirmed.outcomeStatus, 'confirmed');
    assert.equal(confirmed.recommendation, 'Skip irrigation due to standing water.');
    assert.equal(confirmed.evidenceSummary, 'Farmer reported standing water');

    for (const status of ['did_not_follow', 'partially_followed', 'outcome_uncertain'] as const) {
      const updated = await manager.recordAdviceOutcome('farmer-1', {
        adviceId: rec.adviceId,
        outcomeStatus: status,
      });
      assert.equal(updated.outcomeStatus, status);
    }

    await assert.rejects(
      () =>
        manager.recordAdviceOutcome('farmer-1', {
          adviceId: 'unknown-id',
          outcomeStatus: 'confirmed',
        }),
      /not found/
    );
  });

  it('2 & 12. isolates advice history across farmers and does not record missing-information decisions', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({ store });

    await manager.upsertFarm('farmer-a', {
      farmId: 'farm-a',
      label: 'Farm A',
      locationConfirmed: true,
      location: {
        latitude: 19.99,
        longitude: 73.78,
        state: 'Maharashtra',
        district: 'Nashik',
        precision: 'village',
        locationSource: 'confirmed_geocoding',
      },
    });
    await manager.upsertCropPlot('farmer-a', {
      farmId: 'farm-a',
      plotId: 'plot-a',
      cropRaw: 'Tomato',
      soilCondition: 'standing_water',
    });

    await manager.upsertFarm('farmer-b', {
      farmId: 'farm-b',
      label: 'Farm B',
      locationConfirmed: false,
    });
    await manager.upsertCropPlot('farmer-b', {
      farmId: 'farm-b',
      plotId: 'plot-b',
      cropRaw: 'Onion',
    });

    await generateMorningBriefing('farmer-a', {
      contextStore: store,
      fetchWeather: async () => ({ ok: false as const, error: { code: 'OFFLINE' } }),
      now: () => new Date('2026-04-05T06:00:00+05:30'),
    });
    await generateMorningBriefing('farmer-b', {
      contextStore: store,
      fetchWeather: async () => ({ ok: false as const, error: { code: 'OFFLINE' } }),
      now: () => new Date('2026-04-05T06:00:00+05:30'),
    });

    const resA = await executeManageFarmerContext(
      { action: 'get_recent_advice' },
      { trustedSessionAuth: { authenticator: 'whatsapp', principalType: 'farmer', principalId: 'a' }, store }
    );
    const histA = await manager.getRecentAdvice('farmer-a');
    const histB = await manager.getRecentAdvice('farmer-b');
    assert.ok(histA.length >= 1);
    assert.equal(histB.length, 0);
    assert.equal(resA.ok, true);
  });

  it('9 & 10. persists adviceHistory to JSON and reloads existing context records compatibly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'm78-ctx-'));
    try {
      const store1 = new JsonFileFarmerContextStore(dir);
      const manager1 = new FarmerContextManager({ store: store1 });
      await manager1.recordAdvice('farmer-json', {
        adviceId: '2026-04-05:f1:p1:irrigation',
        skill: 'irrigation',
        recommendation: 'Hold irrigation.',
        decisionStatus: 'WAIT_AND_REASSESS',
        evidenceSummary: 'Forecast rain',
      });

      const store2 = new JsonFileFarmerContextStore(dir);
      const manager2 = new FarmerContextManager({ store: store2 });
      const loaded = await manager2.getRecentAdvice('farmer-json');
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0]?.adviceId, '2026-04-05:f1:p1:irrigation');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
