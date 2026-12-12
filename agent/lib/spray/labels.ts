/**
 * Verified Pesticide Label Reference Helper (Phase M2.1).
 *
 * IMPORTANT:
 * - CIBRC / PPQS ("Major Uses of Pesticides", https://ppqs.gov.in/divisions/cib-rc/major-uses-of-pesticides)
 *   publishes official Waiting Periods (PHI in days) in PDF tables, without a public JSON API.
 * - Product-specific rain-free dry windows (hours), REI, and max wind limits are NOT
 *   invented here; any field not explicitly verified remains `null`.
 */

import type { SprayLabelSpec } from "./types.ts";

export interface VerifiedLabelReferenceEntry {
  key: string;
  aliases: readonly string[];
  crop: string;
  productName: string;
  activeIngredient: string;
  formulation: string;
  phiDays: number;
  phiCountingConvention: "elapsed_calendar_days";
  /** Null unless explicitly verified from an official product label document. */
  requiredDryWindowHours: number | null;
  reiHours: number | null;
  maxWindSpeedKmh: number | null;
  sourceType: "cibrc_verified";
  sourceReference: string;
  publishedOrUpdatedAt: string;
}

const VERIFIED_LABEL_REFERENCES: readonly VerifiedLabelReferenceEntry[] = [
  {
    key: "tomato_chlorantraniliprole_18_5_sc",
    aliases: ["chlorantraniliprole", "coragen", "chlorantraniliprole 18.5% sc"],
    crop: "tomato",
    productName: "Chlorantraniliprole 18.5% SC",
    activeIngredient: "Chlorantraniliprole",
    formulation: "18.5% SC",
    phiDays: 3,
    phiCountingConvention: "elapsed_calendar_days",
    requiredDryWindowHours: null,
    reiHours: null,
    maxWindSpeedKmh: null,
    sourceType: "cibrc_verified",
    sourceReference:
      "PPQS / CIBRC Major Uses of Pesticides (Insecticides) — Tomato waiting period",
    publishedOrUpdatedAt: "2024-01-01",
  },
  {
    key: "tomato_mancozeb_75_wp",
    aliases: ["mancozeb", "dithane m-45", "mancozeb 75% wp"],
    crop: "tomato",
    productName: "Mancozeb 75% WP",
    activeIngredient: "Mancozeb",
    formulation: "75% WP",
    phiDays: 3,
    phiCountingConvention: "elapsed_calendar_days",
    requiredDryWindowHours: null,
    reiHours: null,
    maxWindSpeedKmh: null,
    sourceType: "cibrc_verified",
    sourceReference:
      "PPQS / CIBRC Major Uses of Pesticides (Fungicides) — Tomato waiting period",
    publishedOrUpdatedAt: "2024-01-01",
  },
];

export function lookupVerifiedLabelReference(
  crop: string,
  productQuery: string,
  retrievedAt: string,
): SprayLabelSpec | null {
  const normCrop = crop.trim().toLowerCase();
  const normProduct = productQuery.trim().toLowerCase();
  if (!normCrop || !normProduct) return null;

  const match = VERIFIED_LABEL_REFERENCES.find(
    (entry) =>
      entry.crop === normCrop &&
      (entry.productName.toLowerCase() === normProduct ||
        entry.aliases.some((a) => a === normProduct)),
  );

  if (!match) return null;

  return {
    productName: match.productName,
    activeIngredient: match.activeIngredient,
    formulation: match.formulation,
    crop: match.crop,
    phiDays: match.phiDays,
    phiCountingConvention: match.phiCountingConvention,
    requiredDryWindowHours: match.requiredDryWindowHours,
    reiHours: match.reiHours,
    maxWindSpeedKmh: match.maxWindSpeedKmh,
    sourceType: match.sourceType,
    sourceReference: match.sourceReference,
    publishedOrUpdatedAt: match.publishedOrUpdatedAt,
    retrievedAt,
  };
}
