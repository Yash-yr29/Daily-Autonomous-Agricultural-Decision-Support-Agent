import { parseStrictYmdDate, type ParsedYmdDate } from "./planting-date.ts";
import type {
  CropCoefficientReference,
  CropGrowthStage,
  EstimatedCropStageResult,
  KcValueProvenance,
  ParsedPlantingDateResult,
  PlantingMethod,
  RegionalSeasonWindow,
  SeasonalValidationResult,
  SupportedIrrigationCrop,
  SupportedIrrigationState,
} from "./types.ts";

export { parseStrictYmdDate, type ParsedYmdDate };

/**
 * Normalize farmer-provided crop name to a supported irrigation crop while
 * letting callers preserve the farmer's original wording in cropRaw.
 */
export function normalizeIrrigationCrop(
  cropRaw: string | null | undefined,
): SupportedIrrigationCrop | null {
  if (!cropRaw) return null;
  const normalized = cropRaw.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!normalized) return null;

  if (normalized === "tomato" || normalized === "tamatar") return "tomato";
  if (normalized === "onion" || normalized === "pyaz" || normalized === "kanda") return "onion";
  if (normalized === "wheat" || normalized === "gehu" || normalized === "gehun") return "wheat";
  if (
    normalized === "rice" ||
    normalized === "paddy" ||
    normalized === "dhan" ||
    normalized === "rice/paddy" ||
    normalized === "rice paddy" ||
    normalized === "paddy/dhan"
  ) {
    return "rice_paddy";
  }

  return null;
}

/**
 * Normalize state name to a covered irrigation calendar state.
 */
export function normalizeIrrigationState(
  stateRaw: string | null | undefined,
): SupportedIrrigationState | null {
  if (!stateRaw) return null;
  const normalized = stateRaw.trim().toLowerCase().replace(/\s+/g, " ");
  if (normalized === "maharashtra" || normalized === "mh") return "maharashtra";
  if (normalized === "bihar" || normalized === "br") return "bihar";
  return null;
}

const MAHARASHTRA_ESTIMATED_CALENDAR_SOURCE =
  "Generalized regional agronomic calendar estimate for Maharashtra (not linked to a specific verified state extension bulletin).";
const BIHAR_ESTIMATED_CALENDAR_SOURCE =
  "Generalized regional agronomic calendar estimate for Bihar (not linked to a specific verified state extension bulletin).";

/**
 * Regional crop calendar windows for Maharashtra and Bihar.
 *
 * Multiple seasons are explicitly preserved (including Kharif / Late Kharif / Rabi
 * Onion in Maharashtra and Kharif / Boro Rice in Bihar). Seasonal validation is
 * advisory only and never automatically rejects a farmer's reported planting date.
 *
 * Because exact state extension documents are not bundled/verified here, these
 * entries are marked `estimated` rather than `verified_regional`.
 */
export const REGIONAL_CROP_CALENDARS: readonly RegionalSeasonWindow[] = [
  // ---- Maharashtra ----
  {
    state: "maharashtra",
    crop: "tomato",
    season: "kharif",
    seasonLabel: "Kharif Tomato (Maharashtra)",
    plantingMonths: [6, 7],
    plantingWindowLabel: "June–July",
    typicalCycleDays: { min: 115, max: 145 },
    provenance: "estimated",
    sourceReference: MAHARASHTRA_ESTIMATED_CALENDAR_SOURCE,
    notes: "Monsoon-onset transplanting window across major Maharashtra tomato belts.",
  },
  {
    state: "maharashtra",
    crop: "tomato",
    season: "rabi",
    seasonLabel: "Rabi Tomato (Maharashtra)",
    plantingMonths: [10, 11],
    plantingWindowLabel: "October–November",
    typicalCycleDays: { min: 120, max: 150 },
    provenance: "estimated",
    sourceReference: MAHARASHTRA_ESTIMATED_CALENDAR_SOURCE,
    notes: "Post-monsoon rabi transplanting window.",
  },
  {
    state: "maharashtra",
    crop: "tomato",
    season: "summer",
    seasonLabel: "Summer Tomato (Maharashtra)",
    plantingMonths: [1, 2],
    plantingWindowLabel: "January–February",
    typicalCycleDays: { min: 110, max: 135 },
    provenance: "estimated",
    sourceReference: MAHARASHTRA_ESTIMATED_CALENDAR_SOURCE,
    notes: "Irrigated summer/zaid planting window.",
  },
  {
    state: "maharashtra",
    crop: "onion",
    season: "kharif",
    seasonLabel: "Kharif Onion (Maharashtra)",
    plantingMonths: [6, 7, 8],
    plantingWindowLabel: "June–August",
    typicalCycleDays: { min: 100, max: 125 },
    provenance: "estimated",
    sourceReference: MAHARASHTRA_ESTIMATED_CALENDAR_SOURCE,
    notes: "Early monsoon kharif onion transplanting (e.g., Nashik/Ahmednagar).",
  },
  {
    state: "maharashtra",
    crop: "onion",
    season: "late_kharif",
    seasonLabel: "Late Kharif / Rangda Onion (Maharashtra)",
    plantingMonths: [9, 10],
    plantingWindowLabel: "September–October",
    typicalCycleDays: { min: 110, max: 130 },
    provenance: "estimated",
    sourceReference: MAHARASHTRA_ESTIMATED_CALENDAR_SOURCE,
    notes: "Rangda / late-kharif onion transplanting window.",
  },
  {
    state: "maharashtra",
    crop: "onion",
    season: "rabi",
    seasonLabel: "Rabi Onion (Maharashtra)",
    plantingMonths: [11, 12],
    plantingWindowLabel: "November–December",
    typicalCycleDays: { min: 120, max: 145 },
    provenance: "estimated",
    sourceReference: MAHARASHTRA_ESTIMATED_CALENDAR_SOURCE,
    notes: "Main storage-grade rabi onion transplanting window.",
  },
  {
    state: "maharashtra",
    crop: "wheat",
    season: "rabi",
    seasonLabel: "Rabi Wheat (Maharashtra)",
    plantingMonths: [10, 11, 12],
    plantingWindowLabel: "late October–December",
    typicalCycleDays: { min: 110, max: 135 },
    provenance: "estimated",
    sourceReference: MAHARASHTRA_ESTIMATED_CALENDAR_SOURCE,
    notes: "Irrigated rabi wheat sowing window.",
  },
  {
    state: "maharashtra",
    crop: "rice_paddy",
    season: "kharif",
    seasonLabel: "Kharif Paddy / Rice (Maharashtra)",
    plantingMonths: [6, 7],
    plantingWindowLabel: "June–July",
    typicalCycleDays: { min: 115, max: 145 },
    provenance: "estimated",
    sourceReference: MAHARASHTRA_ESTIMATED_CALENDAR_SOURCE,
    notes: "Main kharif paddy sowing/transplanting window (Konkan, Vidarbha, eastern belts).",
  },

  // ---- Bihar ----
  {
    state: "bihar",
    crop: "tomato",
    season: "rabi",
    seasonLabel: "Rabi Tomato (Bihar)",
    plantingMonths: [9, 10, 11],
    plantingWindowLabel: "September–November",
    typicalCycleDays: { min: 120, max: 145 },
    provenance: "estimated",
    sourceReference: BIHAR_ESTIMATED_CALENDAR_SOURCE,
    notes: "Main autumn/rabi tomato transplanting window in Bihar.",
  },
  {
    state: "bihar",
    crop: "tomato",
    season: "summer",
    seasonLabel: "Summer / Zaid Tomato (Bihar)",
    plantingMonths: [1, 2],
    plantingWindowLabel: "January–February",
    typicalCycleDays: { min: 110, max: 135 },
    provenance: "estimated",
    sourceReference: BIHAR_ESTIMATED_CALENDAR_SOURCE,
    notes: "Spring/summer irrigated tomato planting window.",
  },
  {
    state: "bihar",
    crop: "onion",
    season: "rabi",
    seasonLabel: "Rabi Onion (Bihar)",
    plantingMonths: [10, 11, 12],
    plantingWindowLabel: "October–December",
    typicalCycleDays: { min: 120, max: 145 },
    provenance: "estimated",
    sourceReference: BIHAR_ESTIMATED_CALENDAR_SOURCE,
    notes: "Primary rabi onion transplanting window in Bihar.",
  },
  {
    state: "bihar",
    crop: "wheat",
    season: "rabi",
    seasonLabel: "Rabi Wheat (Bihar)",
    plantingMonths: [11, 12],
    plantingWindowLabel: "November–December",
    typicalCycleDays: { min: 115, max: 145 },
    provenance: "estimated",
    sourceReference: BIHAR_ESTIMATED_CALENDAR_SOURCE,
    notes: "Timely and late-sown rabi wheat window across Bihar plains.",
  },
  {
    state: "bihar",
    crop: "rice_paddy",
    season: "kharif",
    seasonLabel: "Kharif / Aghani Paddy (Bihar)",
    plantingMonths: [5, 6, 7],
    plantingWindowLabel: "May–July",
    typicalCycleDays: { min: 120, max: 150 },
    provenance: "estimated",
    sourceReference: BIHAR_ESTIMATED_CALENDAR_SOURCE,
    notes: "Nursery sowing and kharif/aghani transplanting window.",
  },
  {
    state: "bihar",
    crop: "rice_paddy",
    season: "boro",
    seasonLabel: "Boro / Summer Paddy (Bihar)",
    plantingMonths: [11, 12, 1],
    plantingWindowLabel: "November–January",
    typicalCycleDays: { min: 130, max: 160 },
    provenance: "estimated",
    sourceReference: BIHAR_ESTIMATED_CALENDAR_SOURCE,
    notes: "Winter-planted irrigated Boro paddy grown in low-lying/irrigated Bihar tracts.",
  },
] as const;

/**
 * Advisory seasonal validation.
 *
 * - Never rejects a farmer's date automatically.
 * - Returns `calendar_unavailable` when regional calendar data is missing for the
 *   requested state or crop.
 * - Flags off-window dates as `unusual_needs_confirmation`.
 */
export function checkRegionalCropSeason(input: {
  cropRaw: string;
  stateRaw?: string | null;
  plantingDate: string;
  parsedPlantingDate?: ParsedPlantingDateResult | null;
}): SeasonalValidationResult {
  const crop = normalizeIrrigationCrop(input.cropRaw);
  const state = normalizeIrrigationState(input.stateRaw);
  const stateRaw = input.stateRaw ?? null;

  if (!crop || !state) {
    return {
      status: "calendar_unavailable",
      cropRaw: input.cropRaw,
      crop,
      stateRaw,
      state,
      plantingDate: input.plantingDate,
      plantingMonth: parseStrictYmdDate(input.plantingDate)?.month ?? null,
      matchedSeasons: [],
      availableRegionalSeasons: [],
      provenance: "unknown",
      confirmationRequired: true,
      advisoryMessage: !crop
        ? `Regional crop calendar is unavailable for "${input.cropRaw}". Supported crops are Tomato, Onion, Wheat, and Rice/Paddy.`
        : `Regional crop calendar is unavailable for ${stateRaw ?? "unspecified state"}. Supported states are Maharashtra and Bihar.`,
    };
  }

  const availableRegionalSeasons = REGIONAL_CROP_CALENDARS.filter(
    (entry) => entry.state === state && entry.crop === crop,
  );

  if (availableRegionalSeasons.length === 0) {
    return {
      status: "calendar_unavailable",
      cropRaw: input.cropRaw,
      crop,
      stateRaw,
      state,
      plantingDate: input.plantingDate,
      plantingMonth: parseStrictYmdDate(input.plantingDate)?.month ?? null,
      matchedSeasons: [],
      availableRegionalSeasons: [],
      provenance: "unknown",
      confirmationRequired: true,
      advisoryMessage: `No regional crop calendar entries are configured for ${crop} in ${state}.`,
    };
  }

  const parsedInfo = input.parsedPlantingDate;
  const candidateMonths: number[] = [];
  if (parsedInfo?.exactYmd) {
    const exactParsed = parseStrictYmdDate(parsedInfo.exactYmd);
    if (exactParsed) candidateMonths.push(exactParsed.month);
  } else if (parsedInfo?.rangeYmd) {
    const eParsed = parseStrictYmdDate(parsedInfo.rangeYmd.earliest);
    const lParsed = parseStrictYmdDate(parsedInfo.rangeYmd.latest);
    if (eParsed) candidateMonths.push(eParsed.month);
    if (lParsed && !candidateMonths.includes(lParsed.month)) {
      candidateMonths.push(lParsed.month);
    }
  } else {
    const directParsed = parseStrictYmdDate(input.plantingDate);
    if (directParsed) candidateMonths.push(directParsed.month);
  }

  if (candidateMonths.length === 0) {
    return {
      status: "unusual_needs_confirmation",
      cropRaw: input.cropRaw,
      crop,
      stateRaw,
      state,
      plantingDate: input.plantingDate,
      plantingMonth: null,
      matchedSeasons: [],
      availableRegionalSeasons,
      provenance: "farmer_reported",
      confirmationRequired: true,
      advisoryMessage: `Planting date "${input.plantingDate}" could not be resolved to a calendar month; please confirm the planting or transplanting date.`,
    };
  }

  const matchedSeasons = availableRegionalSeasons.filter((entry) =>
    candidateMonths.some((m) => entry.plantingMonths.includes(m)),
  );
  const primaryMonth = candidateMonths[0];

  if (matchedSeasons.length > 0) {
    const labels = matchedSeasons.map((s) => `${s.seasonLabel} (${s.plantingWindowLabel})`).join(" or ");
    const calendarProvenance = matchedSeasons.every((s) => s.provenance === "verified_regional")
      ? "verified_regional"
      : matchedSeasons[0].provenance;
    return {
      status: "consistent",
      cropRaw: input.cropRaw,
      crop,
      stateRaw,
      state,
      plantingDate: input.plantingDate,
      plantingMonth: primaryMonth,
      matchedSeasons,
      availableRegionalSeasons,
      provenance: calendarProvenance,
      confirmationRequired: false,
      advisoryMessage: parsedInfo?.isApproximate
        ? `Approximate planting window (${parsedInfo.rangeYmd?.earliest} to ${parsedInfo.rangeYmd?.latest}) aligns with ${labels}.`
        : `Planting date ${input.plantingDate} aligns with ${labels}.`,
    };
  }

  const expectedWindows = availableRegionalSeasons
    .map((s) => `${s.seasonLabel}: ${s.plantingWindowLabel}`)
    .join("; ");
  const fallbackProvenance = availableRegionalSeasons.every(
    (s) => s.provenance === "verified_regional",
  )
    ? "verified_regional"
    : availableRegionalSeasons[0].provenance;

  return {
    status: "unusual_needs_confirmation",
    cropRaw: input.cropRaw,
    crop,
    stateRaw,
    state,
    plantingDate: input.plantingDate,
    plantingMonth: primaryMonth,
    matchedSeasons: [],
    availableRegionalSeasons,
    provenance: fallbackProvenance,
    confirmationRequired: true,
    advisoryMessage: `Planting date ${input.plantingDate} falls outside typical windows (${expectedWindows}). Please confirm whether this is an off-season planting, nursery date, or typo.`,
  };
}

/**
 * FAO-56 reference Kc ranges and stage duration ranges.
 *
 * Stored strictly as ranges with `scientific_reference` provenance rather than
 * treating generic FAO-56 values as locally calibrated constants.
 */
export const CROP_COEFFICIENT_REFERENCES: Record<
  SupportedIrrigationCrop,
  CropCoefficientReference
> = {
  tomato: {
    crop: "tomato",
    displayName: "Tomato",
    referenceSource:
      "FAO Irrigation and Drainage Paper No. 56 (Allen et al., 1998), Chapter 6, Table 11 & Table 12 (reference ranges; not locally calibrated)",
    provenance: "scientific_reference",
    totalCycleDays: { min: 110, max: 150 },
    stages: [
      {
        stage: "initial",
        durationDays: { min: 25, max: 35 },
        kcRange: { min: 0.6, max: 0.6 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Kc ini = 0.60)",
        notes: "Establishment after transplanting or emergence.",
      },
      {
        stage: "development",
        durationDays: { min: 35, max: 45 },
        kcRange: { min: 0.6, max: 1.15 },
        kcProvenance: "fao56_interpolated_estimate",
        fao56Reference:
          "FAO-56 Chapter 6 linear transition between Table 12 Kc ini (0.60) and Kc mid (1.15); not directly tabulated",
        notes: "Vegetative canopy expansion; Kc rises linearly toward mid-season.",
      },
      {
        stage: "mid_season",
        durationDays: { min: 35, max: 45 },
        kcRange: { min: 1.15, max: 1.15 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Kc mid = 1.15)",
        notes: "Flowering and fruit bulking peak water demand.",
      },
      {
        stage: "late_season",
        durationDays: { min: 20, max: 35 },
        kcRange: { min: 0.7, max: 0.9 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Kc end = 0.70–0.90)",
        notes: "Ripening and harvest phase.",
      },
    ],
  },
  onion: {
    crop: "onion",
    displayName: "Onion (Dry)",
    referenceSource:
      "FAO Irrigation and Drainage Paper No. 56 (Allen et al., 1998), Chapter 6, Table 11 & Table 12 (dry onion; not locally calibrated)",
    provenance: "scientific_reference",
    totalCycleDays: { min: 100, max: 145 },
    stages: [
      {
        stage: "initial",
        durationDays: { min: 15, max: 20 },
        kcRange: { min: 0.7, max: 0.7 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Dry onion Kc ini = 0.70)",
        notes: "Transplant establishment / early leaf emergence.",
      },
      {
        stage: "development",
        durationDays: { min: 25, max: 35 },
        kcRange: { min: 0.7, max: 1.05 },
        kcProvenance: "fao56_interpolated_estimate",
        fao56Reference:
          "FAO-56 Chapter 6 linear transition between Table 12 Kc ini (0.70) and Kc mid (1.05); not directly tabulated",
        notes: "Leaf development prior to rapid bulb expansion.",
      },
      {
        stage: "mid_season",
        durationDays: { min: 40, max: 55 },
        kcRange: { min: 1.05, max: 1.05 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Dry onion Kc mid = 1.05)",
        notes: "Bulb development and peak water sensitivity.",
      },
      {
        stage: "late_season",
        durationDays: { min: 20, max: 35 },
        kcRange: { min: 0.75, max: 0.75 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Dry onion Kc end = 0.75)",
        notes: "Bulb maturity and neck fall.",
      },
    ],
  },
  wheat: {
    crop: "wheat",
    displayName: "Wheat",
    referenceSource:
      "FAO Irrigation and Drainage Paper No. 56 (Allen et al., 1998), Chapter 6, Table 11 & Table 12 (reference ranges; not locally calibrated)",
    provenance: "scientific_reference",
    totalCycleDays: { min: 110, max: 145 },
    stages: [
      {
        stage: "initial",
        durationDays: { min: 15, max: 25 },
        kcRange: { min: 0.3, max: 0.4 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Wheat Kc ini = 0.30–0.40)",
        notes: "Emergence and crown root initiation window.",
      },
      {
        stage: "development",
        durationDays: { min: 25, max: 35 },
        kcRange: { min: 0.3, max: 1.15 },
        kcProvenance: "fao56_interpolated_estimate",
        fao56Reference:
          "FAO-56 Chapter 6 linear transition between Table 12 Kc ini (0.30–0.40) and Kc mid (1.15); not directly tabulated",
        notes: "Tillering to jointing canopy growth.",
      },
      {
        stage: "mid_season",
        durationDays: { min: 45, max: 60 },
        kcRange: { min: 1.15, max: 1.15 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Wheat Kc mid = 1.15)",
        notes: "Heading, flowering, and milk/dough grain filling.",
      },
      {
        stage: "late_season",
        durationDays: { min: 25, max: 35 },
        kcRange: { min: 0.25, max: 0.4 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Wheat Kc end = 0.25–0.40)",
        notes: "Physiological maturity and dry-down.",
      },
    ],
  },
  rice_paddy: {
    crop: "rice_paddy",
    displayName: "Rice / Paddy",
    referenceSource:
      "FAO Irrigation and Drainage Paper No. 56 (Allen et al., 1998), Chapter 6, Table 11 & Table 12 (reference ranges; depends on flooding vs. pre-harvest drainage)",
    provenance: "scientific_reference",
    totalCycleDays: { min: 115, max: 155 },
    stages: [
      {
        stage: "initial",
        durationDays: { min: 25, max: 35 },
        kcRange: { min: 1.05, max: 1.05 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Rice Kc ini = 1.05)",
        managementNotes: "Assumes puddled/flooded nursery or paddy establishment.",
        notes: "Transplanting / early vegetative establishment.",
      },
      {
        stage: "development",
        durationDays: { min: 25, max: 35 },
        kcRange: { min: 1.05, max: 1.2 },
        kcProvenance: "fao56_interpolated_estimate",
        fao56Reference:
          "FAO-56 Chapter 6 linear transition between Table 12 Kc ini (1.05) and Kc mid (1.20); not directly tabulated",
        notes: "Active tillering and stem elongation.",
      },
      {
        stage: "mid_season",
        durationDays: { min: 35, max: 45 },
        kcRange: { min: 1.2, max: 1.2 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Rice Kc mid = 1.20)",
        managementNotes: "Assumes standing water / saturated paddy conditions.",
        notes: "Panicle initiation, flowering, and grain filling.",
      },
      {
        stage: "late_season",
        durationDays: { min: 25, max: 35 },
        kcRange: { min: 0.6, max: 0.9 },
        kcProvenance: "fao56_tabulated",
        fao56Reference: "FAO-56 Chapter 6, Table 12 (Rice Kc end = 0.60–0.90)",
        managementNotes:
          "0.90 applies when standing water is maintained into late ripening; 0.60 applies when the field is drained prior to harvest.",
        notes: "Ripening and pre-harvest drainage phase.",
      },
    ],
  },
};

export function lookupCropCoefficientReference(
  crop: SupportedIrrigationCrop,
): CropCoefficientReference {
  return CROP_COEFFICIENT_REFERENCES[crop];
}

/**
 * Estimate probable crop growth stage from planting/transplanting date and
 * evaluation date.
 *
 * Safeguard: `ageAloneDoesNotEstablishMaturity` is always `true`, and `provenance`
 * is always `"estimated"`, because variety duration, weather, and field stresses
 * shift actual crop phenology.
 */
export function estimateCropStageFromPlantingDate(input: {
  crop: SupportedIrrigationCrop;
  plantingDate: string;
  asOfDate: string;
  plantingMethod?: PlantingMethod;
}): EstimatedCropStageResult {
  const plantingMethod: PlantingMethod = input.plantingMethod ?? "not_sure";
  const parsedPlanting = parseStrictYmdDate(input.plantingDate);
  const parsedAsOf = parseStrictYmdDate(input.asOfDate);

  if (!parsedPlanting || !parsedAsOf) {
    return {
      crop: input.crop,
      plantingDate: input.plantingDate,
      plantingMethod,
      asOfDate: input.asOfDate,
      daysSincePlanting: null,
      estimatedStage: null,
      kcRange: null,
      kcProvenance: null,
      provenance: "estimated",
      ageAloneDoesNotEstablishMaturity: true,
      uncertaintyNotes: [
        "Could not estimate growth stage because plantingDate or asOfDate is not a valid YYYY-MM-DD date.",
      ],
    };
  }

  const daysSincePlanting = Math.round(
    (parsedAsOf.utcMs - parsedPlanting.utcMs) / 86_400_000,
  );

  if (daysSincePlanting < 0) {
    return {
      crop: input.crop,
      plantingDate: input.plantingDate,
      plantingMethod,
      asOfDate: input.asOfDate,
      daysSincePlanting,
      estimatedStage: null,
      kcRange: null,
      kcProvenance: null,
      provenance: "estimated",
      ageAloneDoesNotEstablishMaturity: true,
      uncertaintyNotes: [
        `Planting date (${input.plantingDate}) is ${Math.abs(daysSincePlanting)} day(s) after ${input.asOfDate}; growth stage cannot be estimated before planting.`,
      ],
    };
  }

  const reference = lookupCropCoefficientReference(input.crop);
  let cumulativeMid = 0;
  let selectedStage: CropGrowthStage = "late_season";
  let selectedRange = reference.stages[reference.stages.length - 1].kcRange;
  let selectedKcProvenance: KcValueProvenance =
    reference.stages[reference.stages.length - 1].kcProvenance;

  for (const stageRef of reference.stages) {
    const midDuration = Math.round(
      (stageRef.durationDays.min + stageRef.durationDays.max) / 2,
    );
    cumulativeMid += midDuration;
    if (daysSincePlanting <= cumulativeMid) {
      selectedStage = stageRef.stage;
      selectedRange = stageRef.kcRange;
      selectedKcProvenance = stageRef.kcProvenance;
      break;
    }
  }

  const uncertaintyNotes = [
    "Growth stage and Kc range are calendar estimates based on FAO-56 reference durations, not locally calibrated field measurements.",
    "Crop age alone does not establish confirmed growth stage or harvest maturity; variety duration, sowing vs. transplanting, and weather conditions can shift timing.",
  ];

  if (plantingMethod === "transplanting") {
    uncertaintyNotes.push(
      "Planting method is transplanting: nursery seedling age prior to transplanting is not subtracted or adjusted in this simple calendar-day estimate.",
    );
  } else if (plantingMethod === "not_sure") {
    uncertaintyNotes.push(
      "Planting method (sowing vs. transplanting) was not specified; stage timing can differ depending on whether nursery transplanting was used.",
    );
  }

  if (selectedKcProvenance === "fao56_interpolated_estimate") {
    uncertaintyNotes.push(
      "Development-stage Kc is an interpolated transition range between FAO-56 Table 12 initial and mid-season values, not a single tabulated constant.",
    );
  }

  if (daysSincePlanting > reference.totalCycleDays.max) {
    uncertaintyNotes.push(
      `Days since planting (${daysSincePlanting}) exceed typical cycle range (${reference.totalCycleDays.min}–${reference.totalCycleDays.max} days); confirm whether crop is still standing or already harvested.`,
    );
  }

  return {
    crop: input.crop,
    plantingDate: input.plantingDate,
    plantingMethod,
    asOfDate: input.asOfDate,
    daysSincePlanting,
    estimatedStage: selectedStage,
    kcRange: { ...selectedRange },
    kcProvenance: selectedKcProvenance,
    provenance: "estimated",
    ageAloneDoesNotEstablishMaturity: true,
    uncertaintyNotes,
  };
}

/**
 * Estimate crop stage from a ParsedPlantingDateResult without inventing false precision.
 *
 * - Exact & relative_days: delegates to exact YYYY-MM-DD estimation while preserving raw input.
 * - Approximate range: evaluates both endpoints; reports an approximate stage ONLY if both
 *   endpoints map to the exact same stage, otherwise returns estimatedStage: null.
 * - Unknown / ambiguous / invalid: returns estimatedStage: null.
 */
export function estimateCropStageFromParsedPlantingDate(input: {
  crop: SupportedIrrigationCrop;
  parsedDate: ParsedPlantingDateResult;
  asOfDate: string;
  plantingMethod?: PlantingMethod;
}): EstimatedCropStageResult {
  const { crop, parsedDate, asOfDate } = input;
  const plantingMethod: PlantingMethod = input.plantingMethod ?? "not_sure";

  if (parsedDate.exactYmd) {
    const exactEst = estimateCropStageFromPlantingDate({
      crop,
      plantingDate: parsedDate.exactYmd,
      asOfDate,
      plantingMethod,
    });
    return {
      ...exactEst,
      plantingDate: parsedDate.raw || parsedDate.exactYmd,
      plantingDatePrecision: parsedDate.precision,
      isApproximate: false,
      uncertaintyNotes: [...parsedDate.notes, ...exactEst.uncertaintyNotes],
    };
  }

  if (parsedDate.precision === "approximate" && parsedDate.rangeYmd) {
    const earliestEst = estimateCropStageFromPlantingDate({
      crop,
      plantingDate: parsedDate.rangeYmd.earliest,
      asOfDate,
      plantingMethod,
    });
    const latestEst = estimateCropStageFromPlantingDate({
      crop,
      plantingDate: parsedDate.rangeYmd.latest,
      asOfDate,
      plantingMethod,
    });

    if (
      earliestEst.estimatedStage &&
      latestEst.estimatedStage &&
      earliestEst.estimatedStage === latestEst.estimatedStage
    ) {
      return {
        crop,
        plantingDate: parsedDate.raw,
        plantingDatePrecision: "approximate",
        isApproximate: true,
        plantingMethod,
        asOfDate,
        daysSincePlanting: null,
        estimatedStage: earliestEst.estimatedStage,
        kcRange: earliestEst.kcRange ? { ...earliestEst.kcRange } : null,
        kcProvenance: earliestEst.kcProvenance,
        provenance: "estimated",
        ageAloneDoesNotEstablishMaturity: true,
        uncertaintyNotes: [
          ...parsedDate.notes,
          `Planting date is approximate (${parsedDate.rangeYmd.earliest} to ${parsedDate.rangeYmd.latest}); both bounds map to approximate stage '${earliestEst.estimatedStage}', not a confirmed exact age.`,
          ...earliestEst.uncertaintyNotes,
        ],
      };
    }

    return {
      crop,
      plantingDate: parsedDate.raw,
      plantingDatePrecision: "approximate",
      isApproximate: true,
      plantingMethod,
      asOfDate,
      daysSincePlanting: null,
      estimatedStage: null,
      kcRange: null,
      kcProvenance: null,
      provenance: "estimated",
      ageAloneDoesNotEstablishMaturity: true,
      uncertaintyNotes: [
        ...parsedDate.notes,
        `Approximate planting window (${parsedDate.rangeYmd.earliest} to ${parsedDate.rangeYmd.latest}) spans different possible crop stages (${earliestEst.estimatedStage ?? "unknown"} vs ${latestEst.estimatedStage ?? "unknown"}); a single stage cannot be claimed.`,
      ],
    };
  }

  return {
    crop,
    plantingDate: parsedDate.raw,
    plantingDatePrecision: parsedDate.precision,
    isApproximate: parsedDate.isApproximate,
    plantingMethod,
    asOfDate,
    daysSincePlanting: null,
    estimatedStage: null,
    kcRange: null,
    kcProvenance: null,
    provenance: "estimated",
    ageAloneDoesNotEstablishMaturity: true,
    uncertaintyNotes:
      parsedDate.notes.length > 0
        ? [...parsedDate.notes]
        : ["Planting date is unavailable or ambiguous; crop stage cannot be estimated."],
  };
}
