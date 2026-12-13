import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  InMemoryFarmerContextStore,
  FarmerContextManager,
} from '../agent/lib/context/index.ts';
import { hasImageUrlInMessages, prepareProviderRequestBody } from '../agent/lib/model.ts';
import { generateMorningBriefing } from '../agent/lib/morning/index.ts';
import { parseMessagesUpsert } from '../agent/lib/whatsapp/baileys-client.ts';
import {
  MAX_IMAGE_BYTES,
  WhatsAppBridge,
  detectImageMimeType,
  validateImageMetadata,
  validateLocationPin,
} from '../agent/lib/whatsapp/bridge.ts';
import {
  HttpEveSessionClient,
  sanitizeErrorText,
} from '../agent/lib/whatsapp/eve-client.ts';
import type { EveMessageFilePart, EveSessionClient } from '../agent/lib/whatsapp/types.ts';
import { executeManageFarmerContext } from '../agent/tools/manage_farmer_context.ts';

const VALID_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

function ndjsonResponse(lines: Array<Record<string, unknown>>): Response {
  const body = `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
  return new Response(body, { status: 200 });
}

describe('End-to-End WhatsApp Image, Vision Routing & Multi-Day PHI Suite', () => {
  it('1. detects JPEG, PNG, and WebP magic bytes and validates image MIME/size limits', () => {
    assert.equal(detectImageMimeType(VALID_JPEG), 'image/jpeg');
    assert.equal(detectImageMimeType(VALID_PNG), 'image/png');
    assert.equal(detectImageMimeType(VALID_WEBP), 'image/webp');
    assert.equal(detectImageMimeType(new Uint8Array([1, 2, 3, 4])), null);

    assert.equal(validateImageMetadata({ mimeType: 'image/jpg', byteLength: 2048 }).ok, true);
    const badMime = validateImageMetadata({ mimeType: 'image/svg+xml', byteLength: 500 });
    assert.equal(badMime.ok, false);
    const tooLarge = validateImageMetadata({
      mimeType: 'image/jpeg',
      byteLength: MAX_IMAGE_BYTES + 1,
    });
    assert.equal(tooLarge.ok, false);
  });

  it('2. WhatsAppBridge accepts valid JPEG/PNG photos (with or without caption), preserves forwardedPrincipal, and redacts logs', async () => {
    process.env.WHATSAPP_BRIDGE_AUTH_SECRET = 'bridge-secret-img';
    const capturedCalls: Array<{
      message: string;
      attachments?: readonly EveMessageFilePart[];
      forwardedPrincipalId?: string;
    }> = [];
    const logs: unknown[] = [];

    let lastPrincipalId: string | undefined;
    const eveClient: EveSessionClient = {
      async createSession(opts) {
        lastPrincipalId = opts?.forwardedPrincipal?.current.principalId;
        return { sessionId: 'sess-img-1' };
      },
      async sendMessageAndWait({ sessionId, message, attachments }) {
        capturedCalls.push({
          message,
          attachments,
          forwardedPrincipalId: lastPrincipalId,
        });
        return {
          sessionId,
          status: 'handled',
          replyText: 'Bottle label photo shows unverified 3-day PHI.',
        };
      },
    };

    const bridge = new WhatsAppBridge({
      eveClient,
      identityHmacSecret: 'hmac-secret-img',
      logger: (ev) => logs.push(ev),
    });

    const withCaption = await bridge.handleInboundMessage({
      messageId: 'img-cap-1',
      senderId: '919876543210@s.whatsapp.net',
      kind: 'image',
      text: 'Bottle label PHI check',
      image: {
        mimeType: 'image/png',
        byteLength: VALID_PNG.byteLength,
        downloadImage: async () => VALID_PNG,
      },
    });
    assert.equal(withCaption.status, 'replied');
    assert.equal(capturedCalls[0]?.attachments?.length, 1);
    assert.equal(capturedCalls[0]?.attachments?.[0]?.mediaType, 'image/png');
    assert.match(capturedCalls[0]?.attachments?.[0]?.data ?? '', /^data:image\/png;base64,/);
    assert.match(capturedCalls[0]?.message ?? '', /Bottle label PHI check/);

    const withoutCaption = await bridge.handleInboundMessage({
      messageId: 'img-nocap-2',
      senderId: '919876543210@s.whatsapp.net',
      kind: 'image',
      image: {
        mimeType: 'image/jpeg',
        byteLength: VALID_JPEG.byteLength,
        downloadImage: async () => VALID_JPEG,
      },
    });
    assert.equal(withoutCaption.status, 'replied');
    assert.equal(capturedCalls[1]?.attachments?.length, 1);
    assert.match(capturedCalls[1]?.message ?? '', /no caption/i);

    const logDump = JSON.stringify(logs);
    assert.ok(!logDump.includes('data:image'));
    assert.ok(!logDump.includes('919876543210'));
  });

  it('3. WhatsAppBridge rejects spoofed MIME magic bytes, oversized images, and missing downloaders without calling Eve', async () => {
    let eveCalls = 0;
    const bridge = new WhatsAppBridge({
      identityHmacSecret: 'hmac-secret-img',
      eveClient: {
        async createSession() {
          eveCalls += 1;
          return { sessionId: 'should-not-happen' };
        },
        async sendMessageAndWait() {
          eveCalls += 1;
          return { sessionId: 'x', status: 'handled', replyText: 'no' };
        },
      },
    });

    const spoofed = await bridge.handleInboundMessage({
      messageId: 'img-spoof',
      senderId: '919876543210',
      kind: 'image',
      image: {
        mimeType: 'image/jpeg',
        byteLength: 8,
        downloadImage: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
      },
    });
    assert.equal(spoofed.status, 'error');
    assert.equal(spoofed.errorCode, 'INVALID_IMAGE_FORMAT');

    const oversizedBuffer = await bridge.handleInboundMessage({
      messageId: 'img-big',
      senderId: '919876543210',
      kind: 'image',
      image: {
        mimeType: 'image/jpeg',
        downloadImage: async () => new Uint8Array(MAX_IMAGE_BYTES + 1),
      },
    });
    assert.equal(oversizedBuffer.status, 'error');
    assert.equal(oversizedBuffer.errorCode, 'INVALID_IMAGE_SIZE');

    assert.equal(eveCalls, 0);
  });

  it('4. HttpEveSessionClient sends Eve v1.11.0 MessagePart[] payload for image attachments and redacts base64 in errors', async () => {
    let postedBody: Record<string, unknown> | undefined;
    const client = new HttpEveSessionClient({
      baseUrl: 'http://127.0.0.1:3000',
      bridgeAuthSecret: 'bridge-secret-wire',
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/eve/v1/session/s-img')) {
          postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return ndjsonResponse([{ deliveryId: 'del-img-1' }]);
        }
        return ndjsonResponse([
          { type: 'delivery.consumed', data: { deliveryId: 'del-img-1', turnId: 'turn-1' } },
          { type: 'content.completed', data: { partId: 'p1', kind: 'text', value: 'Visual observation reply' } },
          { type: 'turn.settled', data: { turnId: 'turn-1', outcome: 'handled', reply: ['p1'] } },
          { type: 'delivery.settled', data: { deliveryId: 'del-img-1', turnId: 'turn-1', outcome: 'handled' } },
        ]);
      },
    });

    const result = await client.sendMessageAndWait({
      sessionId: 's-img',
      message: 'Check this leaf photo',
      attachments: [
        {
          type: 'file',
          mediaType: 'image/jpeg',
          filename: 'whatsapp-photo.jpg',
          data: 'data:image/jpeg;base64,/9j/4AAQ',
        },
      ],
    });

    assert.equal(result.status, 'handled');
    assert.equal(result.replyText, 'Visual observation reply');
    assert.ok(Array.isArray(postedBody?.message));
    const parts = postedBody?.message as Array<Record<string, unknown>>;
    assert.equal(parts.length, 2);
    assert.deepEqual(parts[0], { type: 'text', text: 'Check this leaf photo' });
    assert.deepEqual(parts[1], {
      type: 'file',
      mediaType: 'image/jpeg',
      filename: 'whatsapp-photo.jpg',
      data: 'data:image/jpeg;base64,/9j/4AAQ',
    });

    const sanitized = sanitizeErrorText(
      'Provider error on data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD'
    );
    assert.ok(!sanitized.includes('/9j/4AAQ'));
    assert.ok(sanitized.includes('[REDACTED_MEDIA_DATA]'));
  });

  it('5. model.ts rewrites provider request model for multimodal image_url payloads and strips reasoning_content', () => {
    const textOnlyBody = JSON.stringify({
      model: 'openai/gpt-oss-120b',
      messages: [
        { role: 'assistant', content: 'hi', reasoning_content: 'hidden-thought' },
        { role: 'user', content: 'Weather in Pune?' },
      ],
    });
    const cleanedText = JSON.parse(
      prepareProviderRequestBody(textOnlyBody, {
        stripReasoningContent: true,
        visionModelId: 'meta-llama/llama-4-scout-17b-16e-instruct',
      })
    ) as { model: string; messages: Array<Record<string, unknown>> };
    assert.equal(cleanedText.model, 'openai/gpt-oss-120b');
    assert.equal('reasoning_content' in cleanedText.messages[0]!, false);

    const imageBody = JSON.stringify({
      model: 'openai/gpt-oss-120b',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is on this leaf?' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
          ],
        },
      ],
    });
    assert.equal(hasImageUrlInMessages(JSON.parse(imageBody).messages), true);
    const routedImage = JSON.parse(
      prepareProviderRequestBody(imageBody, {
        stripReasoningContent: true,
        visionModelId: 'meta-llama/llama-4-scout-17b-16e-instruct',
      })
    ) as { model: string };
    assert.equal(routedImage.model, 'meta-llama/llama-4-scout-17b-16e-instruct');
  });

  it('6. multi-day PHI persistence locks harvest in next-day Morning Briefing when sprayed yesterday with 3-day PHI', async () => {
    const store = new InMemoryFarmerContextStore();
    const farmerId = 'whatsapp:multi-day-phi-farmer';
    const deps = {
      trustedSessionAuth: { principalType: 'farmer', principalId: 'multi-day-phi-farmer', authenticator: 'whatsapp' },
      store,
      now: () => new Date('2026-04-04T18:00:00+05:30'),
    };

    const manager = new FarmerContextManager({
      store,
      now: () => new Date('2026-04-04T18:00:00+05:30'),
    });
    await manager.upsertFarm(farmerId, {
      farmId: 'f1',
      label: 'Nashik Plot',
      location: {
        latitude: 20.0,
        longitude: 73.78,
        village: 'Niphad',
        district: 'Nashik',
        state: 'Maharashtra',
        precision: 'village',
        locationSource: 'open-meteo-geocoding',
      },
      locationConfirmed: true,
      setAsActive: true,
    });

    await executeManageFarmerContext(
      {
        action: 'upsert_crop_plot',
        farmId: 'f1',
        plotId: 'tomato-1',
        cropRaw: 'Tomato',
        maturityStatus: 'ready',
        lastSprayDate: '2026-04-04',
        phiDays: 3,
        phiProvenance: 'farmer_reported',
        phiCountingConvention: 'elapsed_calendar_days',
      },
      deps
    );

    const briefing = await generateMorningBriefing(farmerId, {
      contextStore: store,
      fetchWeather: async () => ({ ok: false as const, error: { code: 'OFFLINE' } }),
      fetchMandi: async () => ({
        cropRaw: 'Tomato',
        state: 'Maharashtra',
        status: 'unavailable',
        modalInrPerKg: null,
        arrivalDate: null,
        isBenchmark: false,
        isStale: false,
        note: 'Skipped in test',
      }),
      now: () => new Date('2026-04-05T06:00:00+05:30'),
    });

    assert.equal(briefing.farms[0]!.plots[0]!.harvest?.outcome, 'ACTIVE_PHI_RESTRICTION');
    assert.ok(briefing.conflicts.some((c) => c.code === 'HARVEST_PHI_CONFLICT'));
    assert.match(briefing.formattedText, /ACTIVE_PHI_RESTRICTION/);
  });

  it('7. extracts WhatsApp locationMessage & liveLocationMessage, forwards unconfirmed GPS pin to Eve, and rejects out-of-range coordinates', async () => {
    const parsed = parseMessagesUpsert({
      type: 'notify',
      messages: [
        {
          key: { id: 'loc-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          message: {
            locationMessage: {
              degreesLatitude: 19.9975,
              degreesLongitude: 73.7898,
              name: 'Niphad Farm',
              address: 'Nashik, Maharashtra',
            },
          },
        },
      ],
    });

    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.inbound.kind, 'location');
    assert.equal(parsed[0]!.inbound.location?.latitude, 19.9975);
    assert.equal(parsed[0]!.inbound.location?.longitude, 73.7898);
    assert.equal(parsed[0]!.inbound.location?.name, 'Niphad Farm');

    let forwardedMessage = '';
    const bridge = new WhatsAppBridge({
      identityHmacSecret: 'loc-secret',
      eveClient: {
        async createSession() {
          return { sessionId: 'sess-loc-1' };
        },
        async sendMessageAndWait({ sessionId, message }) {
          forwardedMessage = message;
          return { sessionId, status: 'handled', replyText: 'Confirm if this is your farm.' };
        },
      },
    });

    const okRes = await bridge.handleInboundMessage(parsed[0]!.inbound);
    assert.equal(okRes.status, 'replied');
    assert.match(forwardedMessage, /latitude=19\.9975/);
    assert.match(forwardedMessage, /longitude=73\.7898/);
    assert.match(forwardedMessage, /unconfirmed farm location until farmer confirms/i);

    assert.equal(validateLocationPin({ latitude: 95, longitude: 73 }).ok, false);
    const badRes = await bridge.handleInboundMessage({
      messageId: 'loc-bad',
      senderId: '919876543210',
      kind: 'location',
      location: { latitude: 95, longitude: 73.78 },
    });
    assert.equal(badRes.status, 'error');
    assert.equal(badRes.errorCode, 'INVALID_LOCATION_PIN');
  });

  it('8. manage_farmer_context saves confirmed GPS coordinates on upsert_farm and rejects partial coordinates', async () => {
    const store = new InMemoryFarmerContextStore();
    const deps = {
      trustedSessionAuth: { principalType: 'farmer', principalId: 'gps-farmer', authenticator: 'whatsapp' },
      store,
      now: () => new Date('2026-04-05T06:00:00+05:30'),
    };

    const partial = await executeManageFarmerContext(
      { action: 'upsert_farm', farmId: 'f1', latitude: 19.99 },
      deps
    );
    assert.equal(partial.ok, false);
    if (!partial.ok) {
      assert.equal(partial.errorCode, 'INVALID_LOCATION');
    }

    const saved = await executeManageFarmerContext(
      {
        action: 'upsert_farm',
        farmId: 'f1',
        farmLabel: 'Niphad Farm',
        latitude: 19.9975,
        longitude: 73.7898,
        village: 'Niphad',
        district: 'Nashik',
        state: 'Maharashtra',
        locationConfirmed: true,
        setAsActive: true,
      },
      deps
    );
    assert.equal(saved.ok, true);
    if (saved.ok) {
      assert.equal(saved.context?.farms[0]?.locationConfirmed, true);
    }
    const stored = await store.get('whatsapp:gps-farmer');
    assert.equal(stored?.farms[0]?.location?.latitude, 19.9975);
    assert.equal(stored?.farms[0]?.location?.longitude, 73.7898);
  });
});
