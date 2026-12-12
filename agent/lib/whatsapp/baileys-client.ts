import { sanitizeErrorText } from './eve-client.ts';
import type { InboundWhatsAppMessage, WhatsAppMessageKind } from './types.ts';

export class BaileysClientError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(sanitizeBaileysErrorText(message));
    this.name = 'BaileysClientError';
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Strips credentials, URLs, WhatsApp JIDs, and phone numbers from error strings.
 */
export function sanitizeBaileysErrorText(input: string): string {
  return sanitizeErrorText(input)
    .replace(/\b[^\s@]+@(?:s\.whatsapp\.net|g\.us|lid|newsletter|broadcast)\b/gi, '[REDACTED_JID]')
    .replace(/\+?\b\d{7,15}\b/g, '[REDACTED_PHONE]')
    .slice(0, 300);
}

export interface BaileysMessageKeyLike {
  id?: string | null;
  remoteJid?: string | null;
  fromMe?: boolean | null;
}

export interface BaileysRawMessageLike {
  key?: BaileysMessageKeyLike | null;
  message?: Record<string, unknown> | null;
  messageTimestamp?: number | string | { toNumber?: () => number } | null;
}

export interface BaileysUpsertEventLike {
  type?: string;
  messages?: BaileysRawMessageLike[];
}

export interface ParsedBaileysInbound {
  remoteJid: string;
  inbound: InboundWhatsAppMessage;
}

export function isIgnoredRemoteJid(remoteJid: string): boolean {
  const normalized = remoteJid.trim().toLowerCase();
  if (!normalized) return true;
  if (normalized === 'status@broadcast') return true;
  if (normalized.endsWith('@g.us')) return true;
  if (normalized.endsWith('@newsletter')) return true;
  if (normalized.endsWith('@broadcast')) return true;
  return false;
}

function unwrapMessageContainer(rawMessage: Record<string, unknown>): Record<string, unknown> {
  let current: Record<string, unknown> = rawMessage;
  for (let depth = 0; depth < 3; depth += 1) {
    const ephemeral = current.ephemeralMessage as { message?: Record<string, unknown> } | undefined;
    if (ephemeral?.message && typeof ephemeral.message === 'object') {
      current = ephemeral.message;
      continue;
    }
    const viewOnce = current.viewOnceMessage as { message?: Record<string, unknown> } | undefined;
    if (viewOnce?.message && typeof viewOnce.message === 'object') {
      current = viewOnce.message;
      continue;
    }
    const viewOnceV2 = current.viewOnceMessageV2 as
      | { message?: Record<string, unknown> }
      | undefined;
    if (viewOnceV2?.message && typeof viewOnceV2.message === 'object') {
      current = viewOnceV2.message;
      continue;
    }
    break;
  }
  return current;
}

export function extractBaileysMessageContent(
  rawMessage: Record<string, unknown>
): { kind: WhatsAppMessageKind; text?: string } {
  const msg = unwrapMessageContainer(rawMessage);

  if (typeof msg.conversation === 'string') {
    return { kind: 'text', text: msg.conversation };
  }

  const extended = msg.extendedTextMessage as { text?: unknown } | undefined;
  if (extended && typeof extended.text === 'string') {
    return { kind: 'text', text: extended.text };
  }

  if (msg.imageMessage) return { kind: 'image' };
  if (msg.audioMessage) return { kind: 'audio' };
  if (msg.videoMessage) return { kind: 'video' };
  if (msg.documentMessage || msg.documentWithCaptionMessage) return { kind: 'document' };
  if (msg.stickerMessage) return { kind: 'sticker' };
  if (msg.locationMessage || msg.liveLocationMessage) return { kind: 'location' };

  return { kind: 'unknown' };
}

function parseTimestampMs(raw: BaileysRawMessageLike['messageTimestamp']): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  let seconds: number;
  if (typeof raw === 'number' || typeof raw === 'string') {
    seconds = Number(raw);
  } else if (typeof raw === 'object' && typeof raw.toNumber === 'function') {
    seconds = raw.toNumber();
  } else {
    return undefined;
  }
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }
  return Math.floor(seconds * 1000);
}

/**
 * Filters and normalizes Baileys `messages.upsert` events into M4.1 bridge inputs.
 * Ignores non-`notify` events (history sync), `fromMe`, groups, and broadcasts.
 */
export function parseMessagesUpsert(event: BaileysUpsertEventLike): ParsedBaileysInbound[] {
  if (event.type !== 'notify' || !Array.isArray(event.messages)) {
    return [];
  }

  const parsed: ParsedBaileysInbound[] = [];
  for (const raw of event.messages) {
    if (!raw || !raw.key || !raw.message || typeof raw.message !== 'object') {
      continue;
    }
    if (raw.key.fromMe === true) {
      continue;
    }

    const messageId = typeof raw.key.id === 'string' ? raw.key.id.trim() : '';
    const remoteJid = typeof raw.key.remoteJid === 'string' ? raw.key.remoteJid.trim() : '';
    if (!messageId || !remoteJid || isIgnoredRemoteJid(remoteJid)) {
      continue;
    }

    const { kind, text } = extractBaileysMessageContent(raw.message);
    const receivedAtMs = parseTimestampMs(raw.messageTimestamp);

    parsed.push({
      remoteJid,
      inbound: {
        messageId,
        senderId: remoteJid,
        kind,
        text,
        receivedAtMs,
      },
    });
  }

  return parsed;
}

export interface BaileysSendSocketLike {
  sendMessage(jid: string, content: { text: string }): Promise<unknown>;
}

export class BaileysMessageSender {
  private readonly getSocket: () => BaileysSendSocketLike | undefined;
  private readonly isOpen: () => boolean;

  constructor(options: {
    getSocket: () => BaileysSendSocketLike | undefined;
    isOpen: () => boolean;
  }) {
    this.getSocket = options.getSocket;
    this.isOpen = options.isOpen;
  }

  async sendTextChunks(options: { jid: string; chunks: string[] }): Promise<void> {
    const jid = options.jid.trim();
    if (!jid) {
      throw new BaileysClientError('INVALID_JID', 'Target JID is required.');
    }

    const socket = this.getSocket();
    if (!socket || !this.isOpen()) {
      throw new BaileysClientError(
        'SOCKET_NOT_CONNECTED',
        'WhatsApp socket is not connected.',
        true
      );
    }

    for (const chunk of options.chunks) {
      if (!chunk) continue;
      try {
        await socket.sendMessage(jid, { text: chunk });
      } catch (error) {
        const msg =
          error instanceof Error ? error.message : 'Failed to send WhatsApp message chunk.';
        throw new BaileysClientError('BAILEYS_SEND_FAILED', msg, true);
      }
    }
  }
}
