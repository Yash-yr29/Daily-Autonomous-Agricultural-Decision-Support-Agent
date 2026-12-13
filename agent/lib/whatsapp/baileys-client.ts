import { downloadMediaMessage, type WAMessage } from '@whiskeysockets/baileys';
import { sanitizeErrorText } from './eve-client.ts';
import type {
  InboundAudioMetadata,
  InboundImageMetadata,
  InboundLocationMetadata,
  InboundWhatsAppMessage,
  WhatsAppMessageKind,
} from './types.ts';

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

function extractBaileysByteLength(rawLen: unknown): number | undefined {
  if (typeof rawLen === 'number') {
    return rawLen;
  }
  if (typeof rawLen === 'string') {
    const parsed = Number(rawLen);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (rawLen && typeof (rawLen as { toNumber?: unknown }).toNumber === 'function') {
    return (rawLen as { toNumber: () => number }).toNumber();
  }
  return undefined;
}

export function extractBaileysMessageContent(
  rawMessage: Record<string, unknown>
): {
  kind: WhatsAppMessageKind;
  text?: string;
  audio?: InboundAudioMetadata;
  image?: InboundImageMetadata;
  location?: InboundLocationMetadata;
} {
  const msg = unwrapMessageContainer(rawMessage);

  if (typeof msg.conversation === 'string') {
    return { kind: 'text', text: msg.conversation };
  }

  const extended = msg.extendedTextMessage as { text?: unknown } | undefined;
  if (extended && typeof extended.text === 'string') {
    return { kind: 'text', text: extended.text };
  }

  if (msg.imageMessage) {
    const imageMsg = msg.imageMessage as {
      mimetype?: unknown;
      fileLength?: unknown;
      caption?: unknown;
    };
    const mimeType = typeof imageMsg.mimetype === 'string' ? imageMsg.mimetype : undefined;
    const byteLength = extractBaileysByteLength(imageMsg.fileLength);
    const caption = typeof imageMsg.caption === 'string' ? imageMsg.caption : undefined;
    return {
      kind: 'image',
      ...(caption !== undefined ? { text: caption } : {}),
      image: {
        mimeType,
        byteLength,
      },
    };
  }
  if (msg.audioMessage) {
    const audioMsg = msg.audioMessage as {
      mimetype?: unknown;
      fileLength?: unknown;
      seconds?: unknown;
    };
    const mimeType = typeof audioMsg.mimetype === 'string' ? audioMsg.mimetype : undefined;
    const byteLength = extractBaileysByteLength(audioMsg.fileLength);
    const durationSeconds =
      typeof audioMsg.seconds === 'number' ? audioMsg.seconds : undefined;
    return {
      kind: 'audio',
      audio: {
        mimeType,
        byteLength,
        durationSeconds,
      },
    };
  }
  if (msg.videoMessage) return { kind: 'video' };
  if (msg.documentMessage || msg.documentWithCaptionMessage) return { kind: 'document' };
  if (msg.stickerMessage) return { kind: 'sticker' };
  if (msg.locationMessage || msg.liveLocationMessage) {
    const isLive = Boolean(msg.liveLocationMessage);
    const locMsg = (msg.locationMessage ?? msg.liveLocationMessage) as {
      degreesLatitude?: unknown;
      degreesLongitude?: unknown;
      name?: unknown;
      address?: unknown;
      caption?: unknown;
    };
    const latitude =
      typeof locMsg.degreesLatitude === 'number' && Number.isFinite(locMsg.degreesLatitude)
        ? locMsg.degreesLatitude
        : undefined;
    const longitude =
      typeof locMsg.degreesLongitude === 'number' && Number.isFinite(locMsg.degreesLongitude)
        ? locMsg.degreesLongitude
        : undefined;
    const name = typeof locMsg.name === 'string' && locMsg.name.trim() ? locMsg.name.trim() : undefined;
    const address =
      typeof locMsg.address === 'string' && locMsg.address.trim() ? locMsg.address.trim() : undefined;
    const caption =
      typeof locMsg.caption === 'string' && locMsg.caption.trim() ? locMsg.caption.trim() : undefined;

    return {
      kind: 'location',
      ...(caption !== undefined ? { text: caption } : {}),
      location: {
        latitude,
        longitude,
        ...(name !== undefined ? { name } : {}),
        ...(address !== undefined ? { address } : {}),
        isLive,
      },
    };
  }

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
async function defaultBaileysDownloadMedia(raw: BaileysRawMessageLike): Promise<Uint8Array> {
  const buf = await downloadMediaMessage(
    raw as unknown as WAMessage,
    'buffer',
    {}
  );
  return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
}

export function parseMessagesUpsert(
  event: BaileysUpsertEventLike,
  options?: {
    downloadAudio?: (raw: BaileysRawMessageLike) => Promise<Uint8Array>;
    downloadImage?: (raw: BaileysRawMessageLike) => Promise<Uint8Array>;
  }
): ParsedBaileysInbound[] {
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

    const { kind, text, audio, image, location } = extractBaileysMessageContent(raw.message);
    const receivedAtMs = parseTimestampMs(raw.messageTimestamp);
    const downloadAudioFn = options?.downloadAudio ?? defaultBaileysDownloadMedia;
    const downloadImageFn = options?.downloadImage ?? defaultBaileysDownloadMedia;

    parsed.push({
      remoteJid,
      inbound: {
        messageId,
        senderId: remoteJid,
        kind,
        text,
        ...(audio
          ? {
              audio: {
                ...audio,
                downloadAudio: () => downloadAudioFn(raw),
              },
            }
          : {}),
        ...(image
          ? {
              image: {
                ...image,
                downloadImage: () => downloadImageFn(raw),
              },
            }
          : {}),
        ...(location ? { location } : {}),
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
