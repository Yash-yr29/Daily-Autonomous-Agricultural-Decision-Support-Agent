/**
 * Open-Meteo Geocoding API client (Phase L1 / L1.1).
 *
 * Official endpoint: https://geocoding-api.open-meteo.com/v1/search
 * Licence: CC BY 4.0, non-commercial use (<10k/day, <5k/hr, <600/min) with attribution.
 *
 * Security (L1.1):
 * - Signs returned candidates with HMAC-SHA256 (`LOCATION_SIGNING_SECRET`), 15-minute TTL.
 * - Production (`NODE_ENV=production`) fails closed if `LOCATION_SIGNING_SECRET` is missing or <32 chars.
 * - Never silently selects a candidate—always returns candidates for explicit farmer confirmation.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  OPEN_METEO_GEOCODING_ATTRIBUTION,
  type GeocodedAdminMetadata,
  type GeocodedLocationCandidate,
  type LocationErrorCode,
  type VillageQueryInput,
} from "./types.ts";

const GEOCODING_ENDPOINT = "https://geocoding-api.open-meteo.com/v1/search";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_COUNT = 10;
export const CANDIDATE_TTL_MS = 15 * 60_000;
export const MIN_SIGNING_SECRET_LENGTH = 32;

// Ephemeral per-process dev secret used ONLY when NODE_ENV !== "production" and env var is unset.
const DEV_EPHEMERAL_SECRET = randomBytes(32).toString("hex");

export interface GeocodingClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: Date;
  signingSecret?: string;
  env?: Record<string, string | undefined>;
}

export type GeocodingResult =
  | {
      ok: true;
      status: "candidates";
      candidates: GeocodedLocationCandidate[];
      attribution: string;
    }
  | {
      ok: true;
      status: "not_found";
      attribution: string;
    }
  | {
      ok: false;
      code: LocationErrorCode;
      userMessage: string;
    };

const GeocodingErrorBodySchema = z.object({
  error: z.literal(true),
  reason: z.string().optional(),
});

const GeocodingItemSchema = z.object({
  id: z.number().finite().int(),
  name: z.string().min(1),
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
  elevation: z.number().finite().optional(),
  feature_code: z.string().optional(),
  country_code: z.string().optional(),
  country: z.string().optional(),
  admin1: z.string().optional(),
  admin2: z.string().optional(),
  admin3: z.string().optional(),
  admin4: z.string().optional(),
  timezone: z.string().optional(),
});

const GeocodingResponseSchema = z.object({
  results: z.array(GeocodingItemSchema).optional(),
});

/**
 * Resolves the HMAC signing secret.
 * Production requires `LOCATION_SIGNING_SECRET` (>= 32 chars) and fails closed otherwise.
 */
export function resolveLocationSigningSecret(
  options: Pick<GeocodingClientOptions, "signingSecret" | "env"> = {},
): { ok: true; secret: string } | { ok: false; code: "SIGNING_CONFIG_ERROR"; userMessage: string } {
  const env = options.env ?? process.env;
  const isProd = env.NODE_ENV === "production";
  const raw = (options.signingSecret ?? env.LOCATION_SIGNING_SECRET ?? "").trim();

  if (raw.length > 0) {
    if (raw.length < MIN_SIGNING_SECRET_LENGTH) {
      return {
        ok: false,
        code: "SIGNING_CONFIG_ERROR",
        userMessage: "Location confirmation signing configuration is invalid.",
      };
    }
    return { ok: true, secret: raw };
  }

  if (isProd) {
    return {
      ok: false,
      code: "SIGNING_CONFIG_ERROR",
      userMessage: "Location confirmation signing is not configured.",
    };
  }

  return { ok: true, secret: DEV_EPHEMERAL_SECRET };
}

export function normalizeQueryKey(query: VillageQueryInput): string {
  return JSON.stringify({
    village: query.village.trim().toLowerCase(),
    block: query.block?.trim().toLowerCase() ?? "",
    district: query.district?.trim().toLowerCase() ?? "",
    state: query.state?.trim().toLowerCase() ?? "",
    countryCode: query.countryCode?.trim().toUpperCase() ?? "",
  });
}

export function computeCandidateDigest(
  query: VillageQueryInput,
  candidate: Omit<GeocodedLocationCandidate, "confirmationDigest">,
  secret: string,
): string {
  const payload = JSON.stringify({
    queryKey: normalizeQueryKey(query),
    candidateId: candidate.candidateId,
    name: candidate.name,
    latitude: candidate.latitude,
    longitude: candidate.longitude,
    elevationMeters: candidate.elevationMeters,
    featureCode: candidate.featureCode,
    timezone: candidate.timezone,
    admin: candidate.admin,
    displayLabel: candidate.displayLabel,
    issuedAt: candidate.issuedAt,
    expiresAt: candidate.expiresAt,
  });
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function verifyCandidateDigest(
  query: VillageQueryInput,
  candidate: GeocodedLocationCandidate,
  secret: string,
): boolean {
  if (!/^[0-9a-f]{64}$/i.test(candidate.confirmationDigest)) {
    return false;
  }
  const { confirmationDigest, ...unsigned } = candidate;
  const expectedHex = computeCandidateDigest(query, unsigned, secret);
  const actualBuf = Buffer.from(confirmationDigest.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

function formatCandidateDisplayLabel(
  name: string,
  admin: GeocodedAdminMetadata,
): string {
  const parts = [name, admin.admin2, admin.admin1, admin.country].filter(
    (part): part is string => Boolean(part && part.trim().length > 0),
  );
  return parts.join(", ");
}

function scoreCandidateMatch(
  item: GeocodedLocationCandidate,
  query: VillageQueryInput,
): number {
  let score = 0;
  const adminValues = [
    item.admin.admin1,
    item.admin.admin2,
    item.admin.admin3,
    item.admin.admin4,
  ]
    .filter((v): v is string => Boolean(v))
    .map((v) => v.toLowerCase());

  if (query.district?.trim()) {
    const d = query.district.trim().toLowerCase();
    if (adminValues.some((v) => v.includes(d) || d.includes(v))) score += 2;
  }
  if (query.state?.trim()) {
    const s = query.state.trim().toLowerCase();
    if (adminValues.some((v) => v.includes(s) || s.includes(v))) score += 2;
  }
  if (query.block?.trim()) {
    const b = query.block.trim().toLowerCase();
    if (adminValues.some((v) => v.includes(b) || b.includes(v))) score += 1;
  }
  return score;
}

export async function geocodeVillage(
  query: VillageQueryInput,
  options: GeocodingClientOptions = {},
): Promise<GeocodingResult> {
  const village = query.village.trim();
  if (!village) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      userMessage: "Village name is required for location lookup.",
    };
  }

  const secretRes = resolveLocationSigningSecret(options);
  if (!secretRes.ok) {
    return secretRes;
  }

  const params = new URLSearchParams({
    name: village,
    count: String(DEFAULT_COUNT),
    language: "en",
    format: "json",
  });
  if (query.countryCode?.trim()) {
    params.set("countryCode", query.countryCode.trim().toUpperCase());
  }

  const url = `${GEOCODING_ENDPOINT}?${params.toString()}`;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const nowMs = (options.now ?? new Date()).getTime();
  const issuedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + CANDIDATE_TTL_MS).toISOString();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const isAbort =
      (err instanceof Error && err.name === "AbortError") ||
      controller.signal.aborted;
    return {
      ok: false,
      code: isAbort ? "TIMEOUT" : "NETWORK_ERROR",
      userMessage: isAbort
        ? "Location lookup timed out."
        : "Unable to reach the location lookup service.",
    };
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    return {
      ok: false,
      code: "HTTP_ERROR",
      userMessage: "Location lookup service returned an unsuccessful response.",
    };
  }

  let rawJson: unknown;
  try {
    rawJson = await response.json();
  } catch {
    return {
      ok: false,
      code: "INVALID_JSON",
      userMessage: "Location lookup service returned unreadable data.",
    };
  }

  const apiError = GeocodingErrorBodySchema.safeParse(rawJson);
  if (apiError.success) {
    return {
      ok: false,
      code: "API_ERROR",
      userMessage: "Location lookup request was rejected by the geocoding service.",
    };
  }

  const parsed = GeocodingResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_RESPONSE",
      userMessage: "Location lookup service returned an unexpected response.",
    };
  }

  const items = parsed.data.results ?? [];
  if (items.length === 0) {
    return {
      ok: true,
      status: "not_found",
      attribution: OPEN_METEO_GEOCODING_ATTRIBUTION,
    };
  }

  const candidates: GeocodedLocationCandidate[] = items.map((item) => {
    const admin: GeocodedAdminMetadata = {
      country: item.country ?? null,
      countryCode: item.country_code ?? null,
      admin1: item.admin1 ?? null,
      admin2: item.admin2 ?? null,
      admin3: item.admin3 ?? null,
      admin4: item.admin4 ?? null,
    };
    const unsigned: Omit<GeocodedLocationCandidate, "confirmationDigest"> = {
      candidateId: item.id,
      name: item.name,
      latitude: item.latitude,
      longitude: item.longitude,
      elevationMeters: item.elevation ?? null,
      featureCode: item.feature_code ?? null,
      timezone: item.timezone ?? null,
      admin,
      displayLabel: formatCandidateDisplayLabel(item.name, admin),
      issuedAt,
      expiresAt,
    };
    return {
      ...unsigned,
      confirmationDigest: computeCandidateDigest(query, unsigned, secretRes.secret),
    };
  });

  // Rank candidates matching district/state/block higher, but never auto-select.
  candidates.sort(
    (a, b) => scoreCandidateMatch(b, query) - scoreCandidateMatch(a, query),
  );

  return {
    ok: true,
    status: "candidates",
    candidates,
    attribution: OPEN_METEO_GEOCODING_ATTRIBUTION,
  };
}
