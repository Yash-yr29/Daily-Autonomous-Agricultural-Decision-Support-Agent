import { parseFarmerPlantingDate } from '../irrigation/planting-date.ts';
import type {
  HarvestInput,
  MaturityAssessment,
  MaturityAssessmentStatus,
  RegionalHarvestWindow,
  SupportedHarvestCrop,
  SupportedHarvestState,
} from './types.ts';

const MS_PER_DAY = 86_400_000;
const AGE_CONFLICT_THRESHOLD_DAYS = 14;

export function normalizeHarvestCrop(
  cropRaw: string | null | undefined
): SupportedHarvestCrop | null {
  if (!cropRaw) return null;
  const normalized = cropRaw.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!normalized) return null;

  if (normalized === 'tomato' || normalized === 'tamatar') return 'tomato';
  if (normalized === 'onion' || normalized === 'pyaz' || normalized === 'kanda') return 'onion';
  if (normalized === 'wheat' || normalized === 'gehu' || normalized === 'gehun') return 'wheat';
  if (normalized === 'rice' || normalized === 'chawal') return 'rice';
  if (normalized === 'paddy' || normalized === 'dhan') return 'paddy';

  return null;
}

export function normalizeHarvestState(
  stateRaw: string | null | undefined
): SupportedHarvestState | null {
  if (!stateRaw) return null;
  const normalized = stateRaw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (normalized === 'maharashtra' || normalized === 'mh') return 'maharashtra';
  if (normalized === 'bihar' || normalized === 'br') return 'bihar';
  return null;
}

/**
 * `rice` represents milled/harvested grain context; clarify before giving
 * standing-field harvest advice.
 */
export function requiresPaddyClarification(crop: SupportedHarvestCrop | null): boolean {
  return crop === 'rice';
}

const MAHARASHTRA_ESTIMATED_SOURCE =
  'Generalized regional agronomic harvest estimate for Maharashtra (not linked to a specific verified state extension bulletin).';
const BIHAR_ESTIMATED_SOURCE =
  'Generalized regional agronomic harvest estimate for Bihar (not linked to a specific verified state extension bulletin).';

export const REGIONAL_HARVEST_CALENDARS: readonly RegionalHarvestWindow[] = [
  // ---- Maharashtra ----
  {
    state: 'maharashtra',
    crop: 'tomato',
    season: 'kharif',
    seasonLabel: 'Kharif Tomato (Maharashtra)',
    harvestMonths: [9, 10, 11],
    harvestWindowLabel: 'September–November',
    expectedDurationDays: { min: 115, max: 145 },
    durationBasis: 'days_after_transplanting',
    maturityIndicators: [
      'Fruits reach breaker, pink, or red stage depending on market distance.',
      'Fruits feel firm when gently pressed.',
    ],
    regionalExceptions: [
      'Multiple pickings occur over several weeks rather than a single harvest.',
    ],
    provenance: 'estimated',
    sourceReference: MAHARASHTRA_ESTIMATED_SOURCE,
    confidence: 'low',
    confidenceRationale: 'Generalized estimate; exact picking window varies by hybrid/variety and elevation.',
  },
  {
    state: 'maharashtra',
    crop: 'tomato',
    season: 'rabi',
    seasonLabel: 'Rabi Tomato (Maharashtra)',
    harvestMonths: [1, 2, 3],
    harvestWindowLabel: 'January–March',
    expectedDurationDays: { min: 120, max: 150 },
    durationBasis: 'days_after_transplanting',
    maturityIndicators: [
      'Fruits reach breaker, pink, or red stage depending on transport time.',
      'Skin is smooth and firm without soft spots.',
    ],
    regionalExceptions: [
      'Cooler winter nights can extend fruit-ripening duration.',
    ],
    provenance: 'estimated',
    sourceReference: MAHARASHTRA_ESTIMATED_SOURCE,
    confidence: 'low',
    confidenceRationale: 'Generalized estimate; unverified against district-level MPKV bulletins.',
  },
  {
    state: 'maharashtra',
    crop: 'onion',
    season: 'kharif',
    seasonLabel: 'Kharif Onion (Maharashtra)',
    harvestMonths: [10, 11, 12],
    harvestWindowLabel: 'October–December',
    expectedDurationDays: { min: 100, max: 120 },
    durationBasis: 'days_after_transplanting',
    maturityIndicators: [
      '50% or more of green tops/necks naturally fall over (neck fall).',
      'Outer bulb scales dry and tighten.',
    ],
    regionalExceptions: [
      'Kharif onion has shorter shelf life and is often marketed promptly after curing.',
    ],
    provenance: 'estimated',
    sourceReference: MAHARASHTRA_ESTIMATED_SOURCE,
    confidence: 'medium',
    confidenceRationale: 'Neck-fall indicator is standard, though exact month varies across Nashik/Pune/Ahmednagar.',
  },
  {
    state: 'maharashtra',
    crop: 'onion',
    season: 'rabi',
    seasonLabel: 'Rabi Onion (Maharashtra)',
    harvestMonths: [3, 4, 5],
    harvestWindowLabel: 'March–May',
    expectedDurationDays: { min: 110, max: 135 },
    durationBasis: 'days_after_transplanting',
    maturityIndicators: [
      '50–75% of tops fall over and begin yellowing.',
      'Neck narrows and outer scales turn dry.',
    ],
    regionalExceptions: [
      'Requires dry weather for field curing before storage.',
    ],
    provenance: 'estimated',
    sourceReference: MAHARASHTRA_ESTIMATED_SOURCE,
    confidence: 'medium',
    confidenceRationale: 'Standard rabi harvest window estimate; curing duration depends on local humidity.',
  },
  {
    state: 'maharashtra',
    crop: 'wheat',
    season: 'rabi',
    seasonLabel: 'Rabi Wheat (Maharashtra)',
    harvestMonths: [2, 3, 4],
    harvestWindowLabel: 'February–April',
    expectedDurationDays: { min: 110, max: 130 },
    durationBasis: 'days_after_sowing',
    maturityIndicators: [
      'Straw and earheads turn golden-yellow.',
      'Grains feel hard when pressed between fingers and do not dent easily.',
    ],
    regionalExceptions: [
      'Rainfed wheat may mature earlier than irrigated wheat.',
    ],
    provenance: 'estimated',
    sourceReference: MAHARASHTRA_ESTIMATED_SOURCE,
    confidence: 'medium',
    confidenceRationale: 'Generalized rabi window; exact harvest depends on sowing date and irrigation.',
  },
  {
    state: 'maharashtra',
    crop: 'paddy',
    season: 'kharif',
    seasonLabel: 'Kharif Paddy / Dhan (Maharashtra)',
    harvestMonths: [10, 11],
    harvestWindowLabel: 'October–November',
    expectedDurationDays: { min: 115, max: 145 },
    durationBasis: 'days_after_transplanting',
    maturityIndicators: [
      '80–85% or more of panicles turn golden/straw-colored.',
      'Lower grains on the panicle feel firm and are no longer milky.',
    ],
    regionalExceptions: [
      'Konkan and Vidarbha varieties differ in duration (early vs late).',
    ],
    provenance: 'estimated',
    sourceReference: MAHARASHTRA_ESTIMATED_SOURCE,
    confidence: 'low',
    confidenceRationale: 'Generalized estimate; duration varies widely between short- and long-duration paddy.',
  },

  // ---- Bihar ----
  {
    state: 'bihar',
    crop: 'tomato',
    season: 'rabi',
    seasonLabel: 'Rabi Tomato (Bihar)',
    harvestMonths: [1, 2, 3, 4],
    harvestWindowLabel: 'January–April',
    expectedDurationDays: { min: 115, max: 145 },
    durationBasis: 'days_after_transplanting',
    maturityIndicators: [
      'Fruits reach breaker, pink, or red stage depending on market distance.',
      'Fruits are firm and free of cracks.',
    ],
    regionalExceptions: [
      'Extended winter fog can delay fruit colouring.',
    ],
    provenance: 'estimated',
    sourceReference: BIHAR_ESTIMATED_SOURCE,
    confidence: 'low',
    confidenceRationale: 'Generalized estimate; unverified against BAU/RPCAU extension bulletins.',
  },
  {
    state: 'bihar',
    crop: 'onion',
    season: 'rabi',
    seasonLabel: 'Rabi Onion (Bihar)',
    harvestMonths: [4, 5],
    harvestWindowLabel: 'April–May',
    expectedDurationDays: { min: 110, max: 135 },
    durationBasis: 'days_after_transplanting',
    maturityIndicators: [
      '50–75% of tops fall over at the neck and begin drying.',
      'Outer bulb scales dry and tighten.',
    ],
    regionalExceptions: [
      'Pre-monsoon showers in May can disrupt field curing.',
    ],
    provenance: 'estimated',
    sourceReference: BIHAR_ESTIMATED_SOURCE,
    confidence: 'medium',
    confidenceRationale: 'Standard rabi estimate; exact timing depends on transplanting date.',
  },
  {
    state: 'bihar',
    crop: 'wheat',
    season: 'rabi',
    seasonLabel: 'Rabi Wheat (Bihar)',
    harvestMonths: [3, 4],
    harvestWindowLabel: 'March–April',
    expectedDurationDays: { min: 115, max: 140 },
    durationBasis: 'days_after_sowing',
    maturityIndicators: [
      'Leaves, stems, and spikes turn golden-yellow.',
      'Grains are hard and dry when pressed.',
    ],
    regionalExceptions: [
      'Late-sown wheat (December) often harvests in mid-to-late April.',
    ],
    provenance: 'estimated',
    sourceReference: BIHAR_ESTIMATED_SOURCE,
    confidence: 'medium',
    confidenceRationale: 'Generalized rabi window; late-sown vs timely-sown wheat differs by 2–3 weeks.',
  },
  {
    state: 'bihar',
    crop: 'paddy',
    season: 'kharif',
    seasonLabel: 'Kharif Paddy / Dhan (Bihar)',
    harvestMonths: [10, 11, 12],
    harvestWindowLabel: 'October–December',
    expectedDurationDays: { min: 120, max: 150 },
    durationBasis: 'days_after_transplanting',
    maturityIndicators: [
      '80–85% of panicles turn golden-yellow.',
      'Grains at the base of the panicle are firm, not milky.',
    ],
    regionalExceptions: [
      'Lowland long-duration varieties may extend into December.',
    ],
    provenance: 'estimated',
    sourceReference: BIHAR_ESTIMATED_SOURCE,
    confidence: 'low',
    confidenceRationale: 'Generalized estimate; upland, medium, and lowland paddy durations differ.',
  },
  {
    state: 'bihar',
    crop: 'paddy',
    season: 'boro',
    seasonLabel: 'Boro / Summer Paddy (Bihar)',
    harvestMonths: [4, 5],
    harvestWindowLabel: 'April–May',
    maturityIndicators: [
      '80–85% of panicles turn golden-yellow.',
      'Grains feel firm when pressed.',
    ],
    regionalExceptions: [
      'Cold winter temperatures can extend nursery and vegetative duration.',
    ],
    provenance: 'estimated',
    sourceReference: BIHAR_ESTIMATED_SOURCE,
    confidence: 'low',
    confidenceRationale: 'Generalized estimate; duration omitted because winter cold causes wide variation.',
  },
];

export function findHarvestCalendars(
  state: SupportedHarvestState | null,
  crop: SupportedHarvestCrop | null
): RegionalHarvestWindow[] {
  if (!state || !crop || crop === 'rice') {
    return [];
  }
  return REGIONAL_HARVEST_CALENDARS.filter(
    (entry) => entry.state === state && entry.crop === crop
  );
}

export function checkSeasonalPlausibility(
  cropRaw: string | null | undefined,
  stateRaw: string | null | undefined,
  asOfDate: Date
): import('./types.ts').SeasonalPlausibilityResult {
  const crop = normalizeHarvestCrop(cropRaw);
  const state = normalizeHarvestState(stateRaw);
  if (!crop || !state || crop === 'rice') {
    return {
      status: 'unknown',
      matchedWindows: [],
      note: 'Regional harvest calendar cannot establish seasonal plausibility for this crop or state.',
      provenance: 'estimated',
      confidence: 'low',
    };
  }
  const windows = findHarvestCalendars(state, crop);
  if (windows.length === 0) {
    return {
      status: 'unknown',
      matchedWindows: [],
      note: 'No regional harvest calendar windows are available for this crop and state.',
      provenance: 'estimated',
      confidence: 'low',
    };
  }

  const month = Number(
    asOfDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(5, 7)
  );
  const matching = windows.filter((w) => w.harvestMonths?.includes(month) ?? false);
  if (matching.length > 0) {
    return {
      status: 'plausible',
      matchedWindows: matching,
      note: `Current month falls within typical regional harvest window(s) (${matching.map((m) => m.harvestWindowLabel).join(', ')}); actual field maturity still requires farmer confirmation.`,
      provenance: 'estimated',
      confidence: 'medium',
    };
  }

  return {
    status: 'outside_typical_window',
    matchedWindows: windows,
    note: `Current month is outside typical regional harvest windows (${windows.map((w) => `${w.seasonLabel}: ${w.harvestWindowLabel}`).join('; ')}); please verify sowing/transplanting date and field maturity.`,
    provenance: 'estimated',
    confidence: 'low',
  };
}

function diffDaysYmd(fromYmd: string, toDate: Date): number | null {
  const fromMs = Date.parse(`${fromYmd}T00:00:00Z`);
  if (!Number.isFinite(fromMs)) return null;
  const toYmd = toDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const toMs = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(toMs)) return null;
  return Math.floor((toMs - fromMs) / MS_PER_DAY);
}

export function evaluateMaturityEvidence(input: HarvestInput): MaturityAssessment {
  const asOfDate = input.asOfDate ?? new Date();
  const crop = normalizeHarvestCrop(input.crop);
  const state = normalizeHarvestState(input.state);
  const matchedSeasons = findHarvestCalendars(state, crop);
  const seasonalPlausibility = checkSeasonalPlausibility(input.crop, input.state, asOfDate);

  const asOfYmd = asOfDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const parsedSowingDate = input.sowingDate
    ? parseFarmerPlantingDate(input.sowingDate, asOfYmd)
    : null;

  const rawSowingDerivedAgeDays =
    parsedSowingDate?.exactYmd !== null && parsedSowingDate?.exactYmd !== undefined
      ? diffDaysYmd(parsedSowingDate.exactYmd, asOfDate)
      : null;

  const futureSowingDateDetected =
    rawSowingDerivedAgeDays !== null && rawSowingDerivedAgeDays < 0;
  const sowingDerivedAgeDays = futureSowingDateDetected ? null : rawSowingDerivedAgeDays;
  const sowingDateClarificationNeeded =
    futureSowingDateDetected ||
    parsedSowingDate?.precision === 'ambiguous' ||
    parsedSowingDate?.precision === 'invalid';

  const farmerReportedAgeDays =
    typeof input.approximateAgeDays === 'number' &&
    Number.isFinite(input.approximateAgeDays) &&
    input.approximateAgeDays >= 0
      ? Math.floor(input.approximateAgeDays)
      : null;

  let ageConflictDetected = false;
  let ageConflictNote: string | null = null;
  if (
    sowingDerivedAgeDays !== null &&
    farmerReportedAgeDays !== null &&
    Math.abs(sowingDerivedAgeDays - farmerReportedAgeDays) > AGE_CONFLICT_THRESHOLD_DAYS
  ) {
    ageConflictDetected = true;
    ageConflictNote =
      `Sowing date implies ~${sowingDerivedAgeDays} days, which conflicts with farmer-reported age (~${farmerReportedAgeDays} days). Both values are preserved.`;
  }

  const farmerReportedStatus = input.farmerMaturityStatus ?? null;
  const farmerObservations = input.maturityObservations?.trim() || null;

  const minCycleDays = matchedSeasons.reduce<number | null>((acc, s) => {
    if (!s.expectedDurationDays) return acc;
    return acc === null ? s.expectedDurationDays.min : Math.min(acc, s.expectedDurationDays.min);
  }, null);

  let maturityConflictDetected = false;
  let maturityConflictNote: string | null = null;
  const effectiveAgeForConflictCheck = sowingDerivedAgeDays ?? farmerReportedAgeDays;

  if (
    farmerReportedStatus === 'ready' &&
    minCycleDays !== null &&
    effectiveAgeForConflictCheck !== null &&
    effectiveAgeForConflictCheck < Math.floor(minCycleDays * 0.65)
  ) {
    maturityConflictDetected = true;
    maturityConflictNote =
      `Farmer reported crop as ready, but estimated crop age (${effectiveAgeForConflictCheck} days) is well below the typical minimum cycle (${minCycleDays} days).`;
  }

  let status: MaturityAssessmentStatus = 'unconfirmed';
  if (maturityConflictDetected || ageConflictDetected || futureSowingDateDetected) {
    status = 'conflicting_evidence';
  } else if (sowingDateClarificationNeeded) {
    status = 'unconfirmed';
  } else if (farmerReportedStatus === 'ready') {
    status = 'farmer_reported_ready';
  } else if (farmerReportedStatus === 'approaching') {
    status = 'farmer_reported_approaching';
  } else if (farmerReportedStatus === 'not_ready') {
    status = 'farmer_reported_not_ready';
  } else if (sowingDerivedAgeDays !== null || farmerReportedAgeDays !== null) {
    status = 'age_estimated_window';
  }

  const notes: string[] = [
    'Calendar windows and crop age are estimates only and do not establish biological maturity.',
  ];
  if (futureSowingDateDetected && parsedSowingDate?.exactYmd) {
    notes.push(
      `Supplied sowing date (${parsedSowingDate.exactYmd}) is in the future relative to ${asOfYmd}; negative crop age is rejected.`,
    );
  } else if (sowingDateClarificationNeeded) {
    notes.push(
      'Supplied sowing date is ambiguous or invalid and requires farmer clarification.',
    );
  }
  if (matchedSeasons.length > 0) {
    notes.push(
      `Matched ${matchedSeasons.length} estimated regional harvest window(s) for ${state}/${crop}.`
    );
  }

  return {
    status,
    farmerReportedStatus,
    farmerObservations,
    parsedSowingDate,
    sowingDerivedAgeDays,
    farmerReportedAgeDays,
    futureSowingDateDetected,
    sowingDateClarificationNeeded,
    ageConflictDetected,
    ageConflictNote,
    maturityConflictDetected,
    maturityConflictNote,
    matchedSeasons,
    seasonalPlausibility,
    notes,
  };
}
