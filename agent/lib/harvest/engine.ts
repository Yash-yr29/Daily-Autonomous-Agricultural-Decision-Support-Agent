import type { NormalizedWeatherBundle } from '../weather/types.ts';
import {
  evaluateMaturityEvidence,
  normalizeHarvestCrop,
  normalizeHarvestState,
  requiresPaddyClarification,
} from './harvest-calendar.ts';
import type {
  HarvestConfidence,
  HarvestDecisionResult,
  HarvestInput,
  HarvestOperationType,
  HarvestOutcome,
  OperationWeatherAssessment,
  OperationWeatherCapabilities,
  SupportedHarvestCrop,
} from './types.ts';

export interface HarvestEngineInput extends HarvestInput {
  weather?: NormalizedWeatherBundle | null;
  isConfirmedFarmLocation?: boolean;
  requestedOperation?: HarvestOperationType;
}

const CAPABILITIES: OperationWeatherCapabilities = {
  canAssessGrainMoisture: false,
  canAssessSoilTrafficability: false,
  canGuaranteeDrying: false,
};

function operationsForCrop(
  crop: Exclude<SupportedHarvestCrop, 'rice'>,
  requested?: HarvestOperationType
): HarvestOperationType[] {
  if (requested) return [requested];
  switch (crop) {
    case 'wheat':
    case 'paddy':
      return ['harvesting', 'threshing', 'drying', 'storage'];
    case 'onion':
      return ['harvesting', 'onion_curing', 'drying', 'storage'];
    case 'tomato':
      return ['harvesting', 'storage'];
  }
}

function hasUsableWeather(weather: NormalizedWeatherBundle | null | undefined): boolean {
  if (!weather) return false;
  if (weather.quality.status === 'insufficient') return false;
  if (!weather.observation && !weather.forecast) return false;

  const obsFresh = weather.observation?.source.freshness ?? 'unknown';
  const fcFresh = weather.forecast?.source.freshness ?? 'unknown';

  if (obsFresh === 'stale' && fcFresh === 'stale') return false;
  if (!weather.forecast && obsFresh !== 'fresh') return false;
  if (weather.forecast && fcFresh === 'stale') return false;

  return true;
}

function maxNullable(values: Array<number | null | undefined>): number | null {
  let max: number | null = null;
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      max = max === null ? val : Math.max(max, val);
    }
  }
  return max;
}

function assessOperations(
  crop: Exclude<SupportedHarvestCrop, 'rice'>,
  weather: NormalizedWeatherBundle,
  requested?: HarvestOperationType
): {
  assessments: OperationWeatherAssessment[];
  isRainingNow: boolean;
  hasActiveWarning: boolean;
  hasForecastRainAmount: boolean;
  maxRainProbabilityPct: number | null;
  hourlyCoverageStatus: 'complete' | 'partial' | 'missing';
  maxWindSpeedKmh: number | null;
  maxWindGustKmh: number | null;
} {
  const isRainingNow =
    weather.observation?.rainfallMm !== null &&
    weather.observation?.rainfallMm !== undefined &&
    weather.observation.rainfallMm > 0;

  const hasActiveWarning = weather.warnings.length > 0;

  const hourly = weather.forecast?.hourly24h ?? [];
  const validPrecipPoints = hourly.filter((pt) => pt.precipitationMm !== null);
  const validProbPoints = hourly.filter((pt) => pt.precipitationProbabilityPct !== null);

  let hourlyCoverageStatus: 'complete' | 'partial' | 'missing' = 'missing';
  if (hourly.length > 0 && validPrecipPoints.length === hourly.length) {
    hourlyCoverageStatus = 'complete';
  } else if (validPrecipPoints.length > 0) {
    hourlyCoverageStatus = 'partial';
  }

  const rainAmountHours = validPrecipPoints.filter((pt) => (pt.precipitationMm ?? 0) > 0);
  const hasForecastRainAmount = rainAmountHours.length > 0;
  const maxRainProbabilityPct = maxNullable(
    validProbPoints.map((pt) => pt.precipitationProbabilityPct)
  );

  const maxWindSpeedKmh = maxNullable([
    weather.observation?.windSpeedKmh,
    ...hourly.map((pt) => pt.windSpeedKmh),
  ]);
  const maxWindGustKmh = maxNullable([
    weather.observation?.windGustKmh,
    ...hourly.map((pt) => pt.windGustKmh),
  ]);

  const windNote =
    maxWindSpeedKmh !== null || maxWindGustKmh !== null
      ? ` Wind evidence: max sustained ${maxWindSpeedKmh ?? 'unavailable'} km/h, gusts ${maxWindGustKmh ?? 'unavailable'} km/h.`
      : ' Wind speed/gust evidence is unavailable.';

  const ops = operationsForCrop(crop, requested);
  const assessments: OperationWeatherAssessment[] = ops.map((operation) => {
    if (operation === 'storage') {
      return {
        operation,
        suitability: isRainingNow || hasForecastRainAmount ? 'caution' : 'favourable',
        summary:
          'Weather forecasts cannot verify grain moisture or guarantee safe storage; keep harvested produce protected from rain and moisture.',
        capabilities: CAPABILITIES,
      };
    }

    if (isRainingNow || hasActiveWarning) {
      return {
        operation,
        suitability: 'unfavourable',
        summary:
          (isRainingNow
            ? `Observed rainfall (${weather.observation?.rainfallMm} mm) makes ${operation.replace('_', ' ')} unfavourable.`
            : `Active weather warning (${weather.warnings[0]?.warningType}) creates risk for ${operation.replace('_', ' ')}.`) +
          windNote,
        capabilities: CAPABILITIES,
      };
    }

    if (hourlyCoverageStatus !== 'complete') {
      return {
        operation,
        suitability: 'insufficient_data',
        summary:
          `Hourly precipitation forecast coverage is ${hourlyCoverageStatus} (${validPrecipPoints.length}/${hourly.length} hours), so dry conditions cannot be assumed for ${operation.replace('_', ' ')}.` +
          windNote,
        capabilities: CAPABILITIES,
      };
    }

    if (hasForecastRainAmount) {
      return {
        operation,
        suitability: operation === 'harvesting' ? 'caution' : 'unfavourable',
        summary:
          `Forecast indicates rainfall in ${rainAmountHours.length} hour(s) over the next 24h (max rain probability ${maxRainProbabilityPct ?? 'unavailable'}%), which can disrupt ${operation.replace('_', ' ')}.` +
          windNote,
        capabilities: CAPABILITIES,
      };
    }

    const probNote =
      maxRainProbabilityPct === null
        ? 'Precipitation probability is unavailable; do not treat the forecast as guaranteed dry.'
        : maxRainProbabilityPct > 0
          ? `0 mm rainfall is forecast, with up to ${maxRainProbabilityPct}% precipitation probability (uncertainty remains; monitor local conditions rather than assuming guaranteed dry weather).`
          : '0 mm rainfall and 0% precipitation probability are forecast for the next 24h; field conditions and crop moisture must still be checked directly.';

    return {
      operation,
      suitability: maxRainProbabilityPct === null ? 'caution' : 'favourable',
      summary: `${probNote}${windNote}`,
      capabilities: CAPABILITIES,
    };
  });

  return {
    assessments,
    isRainingNow,
    hasActiveWarning,
    hasForecastRainAmount,
    maxRainProbabilityPct,
    hourlyCoverageStatus,
    maxWindSpeedKmh,
    maxWindGustKmh,
  };
}

function addCalendarDaysToYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return dt.toISOString().slice(0, 10);
}

function formatIstYmd(date: Date): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function evaluatePostSprayPhi(input: HarvestEngineInput): {
  blockedOutcome?: 'ACTIVE_PHI_RESTRICTION' | 'PHI_EXPIRY_UNKNOWN';
  followUpQuestion?: string;
  reasons: string[];
  missingInformation: string[];
  phiAssessment: NonNullable<HarvestDecisionResult['phiAssessment']>;
} {
  const phiDays = input.phiDays ?? null;
  const lastSprayDate = input.lastSprayDate?.trim() || null;
  const phiProvenance = input.phiProvenance ?? (phiDays !== null ? 'farmer_reported' : null);
  const phiVerified = phiProvenance === 'verified_label';
  const convention = input.phiCountingConvention ?? null;

  if (phiDays === null && lastSprayDate === null) {
    return {
      reasons: [],
      missingInformation: [],
      phiAssessment: {
        status: 'none',
        phiDays: null,
        phiProvenance: null,
        phiVerified: false,
        phiCountingConvention: null,
        lastSprayDate: null,
        earliestPermissibleHarvestDate: null,
      },
    };
  }

  if (phiDays === null || !Number.isFinite(phiDays) || phiDays <= 0) {
    if (lastSprayDate !== null && phiDays === null) {
      return {
        blockedOutcome: 'PHI_EXPIRY_UNKNOWN',
        followUpQuestion: 'What is the pre-harvest interval (PHI days) on the pesticide label?',
        reasons: ['A recent pesticide application was reported, but the label PHI duration is missing.'],
        missingInformation: ['phiDays'],
        phiAssessment: {
          status: 'expiry_unknown',
          phiDays: null,
          phiProvenance,
          phiVerified,
          phiCountingConvention: convention,
          lastSprayDate,
          earliestPermissibleHarvestDate: null,
        },
      };
    }
    return {
      reasons: [],
      missingInformation: [],
      phiAssessment: {
        status: 'none',
        phiDays,
        phiProvenance,
        phiVerified,
        phiCountingConvention: convention,
        lastSprayDate,
        earliestPermissibleHarvestDate: null,
      },
    };
  }

  if (!lastSprayDate || !/^\d{4}-\d{2}-\d{2}/.test(lastSprayDate)) {
    return {
      blockedOutcome: 'PHI_EXPIRY_UNKNOWN',
      followUpQuestion: 'On what exact date (YYYY-MM-DD) was the pesticide last applied?',
      reasons: [
        `An applicable ${phiDays}-day PHI (${phiVerified ? 'verified label' : 'farmer-reported, unverified'}) was reported, but the spray application date is missing or ambiguous.`,
      ],
      missingInformation: ['lastSprayDate'],
      phiAssessment: {
        status: 'expiry_unknown',
        phiDays,
        phiProvenance,
        phiVerified,
        phiCountingConvention: convention,
        lastSprayDate,
        earliestPermissibleHarvestDate: null,
      },
    };
  }

  if (!convention) {
    return {
      blockedOutcome: 'PHI_EXPIRY_UNKNOWN',
      followUpQuestion:
        'Does the pesticide label count PHI as elapsed calendar days or clear days after spraying?',
      reasons: [
        `An applicable ${phiDays}-day PHI (${phiVerified ? 'verified label' : 'farmer-reported, unverified'}) was reported, but the label counting convention is missing.`,
      ],
      missingInformation: ['phiCountingConvention'],
      phiAssessment: {
        status: 'expiry_unknown',
        phiDays,
        phiProvenance,
        phiVerified,
        phiCountingConvention: null,
        lastSprayDate: lastSprayDate.slice(0, 10),
        earliestPermissibleHarvestDate: null,
      },
    };
  }

  const sprayYmd = lastSprayDate.slice(0, 10);
  const wholeDays = Math.ceil(phiDays);
  const offsetDays = convention === 'clear_days' ? wholeDays + 1 : wholeDays;
  const earliestYmd = addCalendarDaysToYmd(sprayYmd, offsetDays);
  const todayYmd = formatIstYmd(input.asOfDate ?? new Date());

  if (todayYmd < earliestYmd) {
    return {
      blockedOutcome: 'ACTIVE_PHI_RESTRICTION',
      followUpQuestion: null as unknown as string,
      reasons: [
        `Active ${phiDays}-day PHI (${phiVerified ? 'verified label' : 'farmer-reported, unverified'}, ${convention}) has not expired; earliest permissible harvest date is ${earliestYmd}.`,
      ],
      missingInformation: [],
      phiAssessment: {
        status: 'active_restriction',
        phiDays,
        phiProvenance,
        phiVerified,
        phiCountingConvention: convention,
        lastSprayDate: sprayYmd,
        earliestPermissibleHarvestDate: earliestYmd,
      },
    };
  }

  return {
    reasons: [
      `Reported ${phiDays}-day PHI (${phiVerified ? 'verified label' : 'farmer-reported, unverified'}, ${convention}) expired on ${earliestYmd}.`,
    ],
    missingInformation: [],
    phiAssessment: {
      status: 'expired',
      phiDays,
      phiProvenance,
      phiVerified,
      phiCountingConvention: convention,
      lastSprayDate: sprayYmd,
      earliestPermissibleHarvestDate: earliestYmd,
    },
  };
}

export function evaluateHarvestDecision(input: HarvestEngineInput): HarvestDecisionResult {
  const crop = normalizeHarvestCrop(input.crop);

  if (!crop) {
    return {
      outcome: 'INSUFFICIENT_INFORMATION',
      confidence: 'low',
      crop: null,
      cropRaw: input.crop,
      requiresPaddyClarification: false,
      followUpQuestion:
        'Which crop are you planning to harvest (Tomato, Onion, Wheat, or Paddy/Dhan)?',
      maturityAssessment: null,
      operationAssessments: [],
      reasons: ['Crop is missing or not in the supported harvest scope (Tomato, Onion, Wheat, Paddy/Dhan).'],
      missingInformation: ['supported_crop'],
    };
  }

  if (requiresPaddyClarification(crop)) {
    return {
      outcome: 'INSUFFICIENT_INFORMATION',
      confidence: 'low',
      crop,
      cropRaw: input.crop,
      requiresPaddyClarification: true,
      followUpQuestion:
        'Do you mean standing paddy (dhan) in the field ready for harvesting, or already-harvested rice grain?',
      maturityAssessment: null,
      operationAssessments: [],
      reasons: [
        'Rice refers to harvested/milled grain context, whereas field harvest advice applies to standing paddy (dhan).',
      ],
      missingInformation: ['paddy_vs_rice_clarification'],
    };
  }

  if (input.state && input.state.trim().length > 0 && !normalizeHarvestState(input.state)) {
    return {
      outcome: 'INSUFFICIENT_INFORMATION',
      confidence: 'low',
      crop,
      cropRaw: input.crop,
      requiresPaddyClarification: false,
      followUpQuestion: null,
      maturityAssessment: null,
      operationAssessments: [],
      reasons: [
        'Harvest calendars currently support Maharashtra and Bihar only; the supplied state is outside supported regional coverage.',
      ],
      missingInformation: ['supported_state'],
    };
  }

  const phiEval = evaluatePostSprayPhi(input);
  if (phiEval.blockedOutcome) {
    return {
      outcome: phiEval.blockedOutcome,
      confidence: phiEval.phiAssessment.phiVerified ? 'high' : 'medium',
      crop,
      cropRaw: input.crop,
      requiresPaddyClarification: false,
      followUpQuestion: phiEval.followUpQuestion ?? null,
      maturityAssessment: null,
      operationAssessments: [],
      reasons: phiEval.reasons,
      missingInformation: phiEval.missingInformation,
      phiAssessment: phiEval.phiAssessment,
    };
  }

  const maturity = evaluateMaturityEvidence(input);
  const reasons: string[] = [];
  const missingInformation: string[] = [];

  if (maturity.seasonalPlausibility?.status === 'outside_typical_window') {
    reasons.push(maturity.seasonalPlausibility.note);
  }

  if (
    maturity.status === 'conflicting_evidence' ||
    maturity.futureSowingDateDetected ||
    maturity.sowingDateClarificationNeeded
  ) {
    if (maturity.ageConflictNote) reasons.push(maturity.ageConflictNote);
    if (maturity.maturityConflictNote) reasons.push(maturity.maturityConflictNote);
    if (maturity.futureSowingDateDetected) {
      reasons.push('Supplied sowing date is in the future; crop age cannot be negative.');
    } else if (maturity.sowingDateClarificationNeeded) {
      reasons.push('Supplied sowing date is ambiguous or invalid and needs clarification.');
    }
    return {
      outcome: 'CROP_MATURITY_UNCONFIRMED',
      confidence: 'low',
      crop,
      cropRaw: input.crop,
      requiresPaddyClarification: false,
      followUpQuestion:
        'Could you confirm your exact or approximate past sowing/transplanting date and whether the crop shows field maturity signs?',
      maturityAssessment: maturity,
      operationAssessments: [],
      reasons,
      missingInformation: ['maturity_conflict_clarification'],
    };
  }

  if (maturity.status === 'farmer_reported_not_ready') {
    reasons.push('Farmer reported the crop is not yet ready for harvest.');
    return {
      outcome: 'CROP_MATURITY_UNCONFIRMED',
      confidence: 'medium',
      crop,
      cropRaw: input.crop,
      requiresPaddyClarification: false,
      followUpQuestion: null,
      maturityAssessment: maturity,
      operationAssessments: [],
      reasons,
      missingInformation: [],
    };
  }

  if (!input.isConfirmedFarmLocation) {
    missingInformation.push('confirmed_farm_location');
    reasons.push('Confirmed farm location is required before checking local harvest weather.');
    return {
      outcome: 'INSUFFICIENT_INFORMATION',
      confidence: 'low',
      crop,
      cropRaw: input.crop,
      requiresPaddyClarification: false,
      followUpQuestion: 'Which village and district is your farm located in?',
      maturityAssessment: maturity,
      operationAssessments: [],
      reasons,
      missingInformation,
    };
  }

  if (!hasUsableWeather(input.weather)) {
    missingInformation.push('fresh_weather_data');
    reasons.push(
      'Local weather data is missing or stale, so weather suitability for harvesting cannot be assessed.'
    );
    return {
      outcome: 'INSUFFICIENT_INFORMATION',
      confidence: 'low',
      crop,
      cropRaw: input.crop,
      requiresPaddyClarification: false,
      followUpQuestion: null,
      maturityAssessment: maturity,
      operationAssessments: [],
      reasons,
      missingInformation,
    };
  }

  const fieldCrop = crop as Exclude<SupportedHarvestCrop, 'rice'>;
  const weather = input.weather!;
  const {
    assessments,
    isRainingNow,
    hasActiveWarning,
    hasForecastRainAmount,
    maxRainProbabilityPct,
    hourlyCoverageStatus,
  } = assessOperations(fieldCrop, weather, input.requestedOperation);

  if (maturity.status !== 'farmer_reported_ready') {
    if (hasActiveWarning || isRainingNow) {
      reasons.push('Active rainfall or weather warning may affect maturing crops.');
      return {
        outcome: 'WEATHER_RISK_WARNING',
        confidence: 'medium',
        crop,
        cropRaw: input.crop,
        requiresPaddyClarification: false,
        followUpQuestion:
          maturity.status === 'farmer_reported_approaching'
            ? null
            : 'Have you checked the field for maturity signs yet?',
        maturityAssessment: maturity,
        operationAssessments: assessments,
        reasons,
        missingInformation: ['farmer_maturity_confirmation'],
      };
    }

    const indicatorHint = maturity.matchedSeasons[0]?.maturityIndicators[0];
    const followUp = indicatorHint
      ? `Have you checked if the crop is ready (for example: ${indicatorHint})?`
      : 'Have you checked whether the crop in your field has reached harvest maturity?';

    reasons.push(
      'Calendar windows and crop age are estimates only; farmer confirmation of field maturity is required before recommending harvest.'
    );
    return {
      outcome:
        maturity.status === 'farmer_reported_approaching'
          ? 'HARVEST_WINDOW_APPROACHING'
          : 'CROP_MATURITY_UNCONFIRMED',
      confidence: 'low',
      crop,
      cropRaw: input.crop,
      requiresPaddyClarification: false,
      followUpQuestion: followUp,
      maturityAssessment: maturity,
      operationAssessments: assessments,
      reasons,
      missingInformation: ['farmer_maturity_confirmation'],
    };
  }

  // Farmer reported crop is ready
  let outcome: HarvestOutcome = 'HARVEST_NOW';
  let confidence: HarvestConfidence = 'medium';

  if (hasActiveWarning || isRainingNow) {
    outcome = 'WEATHER_RISK_WARNING';
    reasons.push(
      'Farmer reported crop is ready, but active rainfall or weather warning creates harvest risk.'
    );
  } else if (hourlyCoverageStatus !== 'complete') {
    outcome = 'INSUFFICIENT_INFORMATION';
    confidence = 'low';
    missingInformation.push(
      hourlyCoverageStatus === 'missing'
        ? 'hourly_forecast_coverage'
        : 'complete_hourly_forecast_coverage'
    );
    if (weather.observation?.rainfallMm !== null && weather.observation?.rainfallMm !== undefined) {
      reasons.push(
        `Current observation recorded ${weather.observation.rainfallMm} mm rainfall, but hourly forecast precipitation coverage is ${hourlyCoverageStatus}; dry conditions cannot be confirmed.`
      );
    } else {
      reasons.push(
        `Hourly forecast precipitation coverage is ${hourlyCoverageStatus}; dry conditions cannot be confirmed.`
      );
    }
  } else if (hasForecastRainAmount) {
    outcome = 'WAIT_FOR_BETTER_WEATHER';
    reasons.push(
      'Farmer reported crop is ready, but forecast rainfall in the next 24h makes harvesting/curing risky.'
    );
  } else {
    outcome = 'HARVEST_NOW';
    if (maxRainProbabilityPct === null) {
      confidence = 'low';
      reasons.push(
        'Farmer reported crop is ready and 0 mm rainfall is forecast, but precipitation probability is unavailable so dry weather is not guaranteed.'
      );
    } else if (maxRainProbabilityPct > 0) {
      reasons.push(
        `Farmer reported crop is ready and 0 mm rainfall is forecast over the next 24h (max rain probability ${maxRainProbabilityPct}%; monitor local conditions as uncertainty remains).`
      );
    } else {
      reasons.push(
        'Farmer reported crop is ready and no rainfall or weather warnings are present in the next 24h.'
      );
    }
  }

  return {
    outcome,
    confidence,
    crop,
    cropRaw: input.crop,
    requiresPaddyClarification: false,
    followUpQuestion: null,
    maturityAssessment: maturity,
    operationAssessments: assessments,
    reasons,
    missingInformation,
  };
}
