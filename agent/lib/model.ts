import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { EveLanguageModel } from "eve";

const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434/v1";
const DEFAULT_OLLAMA_MODEL = "qwen2.5:3b";
const DEFAULT_OLLAMA_CONTEXT_TOKENS = 64_000;

const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";
const DEFAULT_GROQ_VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";
const DEFAULT_GROQ_CONTEXT_TOKENS = 131_072;

const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_OPENROUTER_MODEL = "google/gemma-4-31b-it:free";
const DEFAULT_OPENROUTER_CONTEXT_TOKENS = 262_144;

const DEFAULT_HF_BASE_URL = "https://router.huggingface.co/v1";
const DEFAULT_HF_MODEL = "Qwen/Qwen2.5-72B-Instruct";
const DEFAULT_HF_CONTEXT_TOKENS = 32_768;

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_GEMINI_CONTEXT_TOKENS = 1_000_000;

function parseHttpUrl(raw: string, label: string): string {
  const candidate = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid ${label} "${candidate}": expected a valid http(s) URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${label} "${candidate}": protocol must be http or https.`);
  }
  return candidate;
}

function parseModelId(raw: string | undefined, fallback: string): string {
  const modelId = (raw ?? fallback).trim();
  if (!modelId) {
    throw new Error("Model identifier must be non-empty.");
  }
  return modelId;
}

function parseContextWindowTokens(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid context window tokens "${raw}": expected a positive integer.`,
    );
  }
  return parsed;
}

type ProviderKind = "groq" | "openrouter" | "huggingface" | "ollama" | "gemini";

function resolveProviderKind(): ProviderKind {
  const explicit = process.env.MODEL_PROVIDER?.trim().toLowerCase();
  if (explicit === "groq") return "groq";
  if (explicit === "openrouter") return "openrouter";
  if (explicit === "huggingface" || explicit === "hf") return "huggingface";
  if (explicit === "gemini") return "gemini";
  if (explicit === "ollama") return "ollama";

  if ((process.env.GROQ_API_KEY ?? "").trim()) return "groq";
  if ((process.env.OPENROUTER_API_KEY ?? "").trim()) return "openrouter";
  if ((process.env.HF_TOKEN ?? process.env.HUGGINGFACE_API_KEY ?? "").trim()) {
    return "huggingface";
  }
  return "ollama";
}

const providerKind = resolveProviderKind();

export const ACTIVE_MODEL_ID =
  providerKind === "groq"
    ? parseModelId(process.env.GROQ_MODEL, DEFAULT_GROQ_MODEL)
    : providerKind === "openrouter"
      ? parseModelId(process.env.OPENROUTER_MODEL, DEFAULT_OPENROUTER_MODEL)
      : providerKind === "huggingface"
        ? parseModelId(process.env.HF_MODEL, DEFAULT_HF_MODEL)
        : providerKind === "gemini"
          ? parseModelId(process.env.GEMINI_MODEL, DEFAULT_GEMINI_MODEL)
          : parseModelId(process.env.OLLAMA_MODEL, DEFAULT_OLLAMA_MODEL);

export const MODEL_CONTEXT_WINDOW_TOKENS =
  providerKind === "groq"
    ? parseContextWindowTokens(
      process.env.MODEL_CONTEXT_WINDOW_TOKENS,
      DEFAULT_GROQ_CONTEXT_TOKENS,
    )
    : providerKind === "openrouter"
      ? parseContextWindowTokens(
        process.env.MODEL_CONTEXT_WINDOW_TOKENS,
        DEFAULT_OPENROUTER_CONTEXT_TOKENS,
      )
      : providerKind === "huggingface"
        ? parseContextWindowTokens(
          process.env.MODEL_CONTEXT_WINDOW_TOKENS,
          DEFAULT_HF_CONTEXT_TOKENS,
        )
        : providerKind === "gemini"
          ? parseContextWindowTokens(
            process.env.MODEL_CONTEXT_WINDOW_TOKENS,
            DEFAULT_GEMINI_CONTEXT_TOKENS,
          )
          : parseContextWindowTokens(
            process.env.OLLAMA_CONTEXT_LENGTH ??
            process.env.MODEL_CONTEXT_WINDOW_TOKENS,
            DEFAULT_OLLAMA_CONTEXT_TOKENS,
          );

export function hasImageUrlInMessages(
  messages: ReadonlyArray<Record<string, unknown>>,
): boolean {
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) {
      continue;
    }
    for (const part of msg.content) {
      if (
        part &&
        typeof part === "object" &&
        ((part as { type?: unknown }).type === "image_url" ||
          (part as { type?: unknown }).type === "image")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function prepareProviderRequestBody(
  rawBody: string,
  options: {
    stripReasoningContent?: boolean;
    visionModelId?: string;
  },
): string {
  try {
    const parsed = JSON.parse(rawBody) as {
      model?: unknown;
      messages?: Array<Record<string, unknown>>;
    };
    if (!Array.isArray(parsed.messages)) {
      return rawBody;
    }

    let modified = false;
    if (options.stripReasoningContent) {
      for (const msg of parsed.messages) {
        if (msg && typeof msg === "object" && "reasoning_content" in msg) {
          delete msg.reasoning_content;
          modified = true;
        }
      }
    }

    if (options.visionModelId && hasImageUrlInMessages(parsed.messages)) {
      parsed.model = options.visionModelId;
      modified = true;
    }

    return modified ? JSON.stringify(parsed) : rawBody;
  } catch {
    return rawBody;
  }
}

function createProviderFetch(options: {
  stripReasoningContent?: boolean;
  resolveVisionModel?: () => string | undefined;
}): typeof fetch {
  return async (url, init) => {
    if (typeof init?.body === "string") {
      const updatedBody = prepareProviderRequestBody(init.body, {
        stripReasoningContent: options.stripReasoningContent,
        visionModelId: options.resolveVisionModel?.(),
      });
      if (updatedBody !== init.body) {
        return globalThis.fetch(url, {
          ...init,
          body: updatedBody,
        });
      }
    }
    return globalThis.fetch(url, init);
  };
}

// Groq rejects `reasoning_content` on assistant messages in subsequent turns, and routes images to a vision-capable model.
const groqFetch = createProviderFetch({
  stripReasoningContent: true,
  resolveVisionModel: () =>
    process.env.GROQ_VISION_MODEL?.trim() || DEFAULT_GROQ_VISION_MODEL,
});

const openRouterFetch = createProviderFetch({
  resolveVisionModel: () => process.env.OPENROUTER_VISION_MODEL?.trim() || undefined,
});

function createAgentModel(): EveLanguageModel {
  if (providerKind === "groq") {
    const groqProvider = createOpenAICompatible({
      name: "groq",
      baseURL: parseHttpUrl(
        process.env.GROQ_BASE_URL ?? DEFAULT_GROQ_BASE_URL,
        "GROQ_BASE_URL",
      ),
      apiKey: (process.env.GROQ_API_KEY ?? "").trim(),
      fetch: groqFetch,
      includeUsage: true,
    });
    return groqProvider(ACTIVE_MODEL_ID);
  }

  if (providerKind === "openrouter") {
    const openRouterProvider = createOpenAICompatible({
      name: "openrouter",
      baseURL: parseHttpUrl(
        process.env.OPENROUTER_BASE_URL ?? DEFAULT_OPENROUTER_BASE_URL,
        "OPENROUTER_BASE_URL",
      ),
      apiKey: (process.env.OPENROUTER_API_KEY ?? "").trim(),
      fetch: openRouterFetch,
      includeUsage: true,
    });
    return openRouterProvider(ACTIVE_MODEL_ID);
  }

  if (providerKind === "huggingface") {
    const apiKey = (
      process.env.HF_TOKEN ??
      process.env.HUGGINGFACE_API_KEY ??
      ""
    ).trim();
    const hfProvider = createOpenAICompatible({
      name: "huggingface",
      baseURL: parseHttpUrl(
        process.env.HF_BASE_URL ?? DEFAULT_HF_BASE_URL,
        "HF_BASE_URL",
      ),
      apiKey,
      includeUsage: true,
    });
    return hfProvider(ACTIVE_MODEL_ID);
  }

  if (providerKind === "gemini") {
    const googleProvider = createGoogleGenerativeAI({
      apiKey:
        process.env.GOOGLE_API_KEY ??
        process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    });
    return googleProvider(ACTIVE_MODEL_ID);
  }

  const ollamaProvider = createOpenAICompatible({
    name: "ollama",
    baseURL: parseHttpUrl(
      process.env.OLLAMA_BASE_URL ?? DEFAULT_OLLAMA_BASE_URL,
      "OLLAMA_BASE_URL",
    ),
    includeUsage: true,
  });
  return ollamaProvider(ACTIVE_MODEL_ID);
}

/**
 * Active language model for Farmer Morning Advisor.
 * Priority: explicit `MODEL_PROVIDER` -> `GROQ_API_KEY` -> `OPENROUTER_API_KEY` -> `HF_TOKEN` -> local Ollama.
 */
export const agentModel: EveLanguageModel = createAgentModel();
