/**
 * Phase L1 — Farmer Location Intelligence types.
 *
 * Design invariants:
 * - Stateless in L1 (no saved-profile persistence yet).
 * - GPS provenance is assigned by the trusted input/channel adapter, never by the LLM.
 * - Temporary phone GPS is never automatically treated as a permanent farm location.
 * - Open-Meteo admin1/admin2/admin3/admin4 are preserved raw without assuming fixed meanings.
 */

import type { FarmLocation } from "../weather/types.ts";

export const OPEN_METEO_GEOCODING_ATTRIBUTION =
  "Geocoding data by Open-Meteo.com (CC BY 4.0, non-commercial)" as const;

export type TrustedLocationProvenance =
  | "whatsapp_location"
  | "browser_gps"
  | "eve_tool_input"
  | "env_config"
  | "open_meteo_geocoding";

export interface GpsLocationInput {
  kind: "gps";
  latitude: number;
  longitude: number;
  /** Optional GPS horizontal accuracy in metres, if provided by the source. */
  accuracyMeters?: number | null;
  /** Assigned by the trusted channel/input adapter, never by the LLM. */
  provenance: TrustedLocationProvenance;
  /** ISO-8601 timestamp with timezone offset when the location was received. */
  receivedAt: string;
  /** Must be explicitly confirmed before a GPS fix is treated as the farm's permanent location. */
  isConfirmedPermanentFarm?: boolean;
}

export interface VillageQueryInput {
  kind: "village";
  village: string;
  block?: string;
  district?: string;
  state?: string;
  /** Optional ISO-3166-1 alpha-2 country code (e.g. "IN"). */
  countryCode?: string;
}

export interface GeocodedAdminMetadata {
  country: string | null;
  countryCode: string | null;
  admin1: string | null;
  admin2: string | null;
  admin3: string | null;
  admin4: string | null;
}

export interface GeocodedLocationCandidate {
  candidateId: number;
  name: string;
  latitude: number;
  longitude: number;
  elevationMeters: number | null;
  featureCode: string | null;
  timezone: string | null;
  admin: GeocodedAdminMetadata;
  /** Human-readable label showing village, district/admin2, state/admin1, and country. */
  displayLabel: string;
  /** ISO-8601 timestamp when this candidate confirmation token was issued. */
  issuedAt: string;
  /** ISO-8601 timestamp when this candidate confirmation token expires (15 min TTL). */
  expiresAt: string;
  /** HMAC-SHA256 signature tying this candidate to its original query, fields, and TTL. */
  confirmationDigest: string;
}

export interface ConfirmedCandidateInput {
  kind: "confirmed_candidate";
  originalQuery: VillageQueryInput;
  candidate: GeocodedLocationCandidate;
}

export type LocationInput =
  | GpsLocationInput
  | VillageQueryInput
  | ConfirmedCandidateInput;

export type LocationConsentAction =
  | "share_gps"
  | "decline_gps"
  | "confirm_village"
  | "change_location"
  | "stop_using_saved"
  | "delete_saved";

export interface LocationResolutionRequest {
  /** Future WhatsApp/channel user identifier (unused for persistence in stateless L1). */
  channelUserId?: string;
  input?: LocationInput;
  consentAction?: LocationConsentAction;
}

export type LocationErrorCode =
  | "INVALID_GPS"
  | "INVALID_INPUT"
  | "INVALID_CONFIRMATION"
  | "SIGNING_CONFIG_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "HTTP_ERROR"
  | "INVALID_JSON"
  | "API_ERROR"
  | "INVALID_RESPONSE";

export type LocationResolutionResult =
  | {
      status: "resolved";
      location: FarmLocation;
      accuracyMeters: number | null;
      receivedAt: string | null;
      isPermanentFarmLocation: boolean;
      adminMetadata?: GeocodedAdminMetadata;
      attribution?: string;
    }
  | {
      status: "needs_confirmation";
      candidates: GeocodedLocationCandidate[];
      originalQuery: VillageQueryInput;
      attribution: string;
      message: string;
    }
  | {
      status: "needs_location";
      reason:
        | "missing"
        | "gps_declined"
        | "not_found"
        | "location_cleared";
      message: string;
    }
  | {
      status: "error";
      code: LocationErrorCode;
      userMessage: string;
    };

/**
 * Future WhatsApp-compatible persistent farmer location profile schema.
 * Documented for future phases; NOT implemented or persisted in stateless L1.
 */
export interface FutureFarmerLocationProfile {
  whatsappUserId: string;
  savedFarmLocation: FarmLocation | null;
  adminMetadata: GeocodedAdminMetadata | null;
  consentStatus: "active" | "paused" | "deleted";
  updatedAt: string;
}
