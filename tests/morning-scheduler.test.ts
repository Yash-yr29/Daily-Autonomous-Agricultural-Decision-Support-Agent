import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  FarmerContextManager,
  InMemoryFarmerContextStore,
} from '../agent/lib/context/index.ts';
import {
  InMemoryMorningDeliveryLog,
  MorningAdvisorScheduler,
} from '../agent/lib/morning/scheduler.ts';
import { deriveWhatsAppFarmerPrincipal } from '../agent/lib/whatsapp/bridge.ts';

const NOW_IST = new Date('2026-04-05T06:00:00+05:30');

function makeOrchestratorDeps(store = new InMemoryFarmerContextStore()) {
  const manager = new FarmerContextManager({ store });
  return {
    contextStore: store,
    manager,
    fetchWeather: async () => ({ ok: false as const, error: { code: 'OFFLINE' } }),
  };
}

describe('MorningAdvisorScheduler Hardening (M7.5)', () => {
  it('1, 2 & 3. prevents duplicate concurrent sends for same (farmerId, dateIst) while allowing different farmers and dates independently', async () => {
    const deps = makeOrchestratorDeps();
    await deps.manager.upsertFarm('f1', { farmId: 'farm-1', label: 'Plot 1' });
    await deps.manager.upsertFarm('f2', { farmId: 'farm-2', label: 'Plot 2' });

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const sentTo: string[] = [];
    let currentNow = NOW_IST;

    const scheduler = new MorningAdvisorScheduler({
      orchestratorDeps: deps,
      now: () => currentNow,
      maxRetries: 0,
      sendChunks: async (farmerId) => {
        if (farmerId === 'f1' && sentTo.filter((id) => id === 'f1').length === 0) {
          sentTo.push(farmerId);
          await gate;
          return;
        }
        sentTo.push(farmerId);
      },
    });

    const p1 = scheduler.runOnce(['f1']);
    // Yield a microtask so f1 enters inFlightKeys
    await Promise.resolve();
    const p2 = scheduler.runOnce(['f1', 'f2']);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.deepEqual(r1.sent, ['f1']);
    assert.deepEqual(r2.skippedInFlight, ['f1']);
    assert.deepEqual(r2.sent, ['f2']);
    assert.equal(sentTo.filter((id) => id === 'f1').length, 1);

    // Different date executes independently
    currentNow = new Date('2026-04-06T06:00:00+05:30');
    const r3 = await scheduler.runOnce(['f1']);
    assert.deepEqual(r3.sent, ['f1']);
  });

  it('4, 5, 6 & 7. enforces bounded retries, capped exponential backoff, success after retry, permanent failure, and no delay after final failure', async () => {
    const deps = makeOrchestratorDeps();
    const deliveryLog = new InMemoryMorningDeliveryLog();
    const sleeps: number[] = [];
    let attemptsForF1 = 0;
    let attemptsForF2 = 0;

    const scheduler = new MorningAdvisorScheduler({
      orchestratorDeps: deps,
      deliveryLog,
      now: () => NOW_IST,
      maxRetries: 3,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 250,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      sendChunks: async (farmerId) => {
        if (farmerId === 'f1') {
          attemptsForF1 += 1;
          if (attemptsForF1 < 3) {
            throw Object.assign(new Error('transient'), { code: 'TEMP_ERR' });
          }
          return;
        }
        attemptsForF2 += 1;
        throw Object.assign(new Error('permanent'), { code: 'PERM_ERR' });
      },
    });

    const res = await scheduler.runOnce(['f1', 'f2']);

    // f1 succeeded on 3rd attempt (2 retries -> sleeps 100, 200)
    assert.deepEqual(res.sent, ['f1']);
    assert.equal(attemptsForF1, 3);
    assert.equal(deliveryLog.get('f1', res.dateIst)?.status, 'sent');
    assert.equal(deliveryLog.get('f1', res.dateIst)?.attempts, 3);

    // f2 failed after 4 total attempts (1 initial + 3 retries -> sleeps 100, 200, 250; no sleep after 4th)
    assert.deepEqual(res.failed, [{ farmerId: 'f2', errorCode: 'PERM_ERR' }]);
    assert.equal(attemptsForF2, 4);
    assert.equal(deliveryLog.get('f2', res.dateIst)?.status, 'failed');
    assert.equal(deliveryLog.get('f2', res.dateIst)?.attempts, 4);
    assert.deepEqual(sleeps, [100, 200, 100, 200, 250]);

    // Invalid retry config rejected
    assert.throws(
      () =>
        new MorningAdvisorScheduler({
          orchestratorDeps: deps,
          sendChunks: async () => {},
          maxRetries: -1,
        }),
      /maxRetries/,
    );
  });

  it('8, 9, 10 & 11. start/stop are idempotent, allow restarting, and stop cleanly during active execution without scheduling after stop', async () => {
    const deps = makeOrchestratorDeps();
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let sendCount = 0;

    const scheduler = new MorningAdvisorScheduler({
      orchestratorDeps: deps,
      now: () => NOW_IST,
      maxRetries: 0,
      sendChunks: async () => {
        sendCount += 1;
        await sendGate;
      },
    });

    scheduler.start(() => ['f1']);
    scheduler.start(() => ['f1']); // idempotent
    scheduler.stop();
    scheduler.stop(); // idempotent

    // Restart after stop
    scheduler.start(() => ['f1']);
    const activeRun = scheduler.runOnce(['f1']);
    await Promise.resolve();
    scheduler.stop();

    // Active execution completes safely when awaited via waitForIdle
    releaseSend();
    await scheduler.waitForIdle();
    const summary = await activeRun;
    assert.deepEqual(summary.sent, ['f1']);
    assert.equal(sendCount, 1);
  });

  it('12 & 13. new InMemoryMorningDeliveryLog has no prior records after restart and status sent reflects callback completion', async () => {
    const deps = makeOrchestratorDeps();
    const log1 = new InMemoryMorningDeliveryLog();
    const scheduler1 = new MorningAdvisorScheduler({
      orchestratorDeps: deps,
      deliveryLog: log1,
      now: () => NOW_IST,
      maxRetries: 0,
      sendChunks: async () => {
        // Callback completes without throwing; does not prove WhatsApp delivery
      },
    });

    const r1 = await scheduler1.runOnce(['f1']);
    assert.equal(log1.get('f1', r1.dateIst)?.status, 'sent');

    // Simulated restart with fresh InMemoryMorningDeliveryLog
    const log2 = new InMemoryMorningDeliveryLog();
    assert.equal(log2.get('f1', r1.dateIst), undefined);
  });

  it('M7.6.2. end-to-end morning briefing integration across FarmerContextStore, orchestrator, formatter, chunking, scheduler, and outbound callback', async () => {
    const store = new InMemoryFarmerContextStore();
    const manager = new FarmerContextManager({ store });
    const deliveryLog = new InMemoryMorningDeliveryLog();

    const farmerA = `whatsapp:${deriveWhatsAppFarmerPrincipal('919876543210', 'm762-secret').current.principalId}`;
    const farmerB = `whatsapp:${deriveWhatsAppFarmerPrincipal('919111111111', 'm762-secret').current.principalId}`;

    await manager.upsertFarm(farmerA, {
      farmId: 'farm-a',
      label: 'Nashik North Plot',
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
    await manager.upsertCropPlot(farmerA, {
      farmId: 'farm-a',
      plotId: 'plot-a',
      cropRaw: 'Tomato',
      soilCondition: 'standing_water',
    });

    await manager.upsertFarm(farmerB, {
      farmId: 'farm-b',
      label: 'Patna South Plot',
      locationConfirmed: false,
    });
    await manager.upsertCropPlot(farmerB, {
      farmId: 'farm-b',
      plotId: 'plot-b',
      cropRaw: 'Onion',
    });

    const delivered = new Map<string, string[]>();
    const scheduler = new MorningAdvisorScheduler({
      orchestratorDeps: {
        contextStore: store,
        fetchWeather: async () => ({ ok: false as const, error: { code: 'OFFLINE' } }),
      },
      deliveryLog,
      now: () => NOW_IST,
      maxRetries: 0,
      sendChunks: async (farmerId, chunks) => {
        delivered.set(farmerId, chunks);
      },
    });

    const summary = await scheduler.runOnce([farmerA, farmerB]);
    assert.deepEqual(summary.sent, [farmerA, farmerB]);

    const chunksA = delivered.get(farmerA) ?? [];
    const chunksB = delivered.get(farmerB) ?? [];
    assert.ok(chunksA.length >= 1);
    assert.ok(chunksB.length >= 1);
    for (const chunk of [...chunksA, ...chunksB]) {
      assert.ok(chunk.length <= 4096);
    }

    const textA = chunksA.join('\n');
    const textB = chunksB.join('\n');

    // Isolation: no cross-farmer farm/crop leakage
    assert.ok(textA.includes('Nashik North Plot'));
    assert.ok(textA.includes('Tomato'));
    assert.ok(!textA.includes('Patna South Plot'));
    assert.ok(!textA.includes('Onion'));

    assert.ok(textB.includes('Patna South Plot'));
    assert.ok(textB.includes('Onion'));
    assert.ok(!textB.includes('Nashik North Plot'));
    assert.ok(!textB.includes('Tomato'));

    // Safety warning preserved for standing water
    assert.ok(textA.includes('EXCESS_WATER_CONCERN'));

    // Delivery log isolated by farmer/date (status 'sent' = callback completed)
    assert.equal(deliveryLog.get(farmerA, summary.dateIst)?.status, 'sent');
    assert.equal(deliveryLog.get(farmerB, summary.dateIst)?.status, 'sent');
  });
});
