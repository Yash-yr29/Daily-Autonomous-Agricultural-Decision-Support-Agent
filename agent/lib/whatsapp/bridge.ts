import { EveClientError, sanitizeErrorText } from './eve-client.ts';
import type {
  EveSessionClient,
  InboundWhatsAppMessage,
  ProcessedMessageStore,
  WhatsAppBridgeConfig,
  WhatsAppBridgeResult,
  WhatsAppLogEvent,
  WhatsAppLogger,
  WhatsAppSessionRecord,
  WhatsAppSessionStore,
} from './types.ts';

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
    `I can currently only read text messages, not ${mediaLabel}. ` +
    'Please type your question about weather, mandi prices, spray timing, or irrigation, ' +
    'and I will be happy to help.'
  );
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

    if (message.kind !== 'text') {
      await this.processedMessageStore.add(message.messageId, nowMs);
      return {
        status: 'unsupported_media',
        normalizedSenderId,
        outboundMessages: [unsupportedMediaReply(message.kind)],
      };
    }

    const text = (message.text ?? '').trim();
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

    if (RESET_COMMANDS.has(text.toLowerCase())) {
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
        const created = await this.eveClient.createSession();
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
