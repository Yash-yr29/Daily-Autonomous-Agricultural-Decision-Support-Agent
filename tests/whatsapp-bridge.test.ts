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
  normalizeIdempotencyKey,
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

  it('15. incomplete EOF throws INCOMPLETE_STREAM instead of returning empty handled text', async () => {
    const eofFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/eve/v1/session/s-eof') && init?.method === 'POST') {
        return Response.json({ ok: true, sessionId: 's-eof', deliveryId: 'del-eof' }, { status: 202 });
      }
      return new Response(
        ndjsonStream([
          { $eve: 'heartbeat' },
          { at: '2026-12-12T10:00:00Z', facts: [{ type: 'delivery.consumed', data: { deliveryId: 'del-eof', turnId: 't-1' } }] },
        ]),
        { status: 200, headers: { 'content-type': 'application/x-ndjson' } }
      );
    };

    const client = new HttpEveSessionClient({ fetchImpl: eofFetch });
    await assert.rejects(
      () => client.sendMessageAndWait({ sessionId: 's-eof', message: 'Hi' }),
      (err: unknown) => err instanceof EveClientError && err.code === 'INCOMPLETE_STREAM' && err.retryable
    );
  });

  it('16. reconnects on stream.lease-ended using incremental cursor and fails if still unsettled', async () => {
    let streamCalls = 0;
    const seenUrls: string[] = [];
    const leaseFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/eve/v1/session/s-lease') && init?.method === 'POST') {
        return Response.json({ ok: true, sessionId: 's-lease', deliveryId: 'del-lease' }, { status: 202 });
      }
      streamCalls += 1;
      seenUrls.push(url);
      if (streamCalls === 1) {
        return new Response(
          ndjsonStream([
            {
              at: '2026-12-12T10:00:00Z',
              facts: [{ type: 'delivery.consumed', data: { deliveryId: 'del-lease', turnId: 't-1' } }],
            },
            { $eve: 'stream.lease-ended' },
          ]),
          { status: 200 }
        );
      }
      return new Response(
        ndjsonStream([
          {
            at: '2026-12-12T10:00:05Z',
            facts: [
              { type: 'content.completed', data: { partId: 'p-1', kind: 'text', value: 'Recovered after lease.' } },
              { type: 'turn.settled', data: { turnId: 't-1', outcome: 'handled', reply: ['p-1'] } },
              { type: 'delivery.settled', data: { deliveryId: 'del-lease', turnId: 't-1', outcome: 'handled' } },
            ],
          },
        ]),
        { status: 200 }
      );
    };

    const client = new HttpEveSessionClient({ fetchImpl: leaseFetch });
    const res = await client.sendMessageAndWait({ sessionId: 's-lease', message: 'Hello' });
    assert.equal(res.status, 'handled');
    assert.equal(res.replyText, 'Recovered after lease.');
    assert.equal(streamCalls, 2);
    assert.ok(seenUrls[1]!.endsWith('?startIndex=1'));

    // Exhausted lease reconnects without settling throws INCOMPLETE_STREAM
    const alwaysLeaseFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/eve/v1/session/s-lease2') && init?.method === 'POST') {
        return Response.json({ ok: true, sessionId: 's-lease2', deliveryId: 'del-2' }, { status: 202 });
      }
      return new Response(ndjsonStream([{ $eve: 'stream.lease-ended' }]), { status: 200 });
    };
    const client2 = new HttpEveSessionClient({ fetchImpl: alwaysLeaseFetch });
    await assert.rejects(
      () => client2.sendMessageAndWait({ sessionId: 's-lease2', message: 'Hello' }),
      (err: unknown) => err instanceof EveClientError && err.code === 'INCOMPLETE_STREAM'
    );
  });

  it('17. handles failed and refused Eve outcomes explicitly', async () => {
    const failedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (init?.method === 'POST') {
        return Response.json({ ok: true, sessionId: 's-fail', deliveryId: 'del-fail' }, { status: 202 });
      }
      return new Response(
        ndjsonStream([
          {
            at: '2026-12-12T10:00:00Z',
            facts: [
              {
                type: 'turn.settled',
                data: {
                  turnId: 't-fail',
                  outcome: 'failed',
                  error: { code: 'MODEL_ERROR', message: 'Upstream failed at https://openrouter.ai with sk-or-abc' },
                },
              },
              { type: 'delivery.settled', data: { deliveryId: 'del-fail', turnId: 't-fail', outcome: 'failed' } },
            ],
          },
        ]),
        { status: 200 }
      );
    };

    const clientFail = new HttpEveSessionClient({ fetchImpl: failedFetch });
    const failRes = await clientFail.sendMessageAndWait({ sessionId: 's-fail', message: 'Hi' });
    assert.equal(failRes.status, 'failed');
    assert.equal(failRes.errorCode, 'MODEL_ERROR');
    assert.ok(failRes.errorMessage && !failRes.errorMessage.includes('sk-or-abc'));

    const refusedFetch: typeof fetch = async (input, init) => {
      if (init?.method === 'POST') {
        return Response.json({ ok: true, sessionId: 's-ref', deliveryId: 'del-ref' }, { status: 202 });
      }
      return new Response(
        ndjsonStream([
          {
            at: '2026-12-12T10:00:00Z',
            facts: [
              { type: 'delivery.settled', data: { deliveryId: 'del-ref', outcome: 'refused', reason: 'Duplicate delivery' } },
            ],
          },
        ]),
        { status: 200 }
      );
    };

    const clientRef = new HttpEveSessionClient({ fetchImpl: refusedFetch });
    const refRes = await clientRef.sendMessageAndWait({ sessionId: 's-ref', message: 'Hi' });
    assert.equal(refRes.status, 'refused');
    assert.equal(refRes.errorCode, 'DELIVERY_REFUSED');
  });

  it('18. ignores malformed NDJSON lines and processes subsequent valid records', async () => {
    const encoder = new TextEncoder();
    const mixedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{broken-json\n'));
        controller.enqueue(
          encoder.encode(
            JSON.stringify({
              at: '2026-12-12T10:00:00Z',
              facts: [
                { type: 'content.completed', data: { partId: 'p1', kind: 'text', value: 'Valid reply.' } },
                { type: 'turn.settled', data: { turnId: 't1', outcome: 'handled', reply: ['p1'] } },
                { type: 'delivery.settled', data: { deliveryId: 'd1', turnId: 't1', outcome: 'handled' } },
              ],
            }) + '\n'
          )
        );
        controller.close();
      },
    });

    const mockFetch: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') {
        return Response.json({ ok: true, sessionId: 's-mix', deliveryId: 'd1' }, { status: 202 });
      }
      return new Response(mixedStream, { status: 200 });
    };

    const client = new HttpEveSessionClient({ fetchImpl: mockFetch });
    const res = await client.sendMessageAndWait({ sessionId: 's-mix', message: 'Hi' });
    assert.equal(res.status, 'handled');
    assert.equal(res.replyText, 'Valid reply.');
  });

  it('19. normalizes oversized idempotency keys deterministically within 256 chars', () => {
    const shortKey = 'wamid.short.123';
    assert.equal(normalizeIdempotencyKey(shortKey), shortKey);

    const longA = 'a'.repeat(300) + '-1';
    const longB = 'a'.repeat(300) + '-2';
    const normA1 = normalizeIdempotencyKey(longA);
    const normA2 = normalizeIdempotencyKey(longA);
    const normB = normalizeIdempotencyKey(longB);

    assert.ok(normA1 && normA1.length <= 256);
    assert.equal(normA1, normA2);
    assert.notEqual(normA1, normB);
    assert.ok(normA1!.startsWith('sha256:'));
  });

  it('20. hard-splits unbroken messages exceeding 4096 characters', () => {
    const unbroken = 'X'.repeat(9_000);
    const chunks = chunkWhatsAppMessage(unbroken, 4096);
    assert.equal(chunks.length, 3);
    assert.equal(chunks[0]!.length, 4096);
    assert.equal(chunks[1]!.length, 4096);
    assert.equal(chunks[2]!.length, 9000 - 8192);
    assert.equal(chunks.join(''), unbroken);
  });

  it('21. recovers per-sender sequential queue after a turn rejection', async () => {
    let callCount = 0;
    const mock = createMockEveClient({
      async onSend({ sessionId, message }) {
        callCount += 1;
        if (callCount === 1) {
          throw new EveClientError('TIMEOUT', 'Simulated timeout', undefined, true);
        }
        return { sessionId, replyText: `Recovered: ${message}`, status: 'handled' };
      },
    });
    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const [first, second] = await Promise.all([
      bridge.handleInboundMessage({
        messageId: 'q-1',
        senderId: '919876543210',
        kind: 'text',
        text: 'First',
      }),
      bridge.handleInboundMessage({
        messageId: 'q-2',
        senderId: '919876543210',
        kind: 'text',
        text: 'Second',
      }),
    ]);

    assert.equal(first.status, 'error');
    assert.equal(second.status, 'replied');
    assert.equal(second.outboundMessages[0], 'Recovered: Second');
  });

  it('22. suppresses concurrent duplicate deliveries of the same messageId', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const mock = createMockEveClient({
      async onSend({ sessionId, message }) {
        await gate;
        return { sessionId, replyText: `Processed: ${message}`, status: 'handled' };
      },
    });
    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const p1 = bridge.handleInboundMessage({
      messageId: 'dup-concurrent-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Hello',
    });
    const p2 = bridge.handleInboundMessage({
      messageId: 'dup-concurrent-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Hello',
    });

    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 'replied');
    assert.equal(r2.status, 'duplicate_ignored');
    assert.equal(mock.sentMessages.length, 1);
  });

  it('23. allows retry after transient Eve failure and blocks retry after terminal success', async () => {
    let attempt = 0;
    const mock = createMockEveClient({
      async onSend({ sessionId, message }) {
        attempt += 1;
        if (attempt === 1) {
          throw new EveClientError('NETWORK_ERROR', 'Temporary outage', undefined, true);
        }
        return { sessionId, replyText: `OK: ${message}`, status: 'handled' };
      },
    });
    const bridge = new WhatsAppBridge({ eveClient: mock.client });

    const first = await bridge.handleInboundMessage({
      messageId: 'retry-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Wheat price?',
    });
    assert.equal(first.status, 'error');

    const retried = await bridge.handleInboundMessage({
      messageId: 'retry-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Wheat price?',
    });
    assert.equal(retried.status, 'replied');
    assert.equal(retried.outboundMessages[0], 'OK: Wheat price?');

    const duplicateAfterSuccess = await bridge.handleInboundMessage({
      messageId: 'retry-1',
      senderId: '919876543210',
      kind: 'text',
      text: 'Wheat price?',
    });
    assert.equal(duplicateAfterSuccess.status, 'duplicate_ignored');
    assert.equal(mock.sentMessages.length, 2);
  });

  it('24. evicts expired and excess rate-limit sender buckets to keep memory bounded', async () => {
    let currentNow = 1_000;
    const mock = createMockEveClient();
    const bridge = new WhatsAppBridge({
      eveClient: mock.client,
      maxSessions: 2,
      rateLimitMaxMessages: 5,
      rateLimitWindowMs: 1_000,
      now: () => currentNow,
    });

    await bridge.handleInboundMessage({ messageId: 'rl-1', senderId: '919000000001', kind: 'text', text: 'Hi' });
    await bridge.handleInboundMessage({ messageId: 'rl-2', senderId: '919000000002', kind: 'text', text: 'Hi' });
    assert.equal(bridge.getRateLimitBucketCount(), 2);

    // Advance past rateLimitWindowMs so old buckets expire when a 3rd sender arrives
    currentNow += 2_000;
    await bridge.handleInboundMessage({ messageId: 'rl-3', senderId: '919000000003', kind: 'text', text: 'Hi' });
    assert.equal(bridge.getRateLimitBucketCount(), 1);
  });

  it('25. tracks incremental stream cursor across turns so turn 2 starts after turn 1', async () => {
    const streamUrls: string[] = [];
    let turn = 0;

    const cursorFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (init?.method === 'POST') {
        turn += 1;
        return Response.json(
          { ok: true, sessionId: 's-cur', deliveryId: `del-${turn}` },
          { status: 202 }
        );
      }
      streamUrls.push(url);
      if (turn === 1) {
        return new Response(
          ndjsonStream([
            { $eve: 'position', next: 2 },
            {
              at: '2026-12-12T10:00:00Z',
              facts: [{ type: 'content.completed', data: { partId: 'p1', kind: 'text', value: 'Turn 1' } }],
            },
            {
              at: '2026-12-12T10:00:01Z',
              facts: [
                { type: 'turn.settled', data: { turnId: 't1', outcome: 'handled', reply: ['p1'] } },
                { type: 'delivery.settled', data: { deliveryId: 'del-1', turnId: 't1', outcome: 'handled' } },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      return new Response(
        ndjsonStream([
          {
            at: '2026-12-12T10:01:00Z',
            facts: [
              { type: 'content.completed', data: { partId: 'p2', kind: 'text', value: 'Turn 2' } },
              { type: 'turn.settled', data: { turnId: 't2', outcome: 'handled', reply: ['p2'] } },
              { type: 'delivery.settled', data: { deliveryId: 'del-2', turnId: 't2', outcome: 'handled' } },
            ],
          },
        ]),
        { status: 200 }
      );
    };

    const client = new HttpEveSessionClient({ fetchImpl: cursorFetch });
    const r1 = await client.sendMessageAndWait({ sessionId: 's-cur', message: 'One' });
    const r2 = await client.sendMessageAndWait({ sessionId: 's-cur', message: 'Two' });

    assert.equal(r1.replyText, 'Turn 1');
    assert.equal(r2.replyText, 'Turn 2');
    assert.ok(!streamUrls[0]!.includes('startIndex='));
    assert.ok(streamUrls[1]!.endsWith('?startIndex=4'));
    assert.equal(client.getSessionCursor('s-cur'), 5);
  });
});
