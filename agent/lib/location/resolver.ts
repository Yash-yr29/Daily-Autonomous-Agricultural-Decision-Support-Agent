/**
 * Stateless Farmer Location Resolver (Phase L1 / L1.1).
 *
 * Security (L1.1):
 * - Verifies HMAC-SHA256 `confirmationDigest` using `timingSafeEqual`.
 * - Enforces 15-minute candidate expiry (time-limits replay; one-time use requires stateful storage).
 * - Re-queries Open-Meteo to verify candidate ID and coordinates; fails closed on API errors.
 * - Never falls back to unverified `originalQuery` administrative strings.
 */

import type { FarmLocation } from "../weather/types.ts";
import { parseTimestampMs, validateFarmLocation, type ValidationIssue } from "../weather/validate.ts";
import {
  geocodeVillage,
  resolveLocationSigningSecret,
  verifyCandidateDigest,
  type GeocodingClientOptions,
} from "./geocoding.ts";
import {
  OPEN_METEO_GEOCODING_ATTRIBUTION,
  type ConfirmedCandidateInput,
  type GpsLocationInput,
  type LocationResolutionRequest,
  type LocationResolutionResult,
} from "./types.ts";

function resolveGpsInput(input: GpsLocationInput): LocationResolutionResult {
  const issues: ValidationIssue[] = [];
  parseTimestampMs(input.receivedAt, "gps.receivedAt", issues);
  if (issues.length > 0) {
    return {
      status: "error",
      code: "INVALID_GPS",
      userMessage: "GPS timestamp must be a valid ISO-8601 timestamp with timezone.",
    };
  }

  if (
    input.accuracyMeters !== undefined &&
    input.accuracyMeters !== null &&
    (!Number.isFinite(input.accuracyMeters) || input.accuracyMeters < 0)
  ) {
    return {
      status: "error",
      code: "INVALID_GPS",
      userMessage: "GPS accuracy must be a non-negative finite number in metres.",
    };
  }

  const candidate: FarmLocation = {
    latitude: input.latitude,
    longitude: input.longitude,
    precision: "gps",
    locationSource: input.provenance,
  };

  const validation = validateFarmLocation(candidate);
  if (!validation.ok) {
    return {
      status: "error",
      code: "INVALID_GPS",
      userMessage: "Provided GPS coordinates are invalid or out of range.",
    };
  }

  return {
    status: "resolved",
    location: validation.value,
    accuracyMeters: input.accuracyMeters ?? null,
    receivedAt: input.receivedAt,
    isPermanentFarmLocation: input.isConfirmedPermanentFarm === true,
  };
}

async function resolveConfirmedCandidate(
  input: ConfirmedCandidateInput,
  options: GeocodingClientOptions,
): Promise<LocationResolutionResult> {
  const { originalQuery, candidate } = input;
  if (
    !originalQuery.village.trim() ||
    !Number.isInteger(candidate.candidateId) ||
    !candidate.name.trim()
  ) {
    return {
      status: "error",
      code: "INVALID_CONFIRMATION",
      userMessage: "Selected village candidate is incomplete.",
    };
  }

  const secretRes = resolveLocationSigningSecret(options);
  if (!secretRes.ok) {
    return {
      status: "error",
      code: secretRes.code,
      userMessage: secretRes.userMessage,
    };
  }

  const tsIssues: ValidationIssue[] = [];
  const issuedMs = parseTimestampMs(candidate.issuedAt, "candidate.issuedAt", tsIssues);
  const expiresMs = parseTimestampMs(candidate.expiresAt, "candidate.expiresAt", tsIssues);
  if (tsIssues.length > 0 || issuedMs === null || expiresMs === null || expiresMs <= issuedMs) {
    return {
      status: "error",
      code: "INVALID_CONFIRMATION",
      userMessage: "Selected village confirmation timestamps are invalid.",
    };
  }

  if (!verifyCandidateDigest(originalQuery, candidate, secretRes.secret)) {
    return {
      status: "error",
      code: "INVALID_CONFIRMATION",
      userMessage:
        "Selected village candidate does not match the original geocoding search result.",
    };
  }

  const nowMs = (options.now ?? new Date()).getTime();
  if (nowMs > expiresMs) {
    return {
      status: "error",
      code: "INVALID_CONFIRMATION",
      userMessage: "Village confirmation has expired. Please search for your village again.",
    };
  }

  // Re-query Open-Meteo to verify candidate ID and coordinates against live/mocked provider data.
  // Fails closed if provider lookup fails or candidate no longer matches.
  const providerCheck = await geocodeVillage(originalQuery, options);
  if (!providerCheck.ok) {
    return {
      status: "error",
      code: providerCheck.code,
      userMessage: providerCheck.userMessage,
    };
  }
  if (providerCheck.status === "not_found") {
    return {
      status: "error",
      code: "INVALID_CONFIRMATION",
      userMessage: "Selected village could not be verified with the geocoding provider.",
    };
  }

  const matched = providerCheck.candidates.find(
    (c) =>
      c.candidateId === candidate.candidateId &&
      c.latitude === candidate.latitude &&
      c.longitude === candidate.longitude &&
      c.name === candidate.name,
  );
  if (!matched) {
    return {
      status: "error",
      code: "INVALID_CONFIRMATION",
      userMessage:
        "Selected village candidate did not match the geocoding provider verification.",
    };
  }

  // Map administrative fields only from verified provider metadata (never unverified query strings).
  const isIndia = matched.admin.countryCode?.toUpperCase() === "IN";
  const farmLocation: FarmLocation = {
    latitude: matched.latitude,
    longitude: matched.longitude,
    village: matched.name,
    block: isIndia ? matched.admin.admin3 : null,
    district: isIndia ? matched.admin.admin2 : null,
    state: isIndia ? matched.admin.admin1 : null,
    elevationMeters: matched.elevationMeters,
    precision: "village",
    locationSource: "open-meteo-geocoding",
  };

  const validation = validateFarmLocation(farmLocation);
  if (!validation.ok) {
    return {
      status: "error",
      code: "INVALID_CONFIRMATION",
      userMessage: "Confirmed village coordinates failed validation.",
    };
  }

  return {
    status: "resolved",
    location: validation.value,
    accuracyMeters: null,
    receivedAt: null,
    isPermanentFarmLocation: true,
    adminMetadata: matched.admin,
    attribution: OPEN_METEO_GEOCODING_ATTRIBUTION,
  };
}

export async function resolveLocation(
  request: LocationResolutionRequest,
  options: GeocodingClientOptions = {},
): Promise<LocationResolutionResult> {
  if (request.consentAction === "decline_gps") {
    return {
      status: "needs_location",
      reason: "gps_declined",
      message:
        "No problem—you do not need to share GPS. Please share your village name, district, and state.",
    };
  }

  if (
    request.consentAction === "stop_using_saved" ||
    request.consentAction === "delete_saved" ||
    request.consentAction === "change_location"
  ) {
    return {
      status: "needs_location",
      reason: "location_cleared",
      message:
        "Your previous location will not be used. Please share your new farm GPS coordinates or village, district, and state.",
    };
  }

  const input = request.input;
  if (!input) {
    return {
      status: "needs_location",
      reason: "missing",
      message:
        "Please share your farm GPS coordinates or your village, district, and state.",
    };
  }

  if (input.kind === "gps") {
    return resolveGpsInput(input);
  }

  if (input.kind === "confirmed_candidate") {
    return resolveConfirmedCandidate(input, options);
  }

  const geocodeRes = await geocodeVillage(input, options);
  if (!geocodeRes.ok) {
    return {
      status: "error",
      code: geocodeRes.code,
      userMessage: geocodeRes.userMessage,
    };
  }

  if (geocodeRes.status === "not_found") {
    return {
      status: "needs_location",
      reason: "not_found",
      message:
        "No matching village was found. Please check the spelling or provide your district and state.",
    };
  }

  // Always require explicit farmer confirmation, even when only 1 candidate is returned.
  return {
    status: "needs_confirmation",
    candidates: geocodeRes.candidates,
    originalQuery: input,
    attribution: geocodeRes.attribution,
    message:
      "Please confirm which location matches your farm (village, district, state, country).",
  };
}
