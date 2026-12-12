import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import type { WhatsAppBridge } from './bridge.ts';
import type { WhatsAppLogger } from './types.ts';
import {
  BaileysClientError,
  BaileysMessageSender,
  type BaileysSendSocketLike,
  type BaileysUpsertEventLike,
  parseMessagesUpsert,
  sanitizeBaileysErrorText,
} from './baileys-client.ts';

export const DEFAULT_BAILEYS_AUTH_DIR = '.baileys_auth';
export const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 60_000;

export type BaileysConnectionState =
  | 'idle'
  | 'connecting'
  | 'qr_pending'
  | 'open'
  | 'closed'
  | 'logged_out'
  | 'stopped';

export interface BaileysSafeError {
  code: string;
  message: string;
}

export interface BaileysConnectionUpdateLike {
  connection?: string;
  qr?: string;
  lastDisconnect?: {
    error?: unknown;
  };
}

export interface BaileysSocketLike extends BaileysSendSocketLike {
  ev: {
    on(event: 'connection.update', listener: (update: BaileysConnectionUpdateLike) => void): void;
    on(event: 'creds.update', listener: () => void | Promise<void>): void;
    on(event: 'messages.upsert', listener: (event: BaileysUpsertEventLike) => void): void;
  };
  end?(error?: Error): void;
}

export interface BaileysAuthStateProviderResult {
  state: unknown;
  saveCreds: () => Promise<void>;
}

export interface BaileysConnectionConfig {
  bridge: Pick<WhatsAppBridge, 'handleInboundMessage'>;
  authDir?: string;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  random?: () => number;
  onQr?: (qr: string) => void;
  onStateChange?: (state: BaileysConnectionState) => void;
  onLoggedOut?: () => void;
  onBackgroundError?: (error: BaileysSafeError) => void;
  logger?: WhatsAppLogger;
  // Injectable dependencies for offline unit testing
  useAuthState?: (dir: string) => Promise<BaileysAuthStateProviderResult>;
  fetchVersion?: () => Promise<{ version: [number, number, number] }>;
  createSocket?: (options: {
    version: [number, number, number];
    auth: unknown;
  }) => BaileysSocketLike;
  removeAuthDir?: (dir: string) => Promise<void>;
}

const require = createRequire(import.meta.url);
const qrcodeTerminal = require('qrcode-terminal') as {
  generate(text: string, opts?: { small?: boolean }): void;
};

const silentBaileysLogger = {
  level: 'silent',
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child() {
    return silentBaileysLogger;
  },
};

export function computeReconnectDelayMs(
  attempt: number,
  baseDelayMs = DEFAULT_RECONNECT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_RECONNECT_MAX_DELAY_MS,
  randomFn: () => number = Math.random
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** safeAttempt);
  const jitterFactor = 0.75 + Math.min(1, Math.max(0, randomFn())) * 0.5;
  return Math.max(100, Math.round(exponential * jitterFactor));
}

function defaultRenderQr(qr: string): void {
  qrcodeTerminal.generate(qr, { small: true });
}

export class BaileysConnectionManager {
  private readonly bridge: Pick<WhatsAppBridge, 'handleInboundMessage'>;
  private readonly authDir: string;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly random: () => number;
  private readonly onQr: (qr: string) => void;
  private readonly onStateChange?: (state: BaileysConnectionState) => void;
  private readonly onLoggedOut?: () => void;
  private readonly onBackgroundError?: (error: BaileysSafeError) => void;
  private readonly logger?: WhatsAppLogger;

  private readonly useAuthState: (dir: string) => Promise<BaileysAuthStateProviderResult>;
  private readonly fetchVersion: () => Promise<{ version: [number, number, number] }>;
  private readonly createSocket: (options: {
    version: [number, number, number];
    auth: unknown;
  }) => BaileysSocketLike;
  private readonly removeAuthDir: (dir: string) => Promise<void>;

  private readonly sender: BaileysMessageSender;
  private readonly inFlightDispatches = new Set<Promise<void>>();

  private socket: BaileysSocketLike | undefined;
  private state: BaileysConnectionState = 'idle';
  private shuttingDown = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private backgroundFailureCount = 0;

  constructor(config: BaileysConnectionConfig) {
    this.bridge = config.bridge;
    this.authDir = (config.authDir ?? DEFAULT_BAILEYS_AUTH_DIR).trim() || DEFAULT_BAILEYS_AUTH_DIR;
    this.reconnectBaseDelayMs =
      config.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
    this.reconnectMaxDelayMs = config.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    this.random = config.random ?? Math.random;
    this.onQr = config.onQr ?? defaultRenderQr;
    this.onStateChange = config.onStateChange;
    this.onLoggedOut = config.onLoggedOut;
    this.onBackgroundError = config.onBackgroundError;
    this.logger = config.logger;

    this.useAuthState = config.useAuthState ?? ((dir) => useMultiFileAuthState(dir));
    this.fetchVersion = config.fetchVersion ?? (() => fetchLatestBaileysVersion());
    this.createSocket =
      config.createSocket ??
      ((opts) =>
        makeWASocket({
          version: opts.version,
          auth: opts.auth as Parameters<typeof makeWASocket>[0]['auth'],
          logger: silentBaileysLogger as unknown as Parameters<typeof makeWASocket>[0]['logger'],
          printQRInTerminal: false,
        }) as unknown as BaileysSocketLike);
    this.removeAuthDir =
      config.removeAuthDir ?? ((dir) => rm(dir, { recursive: true, force: true }));

    this.sender = new BaileysMessageSender({
      getSocket: () => this.socket,
      isOpen: () => this.state === 'open',
    });
  }

  getState(): BaileysConnectionState {
    return this.state;
  }

  getBackgroundFailureCount(): number {
    return this.backgroundFailureCount;
  }

  async waitForIdle(): Promise<void> {
    while (this.inFlightDispatches.size > 0) {
      await Promise.allSettled([...this.inFlightDispatches]);
    }
  }

  private setState(next: BaileysConnectionState): void {
    this.state = next;
    this.onStateChange?.(next);
  }

  private reportError(code: string, message: string): void {
    this.backgroundFailureCount += 1;
    this.onBackgroundError?.({
      code,
      message: sanitizeBaileysErrorText(message),
    });
  }

  async start(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }

    this.setState('connecting');
    const [{ state: authState, saveCreds }, { version }] = await Promise.all([
      this.useAuthState(this.authDir),
      this.fetchVersion(),
    ]);

    if (this.shuttingDown) {
      return;
    }

    const sock = this.createSocket({ version, auth: authState });
    this.socket = sock;

    sock.ev.on('creds.update', () => {
      void Promise.resolve(saveCreds()).catch((error) => {
        const msg = error instanceof Error ? error.message : 'Failed to save credentials.';
        this.reportError('CREDS_SAVE_FAILED', msg);
      });
    });

    sock.ev.on('connection.update', (update) => {
      if (this.socket !== sock) {
        return;
      }

      if (update.qr) {
        this.setState('qr_pending');
        this.onQr(update.qr);
      }

      if (update.connection === 'open') {
        this.reconnectAttempt = 0;
        this.setState('open');
        return;
      }

      if (update.connection === 'close') {
        if (this.shuttingDown) {
          this.setState('stopped');
          return;
        }

        const statusCode = (
          update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          this.setState('logged_out');
          void this.removeAuthDir(this.authDir).catch((error) => {
            const msg = error instanceof Error ? error.message : 'Failed to remove auth state.';
            this.reportError('AUTH_CLEANUP_FAILED', msg);
          });
          this.onLoggedOut?.();
          return;
        }

        this.setState('closed');
        this.scheduleReconnect();
      }
    });

    sock.ev.on('messages.upsert', (event) => {
      const items = parseMessagesUpsert(event);
      for (const item of items) {
        this.dispatchInboundAsync(item.remoteJid, item.inbound);
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.shuttingDown || this.reconnectTimer) {
      return;
    }
    const delayMs = computeReconnectDelayMs(
      this.reconnectAttempt,
      this.reconnectBaseDelayMs,
      this.reconnectMaxDelayMs,
      this.random
    );
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.shuttingDown) return;
      void this.connect().catch((error) => {
        const msg = error instanceof Error ? error.message : 'Baileys reconnect failed.';
        this.reportError('RECONNECT_FAILED', msg);
        this.setState('closed');
        this.scheduleReconnect();
      });
    }, delayMs);
  }

  private dispatchInboundAsync(
    remoteJid: string,
    inbound: Parameters<WhatsAppBridge['handleInboundMessage']>[0]
  ): void {
    const task = (async () => {
      try {
        const result = await this.bridge.handleInboundMessage(inbound);
        if (result.status === 'error' && result.safeError) {
          this.reportError(result.errorCode ?? 'BRIDGE_ERROR', result.safeError);
        }
        if (result.outboundMessages.length > 0) {
          await this.sender.sendTextChunks({
            jid: remoteJid,
            chunks: result.outboundMessages,
          });
          this.logger?.({
            stage: 'outbound_sent',
            correlationId: result.correlationId ?? `msg-${inbound.messageId.slice(0, 12)}`,
            eveSessionId: result.eveSessionId,
            responseLength: result.outboundMessages.reduce((sum, c) => sum + c.length, 0),
          });
        }
      } catch (error) {
        const code = error instanceof BaileysClientError ? error.code : 'BAILEYS_DISPATCH_ERROR';
        const msg =
          error instanceof Error ? error.message : 'Unexpected error dispatching Baileys reply.';
        this.logger?.({
          stage: 'outbound_failed',
          correlationId: `msg-${inbound.messageId.slice(0, 12)}`,
          errorCode: code,
          message: sanitizeBaileysErrorText(msg),
        });
        this.reportError(code, msg);
      }
    })();

    this.inFlightDispatches.add(task);
    task.finally(() => {
      this.inFlightDispatches.delete(task);
    });
  }

  async stop(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    try {
      this.socket?.end?.(undefined);
    } catch {
      // Ignore socket close errors during shutdown
    }
    await this.waitForIdle();
    this.setState('stopped');
  }
}
