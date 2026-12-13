/**
 * Shared types for the WhatsApp-to-Eve bridge (M4.1).
 *
 * Note: Default in-memory stores are prototype-only (single process, lost on
 * restart). Implement `WhatsAppSessionStore` and `ProcessedMessageStore` for
 * persistent storage in later phases.
 */

export type WhatsAppMessageKind =
  | 'text'
  | 'image'
  | 'audio'
  | 'video'
  | 'document'
  | 'sticker'
  | 'location'
  | 'unknown';

export type VoiceNoteLanguage = 'hi' | 'mr' | 'en' | 'unknown';

export interface InboundAudioMetadata {
  mimeType?: string;
  byteLength?: number;
  durationSeconds?: number;
  downloadAudio?: () => Promise<Uint8Array>;
}

export interface InboundImageMetadata {
  mimeType?: string;
  byteLength?: number;
  downloadImage?: () => Promise<Uint8Array>;
}

export interface InboundLocationMetadata {
  latitude?: number;
  longitude?: number;
  name?: string;
  address?: string;
  isLive?: boolean;
}

export interface SpeechToTextResult {
  ok: boolean;
  transcript?: string;
  language?: VoiceNoteLanguage;
  errorCode?: string;
  message?: string;
}

export interface SpeechToTextProvider {
  transcribe(input: { audioBytes: Uint8Array; mimeType: string }): Promise<SpeechToTextResult>;
}

export interface InboundWhatsAppMessage {
  /** Provider-assigned unique message ID used for idempotency / deduplication. */
  messageId: string;
  /** Raw sender identifier (e.g. phone number, "+91 98765-43210", or "919876543210@s.whatsapp.net"). */
  senderId: string;
  /** Message content kind. */
  kind: WhatsAppMessageKind;
  /** Text body when `kind === 'text'`, or caption if any. */
  text?: string;
  /** Optional audio metadata & in-memory downloader when `kind === 'audio'`. */
  audio?: InboundAudioMetadata;
  /** Optional image metadata & in-memory downloader when `kind === 'image'`. */
  image?: InboundImageMetadata;
  /** Optional GPS pin metadata when `kind === 'location'`. */
  location?: InboundLocationMetadata;
  /** Unix epoch milliseconds when the message was received or created. */
  receivedAtMs?: number;
  /**
   * Optional untrusted session ID if ever present on an inbound payload.
   * Must NEVER be trusted by the bridge for session lookup.
   */
  untrustedSessionId?: string;
}

export interface WhatsAppSessionRecord {
  normalizedSenderId: string;
  eveSessionId: string;
  createdAtMs: number;
  lastActivityAtMs: number;
}

export interface WhatsAppSessionStore {
  get(normalizedSenderId: string): Promise<WhatsAppSessionRecord | undefined>;
  set(record: WhatsAppSessionRecord): Promise<void>;
  delete(normalizedSenderId: string): Promise<void>;
  size?(): Promise<number>;
}

export interface ProcessedMessageStore {
  has(messageId: string, nowMs: number): Promise<boolean>;
  add(messageId: string, nowMs: number): Promise<void>;
  size?(): Promise<number>;
}

export interface EveClientConfig {
  /** Base URL for the Eve HTTP server. Defaults to loopback `http://127.0.0.1:3000`. */
  baseUrl?: string;
  /** Request timeout in milliseconds for HTTP calls and turn stream completion. */
  timeoutMs?: number;
  /** Optional custom fetch implementation (primarily for offline testing). */
  fetchImpl?: typeof fetch;
  /** Optional shared secret for authenticating the local WhatsApp bridge. */
  bridgeAuthSecret?: string;
  /** Optional static headers (never logged or exposed in errors). */
  headers?: Record<string, string>;
}

export interface EveTurnResult {
  sessionId: string;
  deliveryId?: string;
  replyText: string;
  status: 'handled' | 'awaiting-input' | 'failed' | 'refused';
  errorCode?: string;
  errorMessage?: string;
}

export interface WhatsAppLogEvent {
  stage:
    | 'inbound_accepted'
    | 'session_mapped'
    | 'eve_session_created'
    | 'eve_turn_submitted'
    | 'eve_stream_completed'
    | 'eve_stream_failed'
    | 'response_extracted'
    | 'outbound_sent'
    | 'outbound_failed'
    | 'bridge_error';
  correlationId: string;
  redactedSender?: string;
  eveSessionId?: string;
  deliveryId?: string;
  responseLength?: number;
  errorCode?: string;
  message?: string;
}

export type WhatsAppLogger = (event: WhatsAppLogEvent) => void;

export interface ForwardedPrincipalContext {
  authenticator: string;
  principalType: string;
  principalId: string;
  attributes: Record<string, string | string[]>;
  issuer?: string;
  subject?: string;
}

export interface ForwardedPrincipalPayload {
  current: ForwardedPrincipalContext;
  initiator?: ForwardedPrincipalContext;
}

export interface EveMessageTextPart {
  type: 'text';
  text: string;
}

export interface EveMessageFilePart {
  type: 'file';
  mediaType: string;
  filename?: string;
  data: string;
}

export type EveMessagePart = EveMessageTextPart | EveMessageFilePart;

export interface EveSessionClient {
  createSession(options?: {
    clientContext?: unknown;
    forwardedPrincipal?: ForwardedPrincipalPayload;
  }): Promise<{ sessionId: string }>;
  sendMessageAndWait(options: {
    sessionId: string;
    message: string;
    attachments?: readonly EveMessageFilePart[];
    idempotencyKey?: string;
  }): Promise<EveTurnResult>;
}

export interface WhatsAppBridgeConfig {
  eveClient: EveSessionClient;
  /** Dedicated HMAC-SHA256 secret for pseudonymous WhatsApp farmer principals. */
  identityHmacSecret?: string;
  /** Optional injectable Speech-to-Text provider for voice notes. */
  sttProvider?: SpeechToTextProvider;
  sessionStore?: WhatsAppSessionStore;
  processedMessageStore?: ProcessedMessageStore;
  /** Idle session expiry in milliseconds. Defaults to 6 hours (21,600,000 ms). */
  sessionIdleTtlMs?: number;
  /** Maximum retained sessions in default in-memory store. */
  maxSessions?: number;
  /** Deduplication TTL in milliseconds for processed message IDs. */
  dedupTtlMs?: number;
  /** Maximum retained message IDs in default in-memory deduplication store. */
  maxProcessedMessages?: number;
  /** Maximum inbound requests per sender inside `rateLimitWindowMs`. */
  rateLimitMaxMessages?: number;
  /** Rate limit sliding window in milliseconds. */
  rateLimitWindowMs?: number;
  /** Maximum character length per WhatsApp outbound text chunk (WhatsApp limit: 4096). */
  maxChunkLength?: number;
  /** Clock provider for deterministic testing. */
  now?: () => number;
  /** Optional structured logger (never receives secrets or full phone numbers). */
  logger?: WhatsAppLogger;
}

export type BridgeOutcomeStatus =
  | 'replied'
  | 'duplicate_ignored'
  | 'rate_limited'
  | 'session_reset'
  | 'unsupported_media'
  | 'empty_message'
  | 'invalid_sender'
  | 'error';

export interface WhatsAppBridgeResult {
  status: BridgeOutcomeStatus;
  correlationId?: string;
  normalizedSenderId?: string;
  eveSessionId?: string;
  outboundMessages: string[];
  resetPerformed?: boolean;
  errorCode?: string;
  /** Safe, sanitized error message free of credentials, URLs, or private farm data. */
  safeError?: string;
}
