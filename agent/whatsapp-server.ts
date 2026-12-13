import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WhatsAppBridge } from './lib/whatsapp/bridge.ts';
import { GroqSpeechToTextProvider } from './lib/whatsapp/groq-stt.ts';
import type { WhatsAppLogger } from './lib/whatsapp/types.ts';
import { sanitizeBaileysErrorText } from './lib/whatsapp/baileys-client.ts';
import {
  BaileysConnectionManager,
  type BaileysConnectionConfig,
  type BaileysSafeError,
  DEFAULT_BAILEYS_AUTH_DIR,
} from './lib/whatsapp/baileys-connection.ts';
import { HttpEveSessionClient } from './lib/whatsapp/eve-client.ts';

export const DEFAULT_WHATSAPP_HOST = '127.0.0.1';
export const DEFAULT_WHATSAPP_PORT = 3001;

export interface WhatsAppServerConfig {
  host: string;
  port: number;
  eveBaseUrl: string;
  authDir: string;
}

export class WhatsAppConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WhatsAppConfigError';
  }
}

export function validateWhatsAppServerConfig(
  env: Record<string, string | undefined> = process.env
): WhatsAppServerConfig {
  const eveBaseUrl = env.EVE_BASE_URL?.trim() ?? '';
  if (!eveBaseUrl) {
    throw new WhatsAppConfigError('Missing required WhatsApp server configuration: EVE_BASE_URL.');
  }

  let parsedEveUrl: URL;
  try {
    parsedEveUrl = new URL(eveBaseUrl);
  } catch {
    throw new WhatsAppConfigError('EVE_BASE_URL must be a valid absolute http(s) URL.');
  }
  if (parsedEveUrl.protocol !== 'http:' && parsedEveUrl.protocol !== 'https:') {
    throw new WhatsAppConfigError('EVE_BASE_URL must use http:// or https://.');
  }

  const host = env.WHATSAPP_HOST?.trim() || DEFAULT_WHATSAPP_HOST;
  const rawPort = env.WHATSAPP_PORT?.trim();
  let port = DEFAULT_WHATSAPP_PORT;
  if (rawPort !== undefined && rawPort !== '') {
    const parsedPort = Number(rawPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      throw new WhatsAppConfigError('WHATSAPP_PORT must be an integer between 0 and 65535.');
    }
    port = parsedPort;
  }

  const authDir = env.WHATSAPP_AUTH_DIR?.trim() || DEFAULT_BAILEYS_AUTH_DIR;

  return {
    host,
    port,
    eveBaseUrl: eveBaseUrl.replace(/\/+$/, ''),
    authDir,
  };
}

export interface WhatsAppServerDependencies {
  fetchImpl?: typeof fetch;
  onBackgroundError?: (error: BaileysSafeError) => void;
  logger?: WhatsAppLogger;
  baileys?: Omit<BaileysConnectionConfig, 'bridge' | 'authDir' | 'onBackgroundError' | 'logger'>;
}

export interface RunningWhatsAppServer {
  server: Server;
  url: string;
  port: number;
  connection: BaileysConnectionManager;
  close(): Promise<void>;
}

export async function startWhatsAppServer(
  env: Record<string, string | undefined> = process.env,
  deps: WhatsAppServerDependencies = {}
): Promise<RunningWhatsAppServer> {
  const config = validateWhatsAppServerConfig(env);

  const eveClient = new HttpEveSessionClient({
    baseUrl: config.eveBaseUrl,
    fetchImpl: deps.fetchImpl,
  });

  const sttProvider = process.env.GROQ_API_KEY?.trim()
    ? new GroqSpeechToTextProvider()
    : undefined;
  const bridge = new WhatsAppBridge({ eveClient, sttProvider, logger: deps.logger });

  const connection = new BaileysConnectionManager({
    bridge,
    authDir: config.authDir,
    onBackgroundError: deps.onBackgroundError,
    logger: deps.logger,
    ...deps.baileys,
  });

  const server = createServer((req, res) => {
    const requestUrl = new URL(req.url ?? '/', `http://${config.host}:${config.port}`);

    if (requestUrl.pathname === '/health') {
      if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method not allowed.' }));
        return;
      }

      const connectionState = connection.getState();
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(
        JSON.stringify({
          ok: connectionState === 'open',
          status: connectionState === 'open' ? 'ready' : 'degraded',
          service: 'whatsapp-baileys-bridge',
          connectionState,
        })
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not found.' }));
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(config.port, config.host, () => {
      server.off('error', rejectReady);
      resolveReady();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const url = `http://${config.host}:${boundPort}`;

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      await connection.stop();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeIdleConnections?.();
      });
    })();
    return closing;
  };

  try {
    await connection.start();
  } catch (error) {
    await close();
    throw error;
  }

  return {
    server,
    url,
    port: boundPort,
    connection,
    close,
  };
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  startWhatsAppServer(process.env, {
    logger(event) {
      console.log(JSON.stringify(event));
    },
    onBackgroundError(err) {
      console.error(`[whatsapp-server] ${err.code}: ${err.message}`);
    },
    baileys: {
      onLoggedOut() {
        console.warn('[whatsapp-server] WhatsApp session logged out. Restart to pair via QR.');
      },
    },
  })
    .then((running) => {
      console.log(`[whatsapp-server] health endpoint listening on ${running.url}/health`);
      const shutdown = () => {
        void running.close().finally(() => {
          process.exit(0);
        });
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((error) => {
      const msg =
        error instanceof Error
          ? sanitizeBaileysErrorText(error.message)
          : 'Failed to start server.';
      console.error(`[whatsapp-server] startup failed: ${msg}`);
      process.exit(1);
    });
}
