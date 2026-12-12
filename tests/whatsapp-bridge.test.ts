import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SESSION_IDLE_TTL_MS,
  InMemoryProcessedMessageStore,
  InMemoryWhatsAppSessionStore,
  WhatsAppBridge,
  chunkWhatsAppMessage,
  formatForWhatsApp,
  normalizeSenderId,
} from '../agent/lib/whatsapp/bridge.ts';
import {
  EveClientError,
  HttpEveSessionClient,
  sanitizeErrorText,
} from '../agent/lib/whatsapp/eve-client.ts';
import type { EveSessionClient, EveTurnResult } from '../agent/lib/whatsapp/types.ts';

function createMockEveClient(options?: {
  onSend?: (opts: {
    sessionId: string;
    message: string;
    idempotencyKey?: string;
  }) => Promise<EveTurnResult>;
}) {
  let sessionSeq = 0;
  const createdSessions: string[] = [];
  const sentMessages: Array<{ sessionId: string; message: string; idempotencyKey?: string }> = [];

  const client: EveSessionClient = {
    async createSession() {
      sessionSeq += 1;
      const sessionId = `eve-sess-${sessionSeq}`;
      createdSessions.push(sessionId);
      return { sessionId };
    },
    async sendMessageAndWait(opts) {
      sentMessages.push(opts);
      if (options?.onSend) {
        return options.onSend(opts);
      }
      return {
        sessionId: opts.sessionId,
        deliveryId: `del-${sentMessages.length}`,
        replyText: `Reply for "${opts.message}" on ${opts.sessionId}`,
        status: 'handled',
      };
    },
  };

  return { client, createdSessions, sentMessages };
}

function ndjsonStream(lines: unknown[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const text = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

describe('WhatsApp Bridge & Eve HTTP Client (M4.1)', () => {
  it('1. normalizes sender phone numbers and JIDs consistently and rejects invalid senders', () => {
    assert.equal(normalizeSenderId('+91 98765-43210'), '919876543210');
    assert.equal(normalizeSenderId('919876543210@s.whatsapp.net'), '919876543210');
    assert.equal(normalizeSenderId('  (91) 98765 43210 '), '919876543210');
    assert.equal(normalizeSenderId(''), null);
    assert.equal(normalizeSenderId('abc'), null);
    assert.equal(normalizeSenderId('123'), null);
  });

  it('2. isolates one Eve session per WhatsApp sender and ignores untrusted session IDs', async () => {
    const mock = createMockEveClient();
    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const resA = await bridge.handleInboundMessage({
      messageId: 'm-a1',
      senderId: '+91 90000 00001',
      kind: 'text',
      text: 'Should I irrigate tomatoes?',
      untrustedSessionId: 'hijacked-session-id',
    });

    const resB = await bridge.handleInboundMessage({
      messageId: 'm-b1',
      senderId: '919000000002@s.whatsapp.net',
      kind: 'text',
      text: 'What is wheat price in Patna?',
    });

    assert.equal(resA.status, 'replied');
    assert.equal(resB.status, 'replied');
    assert.equal(resA.eveSessionId, 'eve-sess-1');
    assert.equal(resB.eveSessionId, 'eve-sess-2');
    assert.notEqual(resA.eveSessionId, 'hijacked-session-id');
    assert.deepEqual(mock.createdSessions, ['eve-sess-1', 'eve-sess-2']);
  });

  it('3. reuses the same Eve session across turns for the same sender', async () => {
    const mock = createMockEveClient();
    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const turn1 = await bridge.handleInboundMessage({
      messageId: 'm-1',
      senderId: '919876543210@s.whatsapp.net',
      kind: 'text',
      text: 'Haveli, Pune',
      receivedAtMs: 1_000,
    });

    const turn2 = await bridge.handleInboundMessage({
      messageId: 'm-2',
      senderId: '+91 98765-43210',
      kind: 'text',
      text: 'Yes, confirm',
      receivedAtMs: 2_000,
    });

    assert.equal(turn1.eveSessionId, 'eve-sess-1');
    assert.equal(turn2.eveSessionId, 'eve-sess-1');
    assert.equal(mock.createdSessions.length, 1);
    assert.equal(mock.sentMessages.length, 2);
  });

  it('4. suppresses duplicate message IDs without calling Eve again', async () => {
    const mock = createMockEveClient();
    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const first = await bridge.handleInboundMessage({
      messageId: 'wamid.dup.1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Tomato price today?',
      receivedAtMs: 1_000,
    });

    const duplicate = await bridge.handleInboundMessage({
      messageId: 'wamid.dup.1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Tomato price today?',
      receivedAtMs: 2_000,
    });

    assert.equal(first.status, 'replied');
    assert.equal(duplicate.status, 'duplicate_ignored');
    assert.deepEqual(duplicate.outboundMessages, []);
    assert.equal(mock.sentMessages.length, 1);
  });

  it('5. resets the sender session on "reset" or "start over" and creates a fresh session next turn', async () => {
    const mock = createMockEveClient();
    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const turn1 = await bridge.handleInboundMessage({
      messageId: 'm-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Wheat weather',
    });
    assert.equal(turn1.eveSessionId, 'eve-sess-1');

    const resetRes = await bridge.handleInboundMessage({
      messageId: 'm-2',
      senderId: '919876543210',
      kind: 'text',
      text: '  Start Over ',
    });
    assert.equal(resetRes.status, 'session_reset');
    assert.equal(resetRes.resetPerformed, true);
    assert.equal(mock.sentMessages.length, 1);

    const turn3 = await bridge.handleInboundMessage({
      messageId: 'm-3',
      senderId: '919876543210',
      kind: 'text',
      text: 'New question',
    });
    assert.equal(turn3.eveSessionId, 'eve-sess-2');
    assert.equal(mock.createdSessions.length, 2);
  });

  it('6. expires idle sessions after 6 hours and starts a fresh Eve session', async () => {
    let currentNow = 10_000;
    const mock = createMockEveClient();
    const bridge = new WhatsAppBridge({
      eveClient: mock.client,
      now: () => currentNow,
    });

    const first = await bridge.handleInboundMessage({
      messageId: 'm-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'First turn',
    });
    assert.equal(first.eveSessionId, 'eve-sess-1');

    currentNow += DEFAULT_SESSION_IDLE_TTL_MS + 1;

    const afterExpiry = await bridge.handleInboundMessage({
      messageId: 'm-2',
      senderId: '919876543210',
      kind: 'text',
      text: 'After 6 hours',
    });
    assert.equal(afterExpiry.eveSessionId, 'eve-sess-2');
    assert.equal(mock.createdSessions.length, 2);
  });

  it('7. processes same-sender messages sequentially while running distinct senders in parallel', async () => {
    const events: string[] = [];
    let releaseFirstA!: () => void;
    const firstAGate = new Promise<void>((resolve) => {
      releaseFirstA = resolve;
    });

    const mock = createMockEveClient({
      async onSend(opts) {
        events.push(`start:${opts.message}`);
        if (opts.message === 'A1') {
          await firstAGate;
        }
        events.push(`end:${opts.message}`);
        return {
          sessionId: opts.sessionId,
          replyText: `done:${opts.message}`,
          status: 'handled',
        };
      },
    });

    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const pA1 = bridge.handleInboundMessage({
      messageId: 'a1',
      senderId: '919000000001',
      kind: 'text',
      text: 'A1',
    });
    const pA2 = bridge.handleInboundMessage({
      messageId: 'a2',
      senderId: '919000000001',
      kind: 'text',
      text: 'A2',
    });
    const pB1 = bridge.handleInboundMessage({
      messageId: 'b1',
      senderId: '919000000002',
      kind: 'text',
      text: 'B1',
    });

    // Wait briefly so B1 can finish while A1 is still blocked
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(events.includes('start:B1'));
    assert.ok(events.includes('end:B1'));
    assert.ok(!events.includes('start:A2'), 'A2 must wait for A1 to finish');

    releaseFirstA();
    const [rA1, rA2, rB1] = await Promise.all([pA1, pA2, pB1]);

    assert.equal(rA1.status, 'replied');
    assert.equal(rA2.status, 'replied');
    assert.equal(rB1.status, 'replied');
    assert.ok(events.indexOf('end:A1') < events.indexOf('start:A2'));
  });

  it('8. enforces per-sender rate limiting', async () => {
    const mock = createMockEveClient();
    const bridge = new WhatsAppBridge({
      eveClient: mock.client,
      rateLimitMaxMessages: 2,
      rateLimitWindowMs: 60_000,
    });

    const r1 = await bridge.handleInboundMessage({
      messageId: 'm-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'One',
      receivedAtMs: 1_000,
    });
    const r2 = await bridge.handleInboundMessage({
      messageId: 'm-2',
      senderId: '919876543210',
      kind: 'text',
      text: 'Two',
      receivedAtMs: 2_000,
    });
    const r3 = await bridge.handleInboundMessage({
      messageId: 'm-3',
      senderId: '919876543210',
      kind: 'text',
      text: 'Three',
      receivedAtMs: 3_000,
    });

    assert.equal(r1.status, 'replied');
    assert.equal(r2.status, 'replied');
    assert.equal(r3.status, 'rate_limited');
    assert.equal(mock.sentMessages.length, 2);
  });

  it('9. returns friendly guidance for unsupported image and audio messages without calling Eve', async () => {
    const mock = createMockEveClient();
    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const imgRes = await bridge.handleInboundMessage({
      messageId: 'img-1',
      senderId: '919876543210',
      kind: 'image',
    });
    const audioRes = await bridge.handleInboundMessage({
      messageId: 'aud-1',
      senderId: '919876543210',
      kind: 'audio',
    });

    assert.equal(imgRes.status, 'unsupported_media');
    assert.match(imgRes.outboundMessages[0]!, /text messages/i);
    assert.equal(audioRes.status, 'unsupported_media');
    assert.match(audioRes.outboundMessages[0]!, /voice or audio/i);
    assert.equal(mock.createdSessions.length, 0);
  });

  it('10. handles empty text messages gracefully without calling Eve', async () => {
    const mock = createMockEveClient();
    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const res = await bridge.handleInboundMessage({
      messageId: 'empty-1',
      senderId: '919876543210',
      kind: 'text',
      text: '   ',
    });

    assert.equal(res.status, 'empty_message');
    assert.equal(res.outboundMessages.length, 1);
    assert.equal(mock.createdSessions.length, 0);
  });

  it('11. formats markdown for WhatsApp and chunks messages exceeding 4096 characters', async () => {
    const formatted = formatForWhatsApp('### Spray Advice\n\n**Wait** until wind drops.\n\n\n\nCheck again.');
    assert.equal(formatted, '*Spray Advice*\n\n*Wait* until wind drops.\n\nCheck again.');

    const longBody = Array.from({ length: 200 }, (_, i) => `Line ${i + 1}: Irrigation status note.`).join('\n');
    assert.ok(longBody.length > 4096);

    const chunks = chunkWhatsAppMessage(longBody, 4096);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 4096);
    }

    const mock = createMockEveClient({
      async onSend({ sessionId }) {
        return { sessionId, replyText: longBody, status: 'handled' };
      },
    });
    const bridge = new WhatsAppBridge({ eveClient: mock.client });
    const res = await bridge.handleInboundMessage({
      messageId: 'long-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Long reply',
    });
    assert.equal(res.status, 'replied');
    assert.ok(res.outboundMessages.length >= 2);
    assert.ok(res.outboundMessages.every((c) => c.length <= 4096));
  });

  it('12. HttpEveSessionClient creates session, dispatches message, and parses Eve NDJSON stream', async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push(`${init?.method ?? 'GET'} ${url}`);

      if (url.endsWith('/eve/v1/session') && init?.method === 'POST') {
        return Response.json({ ok: true, sessionId: 'sess-ndjson-1' }, { status: 202 });
      }
      if (url.endsWith('/eve/v1/session/sess-ndjson-1') && init?.method === 'POST') {
        return Response.json(
          { ok: true, sessionId: 'sess-ndjson-1', deliveryId: 'del-99', inbox: 'default' },
          { status: 202 }
        );
      }
      if (url.endsWith('/eve/v1/session/sess-ndjson-1/stream')) {
        return new Response(
          ndjsonStream([
            { $eve: 'heartbeat' },
            {
              at: '2026-12-12T10:00:00Z',
              facts: [
                { type: 'delivery.consumed', data: { deliveryId: 'del-99', turnId: 'turn-1' } },
                {
                  type: 'content.completed',
                  data: { partId: 'part-1', kind: 'text', value: 'Wait before spraying.' },
                },
              ],
            },
            {
              at: '2026-12-12T10:00:01Z',
              facts: [
                { type: 'turn.settled', data: { turnId: 'turn-1', outcome: 'handled', reply: ['part-1'] } },
                { type: 'delivery.settled', data: { deliveryId: 'del-99', turnId: 'turn-1', outcome: 'handled' } },
              ],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } }
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const client = new HttpEveSessionClient({
      baseUrl: 'http://127.0.0.1:4123/',
      fetchImpl: mockFetch,
    });

    const created = await client.createSession();
    assert.equal(created.sessionId, 'sess-ndjson-1');

    const turn = await client.sendMessageAndWait({
      sessionId: created.sessionId,
      message: 'Should I spray?',
      idempotencyKey: 'msg-99',
    });

    assert.equal(turn.status, 'handled');
    assert.equal(turn.replyText, 'Wait before spraying.');
    assert.equal(calls.length, 3);
  });

  it('13. HttpEveSessionClient handles HTTP errors, invalid JSON, and timeouts safely', async () => {
    const errorFetch: typeof fetch = async () =>
      new Response('Internal Server Error', { status: 500 });
    const client500 = new HttpEveSessionClient({ fetchImpl: errorFetch });
    await assert.rejects(
      () => client500.createSession(),
      (err: unknown) => err instanceof EveClientError && err.code === 'SESSION_CREATE_FAILED'
    );

    const badJsonFetch: typeof fetch = async () =>
      new Response('not-json', { status: 202 });
    const clientBadJson = new HttpEveSessionClient({ fetchImpl: badJsonFetch });
    await assert.rejects(
      () => clientBadJson.createSession(),
      (err: unknown) => err instanceof EveClientError && err.code === 'INVALID_RESPONSE'
    );

    const slowFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    const clientTimeout = new HttpEveSessionClient({ fetchImpl: slowFetch, timeoutMs: 25 });
    await assert.rejects(
      () => clientTimeout.createSession(),
      (err: unknown) => err instanceof EveClientError && err.code === 'TIMEOUT'
    );
  });

  it('14. sanitizes credentials and URLs in errors and enforces bounded in-memory stores', async () => {
    const sanitized = sanitizeErrorText(
      'Failed calling https://openrouter.ai/api/v1 with Bearer secretToken123 and key sk-or-v1-abcdef12345'
    );
    assert.ok(!sanitized.includes('sk-or-v1-abcdef12345'));
    assert.ok(!sanitized.includes('secretToken123'));
    assert.ok(!sanitized.includes('https://openrouter.ai'));

    const mock = createMockEveClient({
      async onSend() {
        throw new Error('Upstream failed at http://127.0.0.1:3000 with sk-or-secret999');
      },
    });
    const bridge = new WhatsAppBridge({ eveClient: mock.client });
    const res = await bridge.handleInboundMessage({
      messageId: 'err-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Hello',
    });
    assert.equal(res.status, 'error');
    assert.ok(res.safeError && !res.safeError.includes('sk-or-secret999'));
    assert.ok(res.safeError && !res.safeError.includes('127.0.0.1'));

    const sessionStore = new InMemoryWhatsAppSessionStore(2);
    await sessionStore.set({
      normalizedSenderId: '1111111',
      eveSessionId: 's1',
      createdAtMs: 1,
      lastActivityAtMs: 1,
    });
    await sessionStore.set({
      normalizedSenderId: '2222222',
      eveSessionId: 's2',
      createdAtMs: 2,
      lastActivityAtMs: 2,
    });
    await sessionStore.set({
      normalizedSenderId: '3333333',
      eveSessionId: 's3',
      createdAtMs: 3,
      lastActivityAtMs: 3,
    });
    assert.equal(await sessionStore.size(), 2);
    assert.equal(await sessionStore.get('1111111'), undefined);

    const dedupStore = new InMemoryProcessedMessageStore(1_000, 2);
    await dedupStore.add('id1', 100);
    await dedupStore.add('id2', 200);
    await dedupStore.add('id3', 300);
    assert.equal(await dedupStore.size(), 2);
    assert.equal(await dedupStore.has('id1', 300), false);
  });
});
