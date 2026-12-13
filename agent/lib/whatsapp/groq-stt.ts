import { sanitizeErrorText } from './eve-client.ts';
import type {
  SpeechToTextProvider,
  SpeechToTextResult,
  VoiceNoteLanguage,
} from './types.ts';

const DEFAULT_GROQ_STT_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const DEFAULT_GROQ_STT_MODEL = 'whisper-large-v3-turbo';
const DEFAULT_STT_TIMEOUT_MS = 30_000;

export interface GroqSttConfig {
  apiKey?: string;
  model?: string;
  endpointUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function mapGroqLanguage(rawLanguage: unknown): VoiceNoteLanguage {
  if (typeof rawLanguage !== 'string') {
    return 'unknown';
  }
  const normalized = rawLanguage.trim().toLowerCase();
  if (normalized === 'hi' || normalized === 'hindi') return 'hi';
  if (normalized === 'mr' || normalized === 'marathi') return 'mr';
  if (normalized === 'en' || normalized === 'english') return 'en';
  return 'unknown';
}

export class GroqSpeechToTextProvider implements SpeechToTextProvider {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly endpointUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: GroqSttConfig = {}) {
    this.apiKey = (config.apiKey ?? process.env.GROQ_API_KEY ?? '').trim();
    this.model = (
      config.model ??
      process.env.GROQ_STT_MODEL ??
      DEFAULT_GROQ_STT_MODEL
    ).trim() || DEFAULT_GROQ_STT_MODEL;
    this.endpointUrl = (config.endpointUrl ?? DEFAULT_GROQ_STT_URL).trim();
    this.timeoutMs = config.timeoutMs ?? DEFAULT_STT_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async transcribe(input: {
    audioBytes: Uint8Array;
    mimeType: string;
  }): Promise<SpeechToTextResult> {
    if (!this.apiKey) {
      return {
        ok: false,
        errorCode: 'STT_MISSING_API_KEY',
        message: 'GROQ_API_KEY is not configured for voice-note transcription.',
      };
    }

    const form = new FormData();
    const copy = new Uint8Array(input.audioBytes.byteLength);
    copy.set(input.audioBytes);
    const blob = new Blob([copy], { type: input.mimeType || 'audio/ogg' });
    form.append('file', blob, 'voice-note.ogg');
    form.append('model', this.model);
    form.append('response_format', 'verbose_json');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
        },
        body: form,
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const isAbort = error instanceof Error && error.name === 'AbortError';
      return {
        ok: false,
        errorCode: isAbort ? 'STT_TIMEOUT' : 'STT_NETWORK_ERROR',
        message: isAbort
          ? 'Voice-note transcription timed out.'
          : sanitizeErrorText(error instanceof Error ? error.message : 'Network error during transcription.'),
      };
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const errorCode =
        response.status === 401 || response.status === 403
          ? 'STT_AUTH_FAILED'
          : response.status === 429
            ? 'STT_RATE_LIMITED'
            : 'STT_PROVIDER_ERROR';
      return {
        ok: false,
        errorCode,
        message: `Transcription provider returned status ${response.status}.`,
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        errorCode: 'STT_INVALID_RESPONSE',
        message: 'Transcription provider returned invalid JSON.',
      };
    }

    if (!payload || typeof payload !== 'object') {
      return {
        ok: false,
        errorCode: 'STT_INVALID_RESPONSE',
        message: 'Transcription provider returned an unexpected response.',
      };
    }

    const record = payload as { text?: unknown; language?: unknown };
    if (typeof record.text !== 'string' || record.text.trim().length === 0) {
      return {
        ok: false,
        errorCode: 'STT_EMPTY_TRANSCRIPT',
        message: 'No speech could be transcribed from the voice note.',
      };
    }

    return {
      ok: true,
      transcript: record.text,
      language: mapGroqLanguage(record.language),
    };
  }
}
