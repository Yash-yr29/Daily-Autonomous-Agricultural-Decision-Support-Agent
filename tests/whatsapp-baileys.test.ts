import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.WHATSAPP_IDENTITY_HMAC_SECRET ??= 'test-whatsapp-hmac-secret';
import { DisconnectReason } from '@whiskeysockets/baileys';

import {
  BaileysClientError,
  BaileysMessageSender,
  parseMessagesUpsert,
  sanitizeBaileysErrorText,
} from '../agent/lib/whatsapp/baileys-client.ts';
import {
  BaileysConnectionManager,
  type BaileysSocketLike,
  computeReconnectDelayMs,
} from '../agent/lib/whatsapp/baileys-connection.ts';
import { WhatsAppBridge } from '../agent/lib/whatsapp/bridge.ts';
import type { EveSessionClient } from '../agent/lib/whatsapp/types.ts';
import {
  WhatsAppConfigError,
  startWhatsAppServer,
  validateWhatsAppServerConfig,
} from '../agent/whatsapp-server.ts';

function createMockSocket() {
  const emitter = new EventEmitter();
  const sentMessages: Array<{ jid: string; text: string }> = [];
  let closed = false;

  const socket: BaileysSocketLike = {
    ev: {
      on(event, listener) {
        emitter.on(event, listener);
      },
    },
    async sendMessage(jid, content) {
      sentMessages.push({ jid, text: content.text });
      return { key: { id: `out-${sentMessages.length}` } };
    },
    end() {
      closed = true;
    },
  };

  return {
    socket,
    emitter,
    sentMessages,
    isClosed: () => closed,
  };
}

function createMockEveClient(): EveSessionClient {
  let seq = 0;
  return {
    async createSession() {
      seq += 1;
      return { sessionId: `eve-sess-${seq}` };
    },
    async sendMessageAndWait({ sessionId, message }) {
      return {
        sessionId,
        replyText: `Advice for "${message}"`,
        status: 'handled',
      };
    },
  };
}

describe('Baileys WhatsApp Integration (M4.2)', () => {
  it('1. extracts text from conversation, extendedTextMessage, and ephemeralMessage', () => {
    const parsed = parseMessagesUpsert({
      type: 'notify',
      messages: [
        {
          key: { id: 'm1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          messageTimestamp: 1760000000,
          message: { conversation: 'Hello tomato' },
        },
        {
          key: { id: 'm2', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          messageTimestamp: 1760000001,
          message: { extendedTextMessage: { text: 'Wheat weather?' } },
        },
        {
          key: { id: 'm3', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          messageTimestamp: 1760000002,
          message: {
            ephemeralMessage: {
              message: { extendedTextMessage: { text: 'Onion price?' } },
            },
          },
        },
      ],
    });

    assert.equal(parsed.length, 3);
    assert.deepEqual(
      parsed.map((p) => p.inbound.text),
      ['Hello tomato', 'Wheat weather?', 'Onion price?']
    );
    assert.equal(parsed[0]!.inbound.receivedAtMs, 1760000000 * 1000);
  });

  it('2. ignores append history syncs, fromMe messages, groups, status broadcasts, and channels', () => {
    const appendParsed = parseMessagesUpsert({
      type: 'append',
      messages: [
        {
          key: { id: 'old-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          message: { conversation: 'Old history' },
        },
      ],
    });
    assert.equal(appendParsed.length, 0);

    const notifyParsed = parseMessagesUpsert({
      type: 'notify',
      messages: [
        {
          key: { id: 'self-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: true },
          message: { conversation: 'From bot' },
        },
        {
          key: { id: 'grp-1', remoteJid: '120363000000@g.us', fromMe: false },
          message: { conversation: 'Group chat' },
        },
        {
          key: { id: 'st-1', remoteJid: 'status@broadcast', fromMe: false },
          message: { conversation: 'Status update' },
        },
        {
          key: { id: 'ch-1', remoteJid: '12345@newsletter', fromMe: false },
          message: { conversation: 'Newsletter' },
        },
        {
          key: { id: 'ok-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          message: { conversation: 'Direct farmer question' },
        },
      ],
    });

    assert.equal(notifyParsed.length, 1);
    assert.equal(notifyParsed[0]!.inbound.messageId, 'ok-1');
  });

  it('3. handles unsupported media messages with friendly guidance via WhatsAppBridge', async () => {
    const mockSock = createMockSocket();
    const bridge = new WhatsAppBridge({ eveClient: createMockEveClient() });

    const manager = new BaileysConnectionManager({
      bridge,
      useAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      fetchVersion: async () => ({ version: [2, 3000, 1] }),
      createSocket: () => mockSock.socket,
      onQr: () => {},
    });

    await manager.start();
    mockSock.emitter.emit('connection.update', { connection: 'open' });

    mockSock.emitter.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: 'vid-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          message: { videoMessage: { mimetype: 'video/mp4' } },
        },
        {
          key: { id: 'aud-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          message: { audioMessage: { mimetype: 'audio/ogg' } },
        },
      ],
    });

    await manager.waitForIdle();
    await manager.stop();

    assert.equal(mockSock.sentMessages.length, 2);
    assert.match(mockSock.sentMessages[0]!.text, /video messages/i);
    assert.match(mockSock.sentMessages[1]!.text, /voice or audio/i);
  });

  it('4. sends outbound chunks sequentially and rejects when socket is closed or send fails', async () => {
    const mockSock = createMockSocket();
    let open = true;
    const sender = new BaileysMessageSender({
      getSocket: () => mockSock.socket,
      isOpen: () => open,
    });

    await sender.sendTextChunks({
      jid: '919876543210@s.whatsapp.net',
      chunks: ['Part 1', 'Part 2'],
    });
    assert.deepEqual(
      mockSock.sentMessages.map((m) => m.text),
      ['Part 1', 'Part 2']
    );

    open = false;
    await assert.rejects(
      () => sender.sendTextChunks({ jid: '919876543210@s.whatsapp.net', chunks: ['Part 3'] }),
      (err: unknown) => err instanceof BaileysClientError && err.code === 'SOCKET_NOT_CONNECTED'
    );
  });

  it('5. reconnects with exponential backoff and jitter on transient disconnects', async () => {
    const d0 = computeReconnectDelayMs(0, 1000, 60000, () => 0.5);
    const d1 = computeReconnectDelayMs(1, 1000, 60000, () => 0.5);
    const d2 = computeReconnectDelayMs(2, 1000, 60000, () => 0.5);
    assert.equal(d0, 1000);
    assert.equal(d1, 2000);
    assert.equal(d2, 4000);

    const sockets: ReturnType<typeof createMockSocket>[] = [];
    const bridge = new WhatsAppBridge({ eveClient: createMockEveClient() });

    const manager = new BaileysConnectionManager({
      bridge,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 50,
      useAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      fetchVersion: async () => ({ version: [2, 3000, 1] }),
      createSocket: () => {
        const s = createMockSocket();
        sockets.push(s);
        return s.socket;
      },
      onQr: () => {},
    });

    await manager.start();
    assert.equal(sockets.length, 1);

    sockets[0]!.emitter.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 503 } } },
    });
    assert.equal(manager.getState(), 'closed');

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sockets.length, 2);

    sockets[1]!.emitter.emit('connection.update', { connection: 'open' });
    assert.equal(manager.getState(), 'open');

    await manager.stop();
  });

  it('6. stops reconnecting and deletes credentials on DisconnectReason.loggedOut', async () => {
    const sockets: ReturnType<typeof createMockSocket>[] = [];
    const removedDirs: string[] = [];
    let loggedOutNotified = false;
    const bridge = new WhatsAppBridge({ eveClient: createMockEveClient() });

    const manager = new BaileysConnectionManager({
      bridge,
      authDir: '.baileys_test_auth',
      reconnectBaseDelayMs: 10,
      useAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      fetchVersion: async () => ({ version: [2, 3000, 1] }),
      createSocket: () => {
        const s = createMockSocket();
        sockets.push(s);
        return s.socket;
      },
      removeAuthDir: async (dir) => {
        removedDirs.push(dir);
      },
      onLoggedOut: () => {
        loggedOutNotified = true;
      },
      onQr: () => {},
    });

    await manager.start();
    sockets[0]!.emitter.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(manager.getState(), 'logged_out');
    assert.equal(sockets.length, 1);
    assert.deepEqual(removedDirs, ['.baileys_test_auth']);
    assert.equal(loggedOutNotified, true);

    await manager.stop();
  });

  it('7. suppresses duplicate message IDs across simulated reconnects', async () => {
    const sockets: ReturnType<typeof createMockSocket>[] = [];
    const bridge = new WhatsAppBridge({ eveClient: createMockEveClient() });

    const manager = new BaileysConnectionManager({
      bridge,
      reconnectBaseDelayMs: 10,
      useAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      fetchVersion: async () => ({ version: [2, 3000, 1] }),
      createSocket: () => {
        const s = createMockSocket();
        sockets.push(s);
        return s.socket;
      },
      onQr: () => {},
    });

    await manager.start();
    sockets[0]!.emitter.emit('connection.update', { connection: 'open' });
    sockets[0]!.emitter.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: 'reconn-msg-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          message: { conversation: 'Tomato price' },
        },
      ],
    });
    await manager.waitForIdle();
    assert.equal(sockets[0]!.sentMessages.length, 1);

    // Simulate disconnect and reconnect
    sockets[0]!.emitter.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 500 } } },
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sockets.length, 2);
    sockets[1]!.emitter.emit('connection.update', { connection: 'open' });

    // Re-delivered message after reconnect must be ignored
    sockets[1]!.emitter.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: 'reconn-msg-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          message: { conversation: 'Tomato price' },
        },
      ],
    });
    await manager.waitForIdle();
    assert.equal(sockets[1]!.sentMessages.length, 0);

    await manager.stop();
  });

  it('8. sanitizes JIDs, phone numbers, URLs, and keys in Baileys error messages', () => {
    const sanitized = sanitizeBaileysErrorText(
      'Failed sending to 919876543210@s.whatsapp.net (+919876543210) via http://127.0.0.1:4000 with sk-or-v1-secret'
    );
    assert.ok(!sanitized.includes('919876543210'));
    assert.ok(!sanitized.includes('@s.whatsapp.net'));
    assert.ok(!sanitized.includes('127.0.0.1'));
    assert.ok(!sanitized.includes('sk-or-v1-secret'));
  });

  it('9. validates EVE_BASE_URL, reports /health connectionState, and shuts down gracefully', async () => {
    assert.throws(
      () => validateWhatsAppServerConfig({}),
      (err: unknown) => err instanceof WhatsAppConfigError && err.message.includes('EVE_BASE_URL')
    );

    const mockSock = createMockSocket();
    let qrSeen = '';

    const running = await startWhatsAppServer(
      {
        EVE_BASE_URL: 'http://127.0.0.1:4567',
        WHATSAPP_PORT: '0',
      },
      {
        baileys: {
          useAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
          fetchVersion: async () => ({ version: [2, 3000, 1] }),
          createSocket: () => mockSock.socket,
          onQr: (qr) => {
            qrSeen = qr;
          },
        },
      }
    );

    mockSock.emitter.emit('connection.update', { qr: 'mock-qr-payload' });
    assert.equal(qrSeen, 'mock-qr-payload');

    const degradedHealth = await fetch(`${running.url}/health`);
    assert.equal(degradedHealth.status, 200);
    assert.deepEqual(await degradedHealth.json(), {
      ok: false,
      status: 'degraded',
      service: 'whatsapp-baileys-bridge',
      connectionState: 'qr_pending',
    });

    mockSock.emitter.emit('connection.update', { connection: 'open' });
    const readyHealth = await fetch(`${running.url}/health`);
    assert.equal(readyHealth.status, 200);
    assert.deepEqual(await readyHealth.json(), {
      ok: true,
      status: 'ready',
      service: 'whatsapp-baileys-bridge',
      connectionState: 'open',
    });

    await running.close();
    assert.equal(mockSock.isClosed(), true);
    assert.equal(running.connection.getState(), 'stopped');
  });

  it('10. emits correlation-ID structured logs without leaking phone numbers and handles outbound failures', async () => {
    const logs: Array<{ stage: string; correlationId: string; redactedSender?: string; responseLength?: number }> = [];
    const bgErrors: Array<{ code: string; message: string }> = [];
    let shouldFailSend = true;

    const mockSock = createMockSocket();
    mockSock.socket.sendMessage = async (_jid, _content) => {
      if (shouldFailSend) {
        throw new Error('Socket write failed for 919876543210@s.whatsapp.net');
      }
      return { key: { id: 'ok-1' } };
    };

    const bridge = new WhatsAppBridge({
      eveClient: createMockEveClient(),
      logger: (ev) => logs.push(ev),
    });

    const manager = new BaileysConnectionManager({
      bridge,
      logger: (ev) => logs.push(ev),
      onBackgroundError: (err) => bgErrors.push(err),
      useAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      fetchVersion: async () => ({ version: [2, 3000, 1] }),
      createSocket: () => mockSock.socket,
      onQr: () => {},
    });

    await manager.start();
    mockSock.emitter.emit('connection.update', { connection: 'open' });
    mockSock.emitter.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: 'obs-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
          message: { conversation: 'Tomato weather?' },
        },
      ],
    });
    await manager.waitForIdle();

    assert.ok(logs.some((l) => l.stage === 'inbound_accepted' && l.redactedSender === '***3210'));
    assert.ok(logs.some((l) => l.stage === 'eve_session_created' && l.correlationId === 'msg-obs-1'));
    assert.ok(logs.some((l) => l.stage === 'response_extracted' && (l.responseLength ?? 0) > 0));
    assert.ok(logs.some((l) => l.stage === 'outbound_failed'));
    assert.equal(bgErrors.length, 1);
    assert.ok(!bgErrors[0]!.message.includes('919876543210'));
    assert.ok(logs.every((l) => !JSON.stringify(l).includes('919876543210')));

    await manager.stop();
  });

  it('11. M7.9.2.2: extracts audioMessage metadata, invokes injected downloadAudio, and routes through WhatsAppBridge + STT', async () => {
    const parsed = parseMessagesUpsert(
      {
        type: 'notify',
        messages: [
          {
            key: { id: 'aud-1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
            message: {
              audioMessage: {
                mimetype: 'audio/ogg; codecs=opus',
                fileLength: 1024,
                seconds: 12,
                ptt: true,
              },
            },
          },
        ],
      },
      { downloadAudio: async () => new Uint8Array([1, 2, 3, 4]) }
    );

    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.inbound.kind, 'audio');
    assert.equal(parsed[0]!.inbound.audio?.mimeType, 'audio/ogg; codecs=opus');
    assert.equal(parsed[0]!.inbound.audio?.byteLength, 1024);
    assert.equal(parsed[0]!.inbound.audio?.durationSeconds, 12);

    const bridge = new WhatsAppBridge({
      identityHmacSecret: 'm7922-secret',
      sttProvider: {
        async transcribe() {
          return { ok: true, language: 'mr', transcript: 'कांदा पिकावर फवारणी कधी करावी?' };
        },
      },
      eveClient: {
        async createSession() {
          return { sessionId: 's-baileys-aud' };
        },
        async sendMessageAndWait({ sessionId, message }) {
          return { sessionId, status: 'handled', replyText: `Echo: ${message}` };
        },
      },
    });

    const res = await bridge.handleInboundMessage(parsed[0]!.inbound);
    assert.equal(res.status, 'replied');
    assert.ok(res.outboundMessages[0]?.includes('[Voice note language: mr]'));
  });

  it('12. extracts imageMessage metadata + caption, downloads bytes via downloadImage, and forwards file part to Eve', async () => {
    const validJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const parsed = parseMessagesUpsert(
      {
        type: 'notify',
        messages: [
          {
            key: { id: 'img-12', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
            message: {
              imageMessage: {
                mimetype: 'image/jpeg',
                fileLength: { toNumber: () => validJpeg.byteLength },
                caption: 'Tomato leaf spots observed today',
              },
            },
          },
        ],
      },
      { downloadImage: async () => validJpeg }
    );

    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.inbound.kind, 'image');
    assert.equal(parsed[0]!.inbound.text, 'Tomato leaf spots observed today');
    assert.equal(parsed[0]!.inbound.image?.mimeType, 'image/jpeg');
    assert.equal(parsed[0]!.inbound.image?.byteLength, validJpeg.byteLength);

    let capturedAttachmentCount = 0;
    let capturedMediaType = '';
    let capturedMessage = '';
    const bridge = new WhatsAppBridge({
      identityHmacSecret: 'img-test-secret',
      eveClient: {
        async createSession() {
          return { sessionId: 's-baileys-img' };
        },
        async sendMessageAndWait({ sessionId, message, attachments }) {
          capturedMessage = message;
          capturedAttachmentCount = attachments?.length ?? 0;
          capturedMediaType = attachments?.[0]?.mediaType ?? '';
          return { sessionId, status: 'handled', replyText: 'Observed yellow-brown spots carefully.' };
        },
      },
    });

    const res = await bridge.handleInboundMessage(parsed[0]!.inbound);
    assert.equal(res.status, 'replied');
    assert.equal(capturedAttachmentCount, 1);
    assert.equal(capturedMediaType, 'image/jpeg');
    assert.match(capturedMessage, /Tomato leaf spots observed today/i);
  });
});
