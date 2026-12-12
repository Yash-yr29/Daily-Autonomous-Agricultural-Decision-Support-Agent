import type { EveClientConfig, EveSessionClient, EveTurnResult } from './types.ts';

const DEFAULT_EVE_BASE_URL = 'http://127.0.0.1:3000';
const DEFAULT_TIMEOUT_MS = 30_000;

export class EveClientError extends Error {
  readonly code: string;
  readonly statusCode?: number;

  constructor(code: string, message: string, statusCode?: number) {
    super(sanitizeErrorText(message));
    this.name = 'EveClientError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Strips credentials, bearer tokens, OpenRouter keys, and full URLs from error
 * strings before surfacing them.
 */
export function sanitizeErrorText(input: string): string {
  return input
    .replace(/sk-or-[a-zA-Z0-9_-]+/gi, '[REDACTED_KEY]')
    .replace(/Bearer\s+[a-zA-Z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/https?:\/\/[^\s)]+/gi, '[REDACTED_URL]')
    .slice(0, 300);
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

function extractEventsFromNdjsonRecord(record: unknown): RawStreamEvent[] {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return [];
  }
  const obj = record as Record<string, unknown>;
  if (typeof obj.$eve === 'string') {
    return [];
  }
  if (Array.isArray(obj.facts)) {
    return obj.facts.filter(
      (item): item is RawStreamEvent =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item)
    );
  }
  if (typeof obj.type === 'string') {
    return [obj as RawStreamEvent];
  }
  return [];
}

/**
 * Minimal HTTP + NDJSON client for Eve v1.11.0 `/eve/v1/session` endpoints.
 */
export class HttpEveSessionClient implements EveSessionClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Record<string, string>;

  constructor(config: EveClientConfig = {}) {
    this.baseUrl = resolveBaseUrl(config.baseUrl);
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.headers = { ...(config.headers ?? {}) };
  }

  async createSession(options?: { clientContext?: unknown }): Promise<{ sessionId: string }> {
    const body = options?.clientContext !== undefined ? { clientContext: options.clientContext } : {};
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
        response.status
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
    idempotencyKey?: string;
  }): Promise<EveTurnResult> {
    const encodedId = encodeURIComponent(options.sessionId);
    const body: Record<string, unknown> = { message: options.message };
    if (options.idempotencyKey) {
      body.idempotencyKey = options.idempotencyKey;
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
        sendResponse.status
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

    try {
      const streamResponse = await this.fetchImpl(
        `${this.baseUrl}/eve/v1/session/${encodedId}/stream`,
        {
          method: 'GET',
          headers: {
            accept: 'application/x-ndjson',
            ...this.headers,
          },
          signal: controller.signal,
        }
      );

      if (!streamResponse.ok) {
        throw new EveClientError(
          'STREAM_OPEN_FAILED',
          `Eve session stream failed with status ${streamResponse.status}.`,
          streamResponse.status
        );
      }

      if (!streamResponse.body) {
        throw new EveClientError('INVALID_RESPONSE', 'Eve session stream had no response body.');
      }

      const contentParts = new Map<string, { kind?: string; value?: unknown }>();
      const turnReplies = new Map<string, string>();
      const turnErrors = new Map<string, { code?: string; message?: string }>();
      const turnOutcomes = new Map<string, string>();

      let targetTurnId: string | undefined;
      let deliveryOutcome: string | undefined;
      let deliveryReason: string | undefined;
      let sessionError: { code?: string; message?: string } | undefined;
      let settled = false;

      const reader = streamResponse.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const processLine = (line: string): boolean => {
        const trimmed = line.trim();
        if (!trimmed) return false;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return false;
        }

        if (
          parsed &&
          typeof parsed === 'object' &&
          (parsed as { $eve?: unknown }).$eve === 'stream.ended'
        ) {
          return true;
        }

        const events = extractEventsFromNdjsonRecord(parsed);
        for (const ev of events) {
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

      while (!settled) {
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
            settled = true;
            break;
          }
          newlineIdx = buffer.indexOf('\n');
        }
      }

      await reader.cancel().catch(() => {});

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
          errorCode: err?.code ?? (deliveryOutcome === 'refused' ? 'DELIVERY_REFUSED' : 'TURN_FAILED'),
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
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw new EveClientError('TIMEOUT', 'Eve session request timed out.');
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw new EveClientError('TIMEOUT', 'Eve session request timed out.');
      }
      const rawMessage = error instanceof Error ? error.message : 'Unknown Eve client error';
      throw new EveClientError('NETWORK_ERROR', sanitizeErrorText(rawMessage));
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
        throw new EveClientError('TIMEOUT', 'Eve HTTP request timed out.');
      }
      const rawMessage = error instanceof Error ? error.message : 'Network error calling Eve';
      throw new EveClientError('NETWORK_ERROR', sanitizeErrorText(rawMessage));
    } finally {
      clearTimeout(timer);
    }
  }
}
