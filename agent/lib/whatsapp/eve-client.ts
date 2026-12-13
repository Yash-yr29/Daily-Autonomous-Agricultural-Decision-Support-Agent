import { createHash } from 'node:crypto';
import type {
  EveClientConfig,
  EveMessageFilePart,
  EveMessagePart,
  EveSessionClient,
  EveTurnResult,
  ForwardedPrincipalPayload,
} from './types.ts';

const WHATSAPP_BRIDGE_AUTH_HEADER = 'x-whatsapp-bridge-auth';

const DEFAULT_EVE_BASE_URL = 'http://127.0.0.1:3000';
const DEFAULT_TIMEOUT_MS = 720_000; // 12 minutes (within 10-15 min range)
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;
const MAX_LEASE_RECONNECTS = 5;
const MAX_SESSION_CURSORS = 1_000;

export class EveClientError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  readonly retryable: boolean;

  constructor(code: string, message: string, statusCode?: number, retryable = false) {
    super(sanitizeErrorText(message));
    this.name = 'EveClientError';
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
  }
}

/**
 * Strips credentials, bearer tokens, OpenRouter keys, and full URLs from error
 * strings before surfacing them.
 */
export function sanitizeErrorText(input: string): string {
  return input
    .replace(/data:[^;\s]+;base64,[a-zA-Z0-9+/=]+/gi, '[REDACTED_MEDIA_DATA]')
    .replace(/sk-or-[a-zA-Z0-9_-]+/gi, '[REDACTED_KEY]')
    .replace(/Bearer\s+[a-zA-Z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/https?:\/\/[^\s)]+/gi, '[REDACTED_URL]')
    .slice(0, 300);
}

/**
 * Enforces Eve's 256-character `idempotencyKey` limit by hashing oversized keys
 * deterministically with SHA-256.
 */
export function normalizeIdempotencyKey(raw?: string): string | undefined {
  if (!raw || raw.length === 0) {
    return undefined;
  }
  if (raw.length <= MAX_IDEMPOTENCY_KEY_LENGTH) {
    return raw;
  }
  const digest = createHash('sha256').update(raw).digest('hex');
  return `sha256:${digest}`;
}

function resolveBaseUrl(configured?: string): string {
  const raw = (configured ?? process.env.EVE_BASE_URL ?? DEFAULT_EVE_BASE_URL).trim();
  const normalized = raw.replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new EveClientError('INVALID_BASE_URL', 'Configured EVE_BASE_URL is invalid.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EveClientError('INVALID_BASE_URL', 'EVE_BASE_URL must use http or https.');
  }
  return normalized;
}

interface RawStreamEvent {
  type?: string;
  data?: Record<string, unknown>;
  scope?: Record<string, unknown>;
}

type ClassifiedNdjsonLine =
  | { kind: 'ignore' }
  | { kind: 'position'; next: number }
  | { kind: 'lease_ended' }
  | { kind: 'stream_ended' }
  | { kind: 'stored'; events: RawStreamEvent[] };

function classifyNdjsonRecord(record: unknown): ClassifiedNdjsonLine {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { kind: 'ignore' };
  }
  const obj = record as Record<string, unknown>;
  if (typeof obj.$eve === 'string') {
    if (obj.$eve === 'stream.lease-ended') {
      return { kind: 'lease_ended' };
    }
    if (obj.$eve === 'stream.ended') {
      return { kind: 'stream_ended' };
    }
    if (
      obj.$eve === 'position' &&
      typeof obj.next === 'number' &&
      Number.isSafeInteger(obj.next)
    ) {
      return { kind: 'position', next: obj.next };
    }
    return { kind: 'ignore' };
  }
  if (Array.isArray(obj.facts)) {
    const events = obj.facts.filter(
      (item): item is RawStreamEvent =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item)
    );
    return { kind: 'stored', events };
  }
  if (obj.progress !== null && typeof obj.progress === 'object') {
    return { kind: 'stored', events: [] };
  }
  if (typeof obj.type === 'string') {
    return { kind: 'stored', events: [obj as RawStreamEvent] };
  }
  return { kind: 'ignore' };
}

/**
 * Minimal HTTP + NDJSON client for Eve v1.11.0 `/eve/v1/session` endpoints.
 */
export class HttpEveSessionClient implements EveSessionClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Record<string, string>;
  private readonly hasBridgeAuthSecret: boolean;
  private readonly sessionCursors = new Map<string, number>();

  constructor(config: EveClientConfig = {}) {
    this.baseUrl = resolveBaseUrl(config.baseUrl);
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? fetch;
    const bridgeSecret =
      config.bridgeAuthSecret?.trim() ||
      process.env.WHATSAPP_BRIDGE_AUTH_SECRET?.trim();
    this.hasBridgeAuthSecret = Boolean(bridgeSecret);
    this.headers = {
      ...(bridgeSecret ? { [WHATSAPP_BRIDGE_AUTH_HEADER]: bridgeSecret } : {}),
      ...(config.headers ?? {}),
    };
  }

  getSessionCursor(sessionId: string): number {
    return this.sessionCursors.get(sessionId) ?? 0;
  }

  private setSessionCursor(sessionId: string, cursor: number): void {
    if (this.sessionCursors.has(sessionId)) {
      this.sessionCursors.delete(sessionId);
    } else if (this.sessionCursors.size >= MAX_SESSION_CURSORS) {
      const oldestKey = this.sessionCursors.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessionCursors.delete(oldestKey);
      }
    }
    this.sessionCursors.set(sessionId, cursor);
  }

  async createSession(options?: {
    clientContext?: unknown;
    forwardedPrincipal?: ForwardedPrincipalPayload;
  }): Promise<{ sessionId: string }> {
    const body: Record<string, unknown> = {};
    if (options?.clientContext !== undefined) {
      body.clientContext = options.clientContext;
    }
    if (options?.forwardedPrincipal !== undefined) {
      if (!this.hasBridgeAuthSecret) {
        throw new EveClientError(
          'MISSING_BRIDGE_AUTH_SECRET',
          'WHATSAPP_BRIDGE_AUTH_SECRET is required to forward WhatsApp farmer principals.'
        );
      }
      const current = options.forwardedPrincipal.current;
      if (
        !current ||
        current.authenticator !== 'whatsapp' ||
        current.principalType !== 'farmer' ||
        typeof current.principalId !== 'string' ||
        current.principalId.trim().length === 0
      ) {
        throw new EveClientError(
          'INVALID_FORWARDED_PRINCIPAL',
          'Forwarded principal must specify authenticator "whatsapp", principalType "farmer", and a non-empty principalId.'
        );
      }
      body.forwardedPrincipal = options.forwardedPrincipal;
    }
    const response = await this.fetchWithTimeout(`${this.baseUrl}/eve/v1/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...this.headers,
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new EveClientError(
        'SESSION_CREATE_FAILED',
        `Eve session creation failed with status ${response.status}.`,
        response.status,
        response.status >= 500 || response.status === 429
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new EveClientError('INVALID_RESPONSE', 'Eve session creation returned invalid JSON.');
    }

    const sessionId =
      payload && typeof payload === 'object' && 'sessionId' in payload
        ? (payload as { sessionId?: unknown }).sessionId
        : undefined;

    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new EveClientError(
        'INVALID_RESPONSE',
        'Eve session creation response did not include a valid sessionId.'
      );
    }

    return { sessionId };
  }

  async sendMessageAndWait(options: {
    sessionId: string;
    message: string;
    attachments?: readonly EveMessageFilePart[];
    idempotencyKey?: string;
  }): Promise<EveTurnResult> {
    const encodedId = encodeURIComponent(options.sessionId);
    let wireMessage: string | EveMessagePart[] = options.message;
    if (options.attachments && options.attachments.length > 0) {
      const parts: EveMessagePart[] = [];
      if (options.message.trim().length > 0) {
        parts.push({ type: 'text', text: options.message });
      }
      for (const att of options.attachments) {
        parts.push({
          type: 'file',
          mediaType: att.mediaType,
          ...(att.filename ? { filename: att.filename } : {}),
          data: att.data,
        });
      }
      if (parts.length > 64) {
        throw new EveClientError(
          'TOO_MANY_MESSAGE_PARTS',
          'Message exceeds Eve maximum of 64 content parts.'
        );
      }
      wireMessage = parts;
    }

    const body: Record<string, unknown> = { message: wireMessage };
    const normalizedKey = normalizeIdempotencyKey(options.idempotencyKey);
    if (normalizedKey) {
      body.idempotencyKey = normalizedKey;
    }

    const sendResponse = await this.fetchWithTimeout(
      `${this.baseUrl}/eve/v1/session/${encodedId}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...this.headers,
        },
        body: JSON.stringify(body),
      }
    );

    if (!sendResponse.ok) {
      throw new EveClientError(
        'MESSAGE_SEND_FAILED',
        `Eve message dispatch failed with status ${sendResponse.status}.`,
        sendResponse.status,
        sendResponse.status >= 500 || sendResponse.status === 429
      );
    }

    let sendPayload: unknown;
    try {
      sendPayload = await sendResponse.json();
    } catch {
      throw new EveClientError('INVALID_RESPONSE', 'Eve message dispatch returned invalid JSON.');
    }

    const deliveryId =
      sendPayload &&
        typeof sendPayload === 'object' &&
        'deliveryId' in sendPayload &&
        typeof (sendPayload as { deliveryId?: unknown }).deliveryId === 'string'
        ? (sendPayload as { deliveryId: string }).deliveryId
        : undefined;

    return this.readTurnFromStream(options.sessionId, deliveryId);
  }

  private async readTurnFromStream(
    sessionId: string,
    deliveryId?: string
  ): Promise<EveTurnResult> {
    const encodedId = encodeURIComponent(sessionId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const contentParts = new Map<string, { kind?: string; value?: unknown }>();
    const turnReplies = new Map<string, string>();
    const turnErrors = new Map<string, { code?: string; message?: string }>();
    const turnOutcomes = new Map<string, string>();

    let targetTurnId: string | undefined;
    let deliveryOutcome: string | undefined;
    let deliveryReason: string | undefined;
    let sessionError: { code?: string; message?: string } | undefined;
    let settled = false;
    let cursor = this.getSessionCursor(sessionId);
    let lastEventType = 'none';
    let reconnectCount = 0;

    try {
      for (let attempt = 0; attempt <= MAX_LEASE_RECONNECTS && !settled && !controller.signal.aborted; attempt += 1) {
        const streamUrl =
          cursor > 0
            ? `${this.baseUrl}/eve/v1/session/${encodedId}/stream?startIndex=${cursor}`
            : `${this.baseUrl}/eve/v1/session/${encodedId}/stream`;

        const streamResponse = await this.fetchImpl(streamUrl, {
          method: 'GET',
          headers: {
            accept: 'application/x-ndjson',
            ...this.headers,
          },
          signal: controller.signal,
        });

        if (!streamResponse.ok) {
          throw new EveClientError(
            'STREAM_OPEN_FAILED',
            `Eve session stream failed with status ${streamResponse.status}.`,
            streamResponse.status,
            streamResponse.status >= 500 || streamResponse.status === 429
          );
        }

        if (!streamResponse.body) {
          throw new EveClientError(
            'INVALID_RESPONSE',
            'Eve session stream had no response body.',
            undefined,
            true
          );
        }

        let leaseEnded = false;
        let streamEnded = false;

        const processLine = (line: string): boolean => {
          const trimmed = line.trim();
          if (!trimmed) return false;
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            return false;
          }

          const classified = classifyNdjsonRecord(parsed);
          if (classified.kind === 'ignore') {
            return false;
          }
          if (classified.kind === 'position') {
            if (classified.next > cursor) {
              cursor = classified.next;
            }
            return false;
          }
          if (classified.kind === 'lease_ended') {
            leaseEnded = true;
            return true;
          }
          if (classified.kind === 'stream_ended') {
            streamEnded = true;
            return true;
          }

          cursor += 1;
          for (const ev of classified.events) {
            const data = ev.data ?? {};
            if (ev.type === 'delivery.consumed') {
              if (!deliveryId || data.deliveryId === deliveryId) {
                if (typeof data.turnId === 'string') {
                  targetTurnId = data.turnId;
                }
              }
            } else if (ev.type === 'content.completed') {
              if (typeof data.partId === 'string') {
                contentParts.set(data.partId, {
                  kind: typeof data.kind === 'string' ? data.kind : undefined,
                  value: data.value,
                });
              }
            } else if (ev.type === 'turn.settled') {
              const turnId = typeof data.turnId === 'string' ? data.turnId : undefined;
              const outcome = typeof data.outcome === 'string' ? data.outcome : undefined;
              if (turnId && outcome) {
                turnOutcomes.set(turnId, outcome);
              }
              if (Array.isArray(data.reply)) {
                const texts = data.reply
                  .map((partId) =>
                    typeof partId === 'string' ? contentParts.get(partId) : undefined
                  )
                  .filter((part) => part?.kind === 'text' && typeof part.value === 'string')
                  .map((part) => part!.value as string);
                if (turnId && texts.length > 0) {
                  turnReplies.set(turnId, texts.join('\n'));
                }
              }
              if (outcome === 'failed' && turnId) {
                const err = data.error as { code?: string; message?: string } | undefined;
                turnErrors.set(turnId, {
                  code: typeof err?.code === 'string' ? err.code : 'TURN_FAILED',
                  message:
                    typeof err?.message === 'string' ? err.message : 'The advisor turn failed.',
                });
              }
              if (!deliveryId && turnId) {
                targetTurnId = turnId;
                settled = true;
                return true;
              }
            } else if (ev.type === 'delivery.settled') {
              if (!deliveryId || data.deliveryId === deliveryId) {
                if (typeof data.turnId === 'string') {
                  targetTurnId = data.turnId;
                }
                if (typeof data.outcome === 'string') {
                  deliveryOutcome = data.outcome;
                }
                if (typeof data.reason === 'string') {
                  deliveryReason = data.reason;
                }
                settled = true;
                return true;
              }
            } else if (ev.type === 'session.ended') {
              if (data.outcome === 'failed') {
                const err = data.error as { code?: string; message?: string } | undefined;
                sessionError = {
                  code: typeof err?.code === 'string' ? err.code : 'SESSION_FAILED',
                  message:
                    typeof err?.message === 'string' ? err.message : 'The advisor session ended.',
                };
              }
              settled = true;
              return true;
            }
          }
          return false;
        };

        const reader = streamResponse.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!settled && !leaseEnded && !streamEnded) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.trim().length > 0) {
              processLine(buffer);
            }
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          let newlineIdx = buffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx);
            buffer = buffer.slice(newlineIdx + 1);
            if (processLine(line)) {
              break;
            }
            newlineIdx = buffer.indexOf('\n');
          }
        }

        await reader.cancel().catch(() => { });

        if (settled) {
          break;
        }
        if (sessionError || (targetTurnId && turnErrors.has(targetTurnId))) {
          break;
        }
        if (leaseEnded) {
          lastEventType = 'stream.lease-ended';
        } else if (streamEnded) {
          lastEventType = 'stream.ended';
        } else {
          lastEventType = 'eof';
        }
        if (attempt < MAX_LEASE_RECONNECTS && !controller.signal.aborted) {
          reconnectCount += 1;
          continue;
        }
        break;
      }

      if (!settled) {
        throw new EveClientError(
          'INCOMPLETE_STREAM',
          `Eve session stream ended before the turn settled (lastEvent=${lastEventType}, reconnects=${reconnectCount}).`,
          undefined,
          true
        );
      }

      this.setSessionCursor(sessionId, cursor);

      const effectiveTurnOutcome = targetTurnId ? turnOutcomes.get(targetTurnId) : undefined;
      if (
        deliveryOutcome === 'refused' ||
        deliveryOutcome === 'failed' ||
        effectiveTurnOutcome === 'failed' ||
        sessionError
      ) {
        const err = (targetTurnId ? turnErrors.get(targetTurnId) : undefined) ?? sessionError;
        return {
          sessionId,
          deliveryId,
          replyText: '',
          status: deliveryOutcome === 'refused' ? 'refused' : 'failed',
          errorCode:
            err?.code ?? (deliveryOutcome === 'refused' ? 'DELIVERY_REFUSED' : 'TURN_FAILED'),
          errorMessage: sanitizeErrorText(
            err?.message ?? deliveryReason ?? 'Unable to complete the request right now.'
          ),
        };
      }

      const replyText = targetTurnId ? (turnReplies.get(targetTurnId) ?? '') : '';
      return {
        sessionId,
        deliveryId,
        replyText,
        status: deliveryOutcome === 'awaiting-input' ? 'awaiting-input' : 'handled',
      };
    } catch (error) {
      if (error instanceof EveClientError) {
        throw error;
      }
      if (
        (error instanceof DOMException && error.name === 'AbortError') ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        throw new EveClientError('TIMEOUT', 'Eve session request timed out.', undefined, true);
      }
      const rawMessage = error instanceof Error ? error.message : 'Unknown Eve client error';
      throw new EveClientError('NETWORK_ERROR', sanitizeErrorText(rawMessage), undefined, true);
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
    } catch (error) {
      if (
        (error instanceof DOMException && error.name === 'AbortError') ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        throw new EveClientError('TIMEOUT', 'Eve HTTP request timed out.', undefined, true);
      }
      const rawMessage = error instanceof Error ? error.message : 'Network error calling Eve';
      throw new EveClientError('NETWORK_ERROR', sanitizeErrorText(rawMessage), undefined, true);
    } finally {
      clearTimeout(timer);
    }
  }
}
