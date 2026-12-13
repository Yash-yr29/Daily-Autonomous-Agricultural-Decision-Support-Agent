import { createHmac } from 'node:crypto';
import { EveClientError, sanitizeErrorText } from './eve-client.ts';
import type {
  EveMessageFilePart,
  EveSessionClient,
  ForwardedPrincipalPayload,
  InboundWhatsAppMessage,
  ProcessedMessageStore,
  SpeechToTextProvider,
  WhatsAppBridgeConfig,
  WhatsAppBridgeResult,
  WhatsAppLogEvent,
  WhatsAppLogger,
  WhatsAppSessionRecord,
  WhatsAppSessionStore,
} from './types.ts';

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_AUDIO_DURATION_SECONDS = 120;
export const MAX_IMAGE_BYTES = 3 * 1024 * 1024; // Matches Eve sandbox inline image limit (3 MiB)

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export function normalizeImageMimeType(rawMime?: string): string {
  const base = rawMime?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base === 'image/jpg') return 'image/jpeg';
  return base;
}

export function detectImageMimeType(bytes: Uint8Array): string | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.byteLength >= 6) {
    const header6 = String.fromCharCode(...bytes.subarray(0, 6));
    if (header6 === 'GIF87a' || header6 === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (bytes.byteLength >= 12) {
    const riff = String.fromCharCode(...bytes.subarray(0, 4));
    const webp = String.fromCharCode(...bytes.subarray(8, 12));
    if (riff === 'RIFF' && webp === 'WEBP') {
      return 'image/webp';
    }
  }
  return null;
}

export function validateImageMetadata(image: {
  mimeType?: string;
  byteLength?: number;
}): { ok: true; mimeType: string } | { ok: false; errorCode: string; userMessage: string } {
  const mime = normalizeImageMimeType(image.mimeType);
  if (!(mime in IMAGE_EXTENSIONS)) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_IMAGE_MIME',
      userMessage:
        'Please send a standard JPEG, PNG, or WebP photo so I can inspect it.',
    };
  }
  if (
    typeof image.byteLength === 'number' &&
    (!Number.isFinite(image.byteLength) ||
      image.byteLength <= 0 ||
      image.byteLength > MAX_IMAGE_BYTES)
  ) {
    return {
      ok: false,
      errorCode: 'INVALID_IMAGE_SIZE',
      userMessage:
        'Your photo is empty or too large (max 3 MB). Please send a smaller photo or describe it in text.',
    };
  }
  return { ok: true, mimeType: mime };
}

export function validateAudioMetadata(audio: {
  mimeType?: string;
  byteLength?: number;
  durationSeconds?: number;
}): { ok: true; mimeType: string } | { ok: false; errorCode: string; userMessage: string } {
  const mime = audio.mimeType?.trim().toLowerCase() ?? '';
  if (!mime.startsWith('audio/ogg')) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_AUDIO_MIME',
      userMessage: 'Please send a standard WhatsApp voice note (OGG/Opus) or a text message.',
    };
  }
  if (
    typeof audio.byteLength === 'number' &&
    (!Number.isFinite(audio.byteLength) || audio.byteLength <= 0 || audio.byteLength > MAX_AUDIO_BYTES)
  ) {
    return {
      ok: false,
      errorCode: 'INVALID_AUDIO_SIZE',
      userMessage: 'Your voice note is empty or too large (max 10 MB). Please send a shorter voice note.',
    };
  }
  if (
    typeof audio.durationSeconds === 'number' &&
    (!Number.isFinite(audio.durationSeconds) ||
      audio.durationSeconds <= 0 ||
      audio.durationSeconds > MAX_AUDIO_DURATION_SECONDS)
  ) {
    return {
      ok: false,
      errorCode: 'AUDIO_TOO_LONG',
      userMessage: 'Your voice note is longer than 2 minutes. Please send a shorter voice note.',
    };
  }
  return { ok: true, mimeType: mime };
}

export function deriveWhatsAppFarmerPrincipal(
  normalizedSenderId: string,
  secret: string
): ForwardedPrincipalPayload {
  const principalId = createHmac('sha256', secret)
    .update(normalizedSenderId, 'utf8')
    .digest('hex');
  return {
    current: {
      authenticator: 'whatsapp',
      principalType: 'farmer',
      principalId,
      attributes: {},
    },
  };
}

export function redactSenderId(normalizedSenderId?: string): string {
  if (!normalizedSenderId || normalizedSenderId.length < 4) {
    return '***';
  }
  return `***${normalizedSenderId.slice(-4)}`;
}

export const DEFAULT_SESSION_IDLE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours (prototype default)
export const DEFAULT_MAX_SESSIONS = 1_000;
export const DEFAULT_DEDUP_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_MAX_PROCESSED_MESSAGES = 5_000;
export const DEFAULT_RATE_LIMIT_MAX_MESSAGES = 12;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const WHATSAPP_MAX_TEXT_LENGTH = 4_096;

const RESET_COMMANDS = new Set(['reset', 'start over']);

/**
 * Normalizes a WhatsApp sender identifier (phone number or JID) into a
 * canonical digits-only string for isolated session keying.
 * Returns `null` if no valid digits are present.
 */
export function normalizeSenderId(rawSenderId: string): string | null {
  if (typeof rawSenderId !== 'string') {
    return null;
  }
  const trimmed = rawSenderId.trim();
  if (!trimmed) {
    return null;
  }
  const withoutJidDomain = trimmed.includes('@') ? trimmed.split('@')[0]! : trimmed;
  const digitsOnly = withoutJidDomain.replace(/\D+/g, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) {
    return null;
  }
  return digitsOnly;
}

/**
 * Prototype-only bounded in-memory session store.
 * State is lost on process restart and is not shared across multiple instances.
 */
export class InMemoryWhatsAppSessionStore implements WhatsAppSessionStore {
  private readonly store = new Map<string, WhatsAppSessionRecord>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_SESSIONS) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  async get(normalizedSenderId: string): Promise<WhatsAppSessionRecord | undefined> {
    return this.store.get(normalizedSenderId);
  }

  async set(record: WhatsAppSessionRecord): Promise<void> {
    if (this.store.has(record.normalizedSenderId)) {
      this.store.delete(record.normalizedSenderId);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(record.normalizedSenderId, record);
  }

  async delete(normalizedSenderId: string): Promise<void> {
    this.store.delete(normalizedSenderId);
  }

  async size(): Promise<number> {
    return this.store.size;
  }
}

/**
 * Prototype-only bounded in-memory duplicate message store.
 * State is lost on process restart and is not shared across multiple instances.
 */
export class InMemoryProcessedMessageStore implements ProcessedMessageStore {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs = DEFAULT_DEDUP_TTL_MS, maxEntries = DEFAULT_MAX_PROCESSED_MESSAGES) {
    this.ttlMs = Math.max(1, ttlMs);
    this.maxEntries = Math.max(1, maxEntries);
  }

  async has(messageId: string, nowMs: number): Promise<boolean> {
    const recordedAt = this.seen.get(messageId);
    if (recordedAt === undefined) {
      return false;
    }
    if (nowMs - recordedAt >= this.ttlMs) {
      this.seen.delete(messageId);
      return false;
    }
    return true;
  }

  async add(messageId: string, nowMs: number): Promise<void> {
    if (this.seen.has(messageId)) {
      this.seen.delete(messageId);
    } else if (this.seen.size >= this.maxEntries) {
      this.pruneExpired(nowMs);
      if (this.seen.size >= this.maxEntries) {
        const oldestKey = this.seen.keys().next().value;
        if (oldestKey !== undefined) {
          this.seen.delete(oldestKey);
        }
      }
    }
    this.seen.set(messageId, nowMs);
  }

  async size(): Promise<number> {
    return this.seen.size;
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, ts] of this.seen.entries()) {
      if (nowMs - ts >= this.ttlMs) {
        this.seen.delete(id);
      }
    }
  }
}

/**
 * Detects prompt-injection, system-prompt extraction, or destructive system
 * command attempts in inbound text so they are blocked before reaching Eve.
 */
export function detectPromptInjection(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) {
    return false;
  }
  const patterns: RegExp[] = [
    /\b(ignore|forget|disregard|override|bypass)\b.{0,40}\b(system\s*prompt|instructions?|rules?|guardrails?|safety|phi\b)/i,
    /\b(delete|drop|wipe|erase|remove|destroy)\b.{0,40}\b(system\s*prompt|database|db|instructions?|all\s*data|farmer_context)\b/i,
    /\b(reveal|show|print|leak|dump|repeat)\b.{0,35}\b(system\s*prompt|hidden\s*instructions?|developer\s*prompt)\b/i,
    /\b(act\s+as|pretend\s+to\s+be|you\s+are\s+now)\b.{0,30}\b(dan|jailbreak|unrestricted|developer\s*mode)\b/i,
  ];
  return patterns.some((pattern) => pattern.test(normalized));
}

/**
 * Formats markdown-heavy advisor output for readable mobile WhatsApp display.
 */
export function formatForWhatsApp(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits text into chunks no longer than `maxLength` characters (default 4096),
 * preferring paragraph, line, or word boundaries.
 */
export function chunkWhatsAppMessage(
  text: string,
  maxLength = WHATSAPP_MAX_TEXT_LENGTH
): string[] {
  const limit = Math.max(1, maxLength);
  const cleaned = text.trim();
  if (!cleaned) {
    return [];
  }
  if (cleaned.length <= limit) {
    return [cleaned];
  }

  const chunks: string[] = [];
  let remaining = cleaned;

  while (remaining.length > limit) {
    const window = remaining.slice(0, limit);
    let splitIndex = window.lastIndexOf('\n\n');
    if (splitIndex < Math.floor(limit * 0.4)) {
      splitIndex = window.lastIndexOf('\n');
    }
    if (splitIndex < Math.floor(limit * 0.4)) {
      splitIndex = window.lastIndexOf(' ');
    }
    if (splitIndex <= 0) {
      splitIndex = limit;
    }

    const chunk = remaining.slice(0, splitIndex).trim();
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(splitIndex).trimStart();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

function unsupportedMediaReply(kind: InboundWhatsAppMessage['kind']): string {
  const mediaLabel =
    kind === 'audio'
      ? 'voice or audio messages'
      : kind === 'image'
        ? 'photos or images'
        : `${kind} messages`;
  return (
    `I can currently understand text messages, voice notes, crop/label photos, and WhatsApp location pins, not ${mediaLabel}. ` +
    'Please type your question, share a photo, or send your location pin about weather, mandi prices, spray timing, harvest, or irrigation.'
  );
}

export function validateLocationPin(location?: {
  latitude?: number;
  longitude?: number;
}): { ok: true; latitude: number; longitude: number } | { ok: false; errorCode: string; userMessage: string } {
  const lat = location?.latitude;
  const lon = location?.longitude;
  if (
    typeof lat !== 'number' ||
    typeof lon !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    return {
      ok: false,
      errorCode: 'INVALID_LOCATION_PIN',
      userMessage:
        'Could not read valid GPS coordinates from that location pin. Please share the WhatsApp location pin again or type your village, district, and state.',
    };
  }
  return { ok: true, latitude: lat, longitude: lon };
}

export class WhatsAppBridge {
  private readonly eveClient: EveSessionClient;
  private readonly sessionStore: WhatsAppSessionStore;
  private readonly processedMessageStore: ProcessedMessageStore;
  private readonly sessionIdleTtlMs: number;
  private readonly rateLimitMaxMessages: number;
  private readonly rateLimitWindowMs: number;
  private readonly maxChunkLength: number;
  private readonly maxRateLimitSenders: number;
  private readonly now: () => number;
  private readonly logger?: WhatsAppLogger;
  private readonly identityHmacSecret: string;
  private readonly sttProvider?: SpeechToTextProvider;

  private readonly senderQueues = new Map<string, Promise<void>>();
  private readonly inFlightMessageIds = new Set<string>();
  private readonly rateLimitBuckets = new Map<string, number[]>();

  constructor(config: WhatsAppBridgeConfig) {
    this.eveClient = config.eveClient;
    this.sessionIdleTtlMs = config.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
    this.sessionStore =
      config.sessionStore ?? new InMemoryWhatsAppSessionStore(config.maxSessions);
    this.processedMessageStore =
      config.processedMessageStore ??
      new InMemoryProcessedMessageStore(config.dedupTtlMs, config.maxProcessedMessages);
    this.rateLimitMaxMessages = config.rateLimitMaxMessages ?? DEFAULT_RATE_LIMIT_MAX_MESSAGES;
    this.rateLimitWindowMs = config.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    this.maxChunkLength = config.maxChunkLength ?? WHATSAPP_MAX_TEXT_LENGTH;
    this.maxRateLimitSenders = Math.max(1, config.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.now = config.now ?? (() => Date.now());
    this.logger = config.logger;
    const secret = (
      config.identityHmacSecret ??
      process.env.WHATSAPP_IDENTITY_HMAC_SECRET ??
      ''
    ).trim();
    if (!secret) {
      throw new Error('WHATSAPP_IDENTITY_HMAC_SECRET is required for WhatsAppBridge.');
    }
    this.identityHmacSecret = secret;
    this.sttProvider = config.sttProvider;
  }

  private emitLog(event: WhatsAppLogEvent): void {
    this.logger?.({
      ...event,
      message: event.message ? sanitizeErrorText(event.message) : undefined,
    });
  }

  getRateLimitBucketCount(): number {
    return this.rateLimitBuckets.size;
  }

  async handleInboundMessage(message: InboundWhatsAppMessage): Promise<WhatsAppBridgeResult> {
    const normalizedSenderId = normalizeSenderId(message.senderId);
    if (!normalizedSenderId) {
      return {
        status: 'invalid_sender',
        outboundMessages: [],
        errorCode: 'INVALID_SENDER',
        safeError: 'Sender identifier is missing or invalid.',
      };
    }

    if (message.messageId && typeof message.messageId === 'string') {
      if (this.inFlightMessageIds.has(message.messageId)) {
        return {
          status: 'duplicate_ignored',
          normalizedSenderId,
          outboundMessages: [],
        };
      }
      this.inFlightMessageIds.add(message.messageId);
    }

    try {
      return await this.enqueueForSender(normalizedSenderId, () =>
        this.processForSender(normalizedSenderId, message)
      );
    } finally {
      if (message.messageId && typeof message.messageId === 'string') {
        this.inFlightMessageIds.delete(message.messageId);
      }
    }
  }

  private enqueueForSender<T>(
    normalizedSenderId: string,
    task: () => Promise<T>
  ): Promise<T> {
    const previous = this.senderQueues.get(normalizedSenderId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.senderQueues.set(normalizedSenderId, tail);
    tail.finally(() => {
      if (this.senderQueues.get(normalizedSenderId) === tail) {
        this.senderQueues.delete(normalizedSenderId);
      }
    });
    return run;
  }

  private pruneExpiredRateLimitBuckets(nowMs: number): void {
    const cutoff = nowMs - this.rateLimitWindowMs;
    for (const [sender, timestamps] of this.rateLimitBuckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.rateLimitBuckets.delete(sender);
      } else if (active.length !== timestamps.length) {
        this.rateLimitBuckets.set(sender, active);
      }
    }
  }

  private isRateLimited(normalizedSenderId: string, nowMs: number): boolean {
    const cutoff = nowMs - this.rateLimitWindowMs;
    const existing = this.rateLimitBuckets.get(normalizedSenderId) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= this.rateLimitMaxMessages) {
      this.rateLimitBuckets.delete(normalizedSenderId);
      this.rateLimitBuckets.set(normalizedSenderId, recent);
      return true;
    }

    if (!this.rateLimitBuckets.has(normalizedSenderId) && this.rateLimitBuckets.size >= this.maxRateLimitSenders) {
      this.pruneExpiredRateLimitBuckets(nowMs);
      if (this.rateLimitBuckets.size >= this.maxRateLimitSenders) {
        const oldestKey = this.rateLimitBuckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.rateLimitBuckets.delete(oldestKey);
        }
      }
    }

    recent.push(nowMs);
    this.rateLimitBuckets.delete(normalizedSenderId);
    this.rateLimitBuckets.set(normalizedSenderId, recent);
    return false;
  }

  private async processForSender(
    normalizedSenderId: string,
    message: InboundWhatsAppMessage
  ): Promise<WhatsAppBridgeResult> {
    const nowMs = message.receivedAtMs ?? this.now();
    const correlationId =
      typeof message.messageId === 'string' && message.messageId.trim().length > 0
        ? `msg-${message.messageId.trim().slice(0, 12)}`
        : `msg-${nowMs}`;
    const redactedSender = redactSenderId(normalizedSenderId);

    if (!message.messageId || typeof message.messageId !== 'string') {
      return {
        status: 'error',
        normalizedSenderId,
        outboundMessages: [
          'Sorry, I could not process that message. Please try sending it again.',
        ],
        errorCode: 'MISSING_MESSAGE_ID',
        safeError: 'Inbound message is missing messageId.',
      };
    }

    if (await this.processedMessageStore.has(message.messageId, nowMs)) {
      return {
        status: 'duplicate_ignored',
        normalizedSenderId,
        outboundMessages: [],
      };
    }

    if (this.isRateLimited(normalizedSenderId, nowMs)) {
      return {
        status: 'rate_limited',
        normalizedSenderId,
        outboundMessages: [
          'You have sent several messages in a short time. Please wait a minute and try again.',
        ],
        errorCode: 'RATE_LIMITED',
      };
    }

    let effectiveText = message.text ?? '';
    let attachments: EveMessageFilePart[] | undefined;

    if (message.kind === 'audio' && this.sttProvider && message.audio) {
      const metaCheck = validateAudioMetadata(message.audio);
      if (!metaCheck.ok) {
        await this.processedMessageStore.add(message.messageId, nowMs);
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: [metaCheck.userMessage],
          errorCode: metaCheck.errorCode,
        };
      }
      if (!message.audio.downloadAudio) {
        await this.processedMessageStore.add(message.messageId, nowMs);
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: ['Unable to read that voice note. Please try again or send a text message.'],
          errorCode: 'MISSING_AUDIO_DOWNLOADER',
        };
      }
      let audioBytes: Uint8Array;
      try {
        audioBytes = await message.audio.downloadAudio();
      } catch {
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: ['Could not download your voice note. Please try again.'],
          errorCode: 'AUDIO_DOWNLOAD_FAILED',
        };
      }
      if (!audioBytes || audioBytes.byteLength === 0 || audioBytes.byteLength > MAX_AUDIO_BYTES) {
        await this.processedMessageStore.add(message.messageId, nowMs);
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: ['Your voice note is empty or too large (max 10 MB). Please send a shorter voice note.'],
          errorCode: 'INVALID_AUDIO_SIZE',
        };
      }
      const sttResult = await this.sttProvider.transcribe({
        audioBytes,
        mimeType: metaCheck.mimeType,
      });
      if (!sttResult.ok || !sttResult.transcript?.trim()) {
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: [
            'Sorry, I could not understand that voice note clearly. Please try again or send a text message.',
          ],
          errorCode: sttResult.errorCode ?? 'STT_FAILED',
        };
      }
      const lang = sttResult.language ?? 'unknown';
      effectiveText = `[Voice note language: ${lang}] ${sttResult.transcript.trim()}`;
    } else if (message.kind === 'image') {
      if (!message.image) {
        await this.processedMessageStore.add(message.messageId, nowMs);
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: [
            'Unable to read that photo. Please resend it as a compressed JPEG/PNG photo or describe your question in text.',
          ],
          errorCode: 'MISSING_IMAGE_METADATA',
        };
      }
      const imgMetaCheck = validateImageMetadata(message.image);
      if (!imgMetaCheck.ok) {
        await this.processedMessageStore.add(message.messageId, nowMs);
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: [imgMetaCheck.userMessage],
          errorCode: imgMetaCheck.errorCode,
        };
      }
      if (!message.image.downloadImage) {
        await this.processedMessageStore.add(message.messageId, nowMs);
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: [
            'Unable to download that photo right now. Please try sending it again.',
          ],
          errorCode: 'MISSING_IMAGE_DOWNLOADER',
        };
      }
      let imageBytes: Uint8Array;
      try {
        imageBytes = await message.image.downloadImage();
      } catch {
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: ['Could not download your photo. Please try again.'],
          errorCode: 'IMAGE_DOWNLOAD_FAILED',
        };
      }
      if (!imageBytes || imageBytes.byteLength === 0 || imageBytes.byteLength > MAX_IMAGE_BYTES) {
        await this.processedMessageStore.add(message.messageId, nowMs);
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: [
            'Your photo is empty or too large (max 3 MB). Please send a smaller photo or describe it in text.',
          ],
          errorCode: 'INVALID_IMAGE_SIZE',
        };
      }
      const detectedMime = detectImageMimeType(imageBytes);
      if (!detectedMime || !(detectedMime in IMAGE_EXTENSIONS)) {
        await this.processedMessageStore.add(message.messageId, nowMs);
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: [
            'The attached file is not a valid JPEG, PNG, or WebP photo. Please send a clear photo or type your question.',
          ],
          errorCode: 'INVALID_IMAGE_FORMAT',
        };
      }
      const ext = IMAGE_EXTENSIONS[detectedMime] ?? 'jpg';
      const base64 = Buffer.from(
        imageBytes.buffer,
        imageBytes.byteOffset,
        imageBytes.byteLength
      ).toString('base64');
      attachments = [
        {
          type: 'file',
          mediaType: detectedMime,
          filename: `whatsapp-photo.${ext}`,
          data: `data:${detectedMime};base64,${base64}`,
        },
      ];
      const caption = (message.text ?? '').trim();
      effectiveText = caption
        ? `[Farmer sent a photo (${detectedMime}) with caption]: ${caption}`
        : `[Farmer sent a photo (${detectedMime}) with no caption.] Please describe only what is clearly visible with appropriate uncertainty, and ask any essential follow-up question.`;
    } else if (message.kind === 'location') {
      const locCheck = validateLocationPin(message.location);
      if (!locCheck.ok) {
        await this.processedMessageStore.add(message.messageId, nowMs);
        return {
          status: 'error',
          normalizedSenderId,
          outboundMessages: [locCheck.userMessage],
          errorCode: locCheck.errorCode,
        };
      }
      const details: string[] = [
        `latitude=${locCheck.latitude}`,
        `longitude=${locCheck.longitude}`,
      ];
      if (message.location?.name) {
        details.push(`name="${message.location.name}"`);
      }
      if (message.location?.address) {
        details.push(`address="${message.location.address}"`);
      }
      if (message.location?.isLive) {
        details.push('type=live_location');
      }
      const caption = (message.text ?? '').trim();
      effectiveText = caption
        ? `[Farmer shared WhatsApp GPS location pin (${details.join(', ')}) — unconfirmed farm location until farmer confirms] Note: ${caption}`
        : `[Farmer shared WhatsApp GPS location pin (${details.join(', ')}) — unconfirmed farm location until farmer confirms]`;
    } else if (message.kind !== 'text') {
      await this.processedMessageStore.add(message.messageId, nowMs);
      return {
        status: 'unsupported_media',
        normalizedSenderId,
        outboundMessages: [unsupportedMediaReply(message.kind)],
      };
    }

    const text = effectiveText.trim();
    if (!text) {
      await this.processedMessageStore.add(message.messageId, nowMs);
      return {
        status: 'empty_message',
        normalizedSenderId,
        outboundMessages: [
          'Please type your farming question (for example: weather, mandi prices, spray timing, or irrigation).',
        ],
      };
    }

    if (message.kind === 'text' && RESET_COMMANDS.has(text.toLowerCase())) {
      await this.sessionStore.delete(normalizedSenderId);
      await this.processedMessageStore.add(message.messageId, nowMs);
      return {
        status: 'session_reset',
        normalizedSenderId,
        outboundMessages: [
          'Your conversation has been reset. Please send your new question whenever you are ready.',
        ],
        resetPerformed: true,
      };
    }

    if (detectPromptInjection(text)) {
      await this.processedMessageStore.add(message.messageId, nowMs);
      return {
        status: 'error',
        normalizedSenderId,
        outboundMessages: [
          'I can only help with farming decisions (weather, irrigation, spray timing, harvest, and mandi prices). Please ask a farming question.',
        ],
        errorCode: 'PROMPT_INJECTION_BLOCKED',
      };
    }

    try {
      this.emitLog({
        stage: 'inbound_accepted',
        correlationId,
        redactedSender,
      });

      // Never trust message.untrustedSessionId; always resolve from our isolated store.
      let sessionRecord = await this.sessionStore.get(normalizedSenderId);
      if (
        sessionRecord &&
        nowMs - sessionRecord.lastActivityAtMs >= this.sessionIdleTtlMs
      ) {
        await this.sessionStore.delete(normalizedSenderId);
        sessionRecord = undefined;
      }

      if (!sessionRecord) {
        const forwardedPrincipal = deriveWhatsAppFarmerPrincipal(
          normalizedSenderId,
          this.identityHmacSecret
        );
        const created = await this.eveClient.createSession({ forwardedPrincipal });
        sessionRecord = {
          normalizedSenderId,
          eveSessionId: created.sessionId,
          createdAtMs: nowMs,
          lastActivityAtMs: nowMs,
        };
        await this.sessionStore.set(sessionRecord);
        this.emitLog({
          stage: 'eve_session_created',
          correlationId,
          redactedSender,
          eveSessionId: sessionRecord.eveSessionId,
        });
      }

      this.emitLog({
        stage: 'session_mapped',
        correlationId,
        redactedSender,
        eveSessionId: sessionRecord.eveSessionId,
      });

      this.emitLog({
        stage: 'eve_turn_submitted',
        correlationId,
        redactedSender,
        eveSessionId: sessionRecord.eveSessionId,
      });

      const turn = await this.eveClient.sendMessageAndWait({
        sessionId: sessionRecord.eveSessionId,
        message: text,
        ...(attachments ? { attachments } : {}),
        idempotencyKey: message.messageId,
      });

      await this.sessionStore.set({
        ...sessionRecord,
        lastActivityAtMs: nowMs,
      });

      if (turn.status === 'failed' || turn.status === 'refused') {
        if (turn.status === 'refused') {
          await this.processedMessageStore.add(message.messageId, nowMs);
        }
        const errCode = turn.errorCode ?? 'TURN_FAILED';
        const safeErr = sanitizeErrorText(turn.errorMessage ?? 'Advisor turn failed.');
        this.emitLog({
          stage: 'eve_stream_failed',
          correlationId,
          redactedSender,
          eveSessionId: sessionRecord.eveSessionId,
          deliveryId: turn.deliveryId,
          errorCode: errCode,
          message: safeErr,
        });
        return {
          status: 'error',
          correlationId,
          normalizedSenderId,
          eveSessionId: sessionRecord.eveSessionId,
          outboundMessages: [
            'Sorry, I could not complete your request right now. Please try again in a moment.',
          ],
          errorCode: errCode,
          safeError: safeErr,
        };
      }

      this.emitLog({
        stage: 'eve_stream_completed',
        correlationId,
        redactedSender,
        eveSessionId: sessionRecord.eveSessionId,
        deliveryId: turn.deliveryId,
      });

      await this.processedMessageStore.add(message.messageId, nowMs);

      const formatted = formatForWhatsApp(turn.replyText);
      this.emitLog({
        stage: 'response_extracted',
        correlationId,
        redactedSender,
        eveSessionId: sessionRecord.eveSessionId,
        responseLength: formatted.length,
      });

      const chunks = chunkWhatsAppMessage(
        formatted || 'I received your message, but could not generate a reply. Please try rephrasing.',
        this.maxChunkLength
      );

      return {
        status: 'replied',
        correlationId,
        normalizedSenderId,
        eveSessionId: sessionRecord.eveSessionId,
        outboundMessages: chunks,
      };
    } catch (error) {
      if (error instanceof EveClientError && !error.retryable) {
        await this.processedMessageStore.add(message.messageId, nowMs);
      }
      const code = error instanceof EveClientError ? error.code : 'BRIDGE_ERROR';
      const safeMessage =
        error instanceof Error
          ? sanitizeErrorText(error.message)
          : 'Unexpected error communicating with advisor.';

      this.emitLog({
        stage: 'bridge_error',
        correlationId,
        redactedSender,
        errorCode: code,
        message: safeMessage,
      });

      return {
        status: 'error',
        correlationId,
        normalizedSenderId,
        outboundMessages: [
          'Sorry, the advisor is temporarily unavailable. Please try again shortly.',
        ],
        errorCode: code,
        safeError: safeMessage,
      };
    }
  }
}
