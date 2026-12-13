import { FarmerContextManager, type FarmerContextStore } from '../context/index.ts';
import { evaluateHarvestDecision } from '../harvest/engine.ts';
import { evaluateIrrigationDecision } from '../irrigation/engine.ts';
import { normalizeIrrigationCrop } from '../irrigation/crop-calendar.ts';
import { fetchMandiPricesWithFallback } from '../market/providers/orchestrator.ts';
import {
  schedulePesticideApplication,
  type SprayScheduleResult,
} from '../spray/index.ts';
import { buildWeatherBrief } from '../weather/intelligence.ts';
import { fetchOpenMeteoWeather } from '../weather/providers/open-meteo.ts';
import type { FarmLocation, NormalizedWeatherBundle } from '../weather/types.ts';
import { formatMorningBriefing } from './formatter.ts';
import type {
  CropPlotBriefing,
  CrossSkillConflict,
  FarmBriefing,
  MandiBriefSummary,
  MorningBriefingResult,
  SprayPlotContext,
  SpraySchedulePlotInput,
} from './types.ts';

export type FetchWeatherFn = (
  location: FarmLocation,
  options: { now: Date },
) => Promise<
  | { ok: true; bundle: NormalizedWeatherBundle }
  | { ok: false; error: { code: string; userMessage?: string } }
>;

export type FetchMandiSummaryFn = (options: {
  cropRaw: string;
  state: string;
  now: Date;
}) => Promise<MandiBriefSummary>;

export interface MorningOrchestratorDeps {
  contextStore: FarmerContextStore;
  fetchWeather?: FetchWeatherFn;
  fetchMandi?: FetchMandiSummaryFn;
  sprayInputsByPlot?: Record<string, SpraySchedulePlotInput>;
  sprayContextByPlot?: Record<string, SprayPlotContext>;
  scheduleSpray?: typeof schedulePesticideApplication;
  now?: () => Date;
}

async function defaultFetchMandiSummary(options: {
  cropRaw: string;
  state: string;
  now: Date;
}): Promise<MandiBriefSummary> {
  const res = await fetchMandiPricesWithFallback(
    {
      commodity: options.cropRaw,
      state: options.state,
    },
    { now: options.now },
  );

  if (!res.ok) {
    return {
      cropRaw: options.cropRaw,
      state: options.state,
      status: 'unavailable',
      modalInrPerKg: null,
      arrivalDate: null,
      isBenchmark: false,
      isStale: false,
      note: `Mandi data unavailable (${res.error.code}).`,
    };
  }

  const firstValid = res.records[0];
  const isBenchmark = Boolean(res.benchmark);
  if (!firstValid) {
    return {
      cropRaw: options.cropRaw,
      state: options.state,
      status: 'unavailable',
      modalInrPerKg: null,
      arrivalDate: null,
      isBenchmark,
      isStale: false,
      note: 'No mandi records reported for today or recent fallback dates.',
    };
  }

  return {
    cropRaw: options.cropRaw,
    state: options.state,
    status: 'available',
    modalInrPerKg: firstValid.modalPriceInrPerKg,
    arrivalDate: firstValid.arrivalDate,
    isBenchmark,
    isStale: res.fallback.fallbackUsed,
    note: isBenchmark
      ? 'Regional/national benchmark reference (not a local-state mandi).'
      : 'Reported mandi modal price reference.',
  };
}

export function detectCrossSkillConflicts(options: {
  farmId: string;
  plot: CropPlotBriefing;
  contextConflictCount: number;
}): CrossSkillConflict[] {
  const { farmId, plot, contextConflictCount } = options;
  const conflicts: CrossSkillConflict[] = [];

  const phiDays = plot.spray?.activePhiRemainingDays ?? 0;
  const harvestReadyOrApproaching =
    plot.harvest?.outcome === 'HARVEST_NOW' ||
    plot.harvest?.outcome === 'HARVEST_WINDOW_APPROACHING' ||
    plot.harvest?.maturityAssessment?.farmerReportedStatus === 'ready';

  if (
    plot.sprayResult?.reasonCode === 'HARVEST_PHI_CONFLICT' ||
    plot.harvest?.outcome === 'ACTIVE_PHI_RESTRICTION' ||
    plot.harvest?.outcome === 'PHI_EXPIRY_UNKNOWN' ||
    (phiDays > 0 && harvestReadyOrApproaching)
  ) {
    const phiMsg =
      plot.harvest?.outcome === 'ACTIVE_PHI_RESTRICTION' ||
      plot.harvest?.outcome === 'PHI_EXPIRY_UNKNOWN'
        ? (plot.harvest.reasons[0] ??
          `Harvest for ${plot.cropRaw} is blocked pending pesticide PHI verification.`)
        : plot.sprayResult?.reasonCode === 'HARVEST_PHI_CONFLICT'
          ? plot.sprayResult.summary
          : `Do not harvest ${plot.cropRaw} yet: ${phiDays} day(s) remain in the pesticide Pre-Harvest Interval (PHI).`;
    conflicts.push({
      code: 'HARVEST_PHI_CONFLICT',
      severity: plot.harvest?.outcome === 'PHI_EXPIRY_UNKNOWN' ? 'warning' : 'critical',
      farmId,
      plotId: plot.plotId,
      cropRaw: plot.cropRaw,
      message: phiMsg,
    });
  }

  const effectiveSprayStatus = plot.sprayResult?.outcome ?? plot.spray?.sprayStatus;
  if (
    effectiveSprayStatus === 'DO_NOT_SPRAY' ||
    effectiveSprayStatus === 'WAIT_AND_RECHECK'
  ) {
    conflicts.push({
      code: 'SPRAY_WEATHER_RISK',
      severity: effectiveSprayStatus === 'DO_NOT_SPRAY' ? 'critical' : 'warning',
      farmId,
      plotId: plot.plotId,
      cropRaw: plot.cropRaw,
      message:
        plot.sprayResult?.summary ??
        plot.spray?.spraySummary ??
        `Spraying ${plot.cropRaw} is currently restricted (${effectiveSprayStatus}).`,
    });
  }

  if (
    plot.harvest?.outcome === 'WEATHER_RISK_WARNING' ||
    plot.harvest?.outcome === 'WAIT_FOR_BETTER_WEATHER'
  ) {
    conflicts.push({
      code: 'HARVEST_WEATHER_RISK',
      severity: plot.harvest.outcome === 'WEATHER_RISK_WARNING' ? 'critical' : 'warning',
      farmId,
      plotId: plot.plotId,
      cropRaw: plot.cropRaw,
      message: `${plot.cropRaw} harvest faces weather risk (${plot.harvest.outcome}).`,
    });
  }

  if (plot.irrigation?.outcome === 'EXCESS_WATER_CONCERN') {
    conflicts.push({
      code: 'STANDING_WATER_CONCERN',
      severity: 'warning',
      farmId,
      plotId: plot.plotId,
      cropRaw: plot.cropRaw,
      message: `Potential excess-water concern reported for ${plot.cropRaw}; check field drainage conditions.`,
    });
  }

  if (plot.irrigation?.outcome === 'CONDITIONAL_OPPORTUNITY') {
    conflicts.push({
      code: 'IRRIGATION_UNCERTAIN_EVIDENCE',
      severity: 'info',
      farmId,
      plotId: plot.plotId,
      cropRaw: plot.cropRaw,
      message: `Irrigation for ${plot.cropRaw} is conditional on missing field checks (such as root-zone feel).`,
    });
  }

  if (harvestReadyOrApproaching && plot.mandi?.isStale) {
    conflicts.push({
      code: 'HARVEST_URGENCY_STALE_MANDI',
      severity: 'warning',
      farmId,
      plotId: plot.plotId,
      cropRaw: plot.cropRaw,
      message: `${plot.cropRaw} harvest is approaching/ready, but available mandi price data (${plot.mandi.arrivalDate ?? 'unknown'}) is stale.`,
    });
  }

  if (contextConflictCount > 0 || plot.harvest?.maturityAssessment?.ageConflictDetected) {
    conflicts.push({
      code: 'FARMER_CONTEXT_CONFLICT',
      severity: 'warning',
      farmId,
      plotId: plot.plotId,
      cropRaw: plot.cropRaw,
      message: `Conflicting sowing-date or crop-age records exist for ${plot.cropRaw} and need clarification.`,
    });
  }

  return conflicts;
}

export async function generateMorningBriefing(
  farmerId: string,
  deps: MorningOrchestratorDeps,
): Promise<MorningBriefingResult> {
  const nowDate = deps.now ? deps.now() : new Date();
  const generatedAt = nowDate.toISOString();
  const dateIst = nowDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

  const manager = new FarmerContextManager({
    store: deps.contextStore,
    now: () => nowDate,
  });
  const ctx = await manager.getContext(farmerId);

  if (!ctx || ctx.farms.length === 0) {
    const { formattedText, chunks } = formatMorningBriefing({
      dateIst,
      farms: [],
      conflicts: [],
      followUpQuestion: 'Which village and crop would you like to add for your morning briefing?',
    });
    return {
      farmerId,
      generatedAt,
      dateIst,
      farms: [],
      conflicts: [],
      followUpQuestion: 'Which village and crop would you like to add for your morning briefing?',
      formattedText,
      chunks,
    };
  }

  const fetchWeather: FetchWeatherFn =
    deps.fetchWeather ?? ((loc, opts) => fetchOpenMeteoWeather(loc, opts));
  const fetchMandi: FetchMandiSummaryFn = deps.fetchMandi ?? defaultFetchMandiSummary;

  const farmBriefings: FarmBriefing[] = [];
  const allConflicts: CrossSkillConflict[] = [];
  let followUpQuestion: string | null = null;

  for (const farm of ctx.farms) {
    const missingInformation: string[] = [];
    let weatherBundle: NormalizedWeatherBundle | null = null;
    let weatherStatus: FarmBriefing['weatherStatus'] = 'unavailable';
    let weatherFreshness: FarmBriefing['weatherFreshness'] = 'unknown';
    let weatherErrorCode: string | undefined;

    if (!farm.locationConfirmed || !farm.location) {
      missingInformation.push('confirmed_farm_location');
      if (!followUpQuestion) {
        followUpQuestion = `Please confirm the village/location for ${farm.label} so I can check local weather.`;
      }
    } else {
      const weatherRes = await fetchWeather(farm.location, { now: nowDate });
      if (weatherRes.ok) {
        weatherBundle = weatherRes.bundle;
        weatherStatus = weatherRes.bundle.quality.status;
        weatherFreshness =
          weatherRes.bundle.forecast?.source.freshness ??
          weatherRes.bundle.observation?.source.freshness ??
          'unknown';
      } else {
        weatherErrorCode = weatherRes.error.code;
        missingInformation.push('fresh_weather_data');
      }
    }

    const plotBriefings: CropPlotBriefing[] = [];
    const farmConflicts: CrossSkillConflict[] = [];
    const state = farm.location?.state ?? undefined;

    for (const plot of farm.crops) {
      const irrigation = evaluateIrrigationDecision({
        farmerInput: {
          crop: normalizeIrrigationCrop(plot.cropRaw),
          cropRaw: plot.cropRaw,
          plantingDate: plot.sowingDateRaw ?? '',
          soilCondition: plot.soilCondition,
          waterAvailability: farm.waterAvailability,
        },
        rootZoneCondition: plot.rootZoneCondition,
        locationConfirmed: farm.locationConfirmed,
        weatherBundle,
        now: nowDate,
      });

      const harvest = evaluateHarvestDecision({
        crop: plot.cropRaw,
        state,
        sowingDate: plot.sowingDateRaw ?? undefined,
        lastSprayDate: plot.lastSprayDate ?? undefined,
        phiDays: plot.phiDays ?? undefined,
        phiProvenance: plot.phiProvenance ?? undefined,
        phiCountingConvention: plot.phiCountingConvention ?? undefined,
        farmerMaturityStatus: plot.maturityStatus,
        isConfirmedFarmLocation: farm.locationConfirmed,
        weather: weatherBundle,
        asOfDate: nowDate,
      });

      let spray: SprayPlotContext | null = deps.sprayContextByPlot?.[plot.plotId] ?? null;
      let sprayResult: SprayScheduleResult | null = null;
      const sprayInput = deps.sprayInputsByPlot?.[plot.plotId];

      if (sprayInput) {
        const scheduleFn = deps.scheduleSpray ?? schedulePesticideApplication;
        try {
          const weatherBrief = weatherBundle
            ? buildWeatherBrief(weatherBundle, {}, nowDate)
            : null;
          sprayResult = scheduleFn(
            {
              crop: plot.cropRaw,
              pesticideName: sprayInput.pesticideName ?? null,
              urgency: sprayInput.urgency ?? null,
              instructions: sprayInput.instructions,
              harvest: sprayInput.harvest ?? {
                isReadyForHarvest: null,
                expectedHarvestDate: null,
                spoilageDeadlineDays: null,
                quantityDescription: null,
              },
              hourlyForecast: weatherBundle?.forecast?.hourly24h ?? [],
              weatherBrief,
              currentObservation: weatherBundle?.observation ?? null,
            },
            nowDate,
          );
          spray = {
            activePhiRemainingDays: sprayInput.instructions.phiDays ?? undefined,
            sprayStatus:
              sprayResult.outcome === 'DO_NOT_SPRAY' ||
              sprayResult.outcome === 'WAIT_AND_RECHECK' ||
              sprayResult.outcome === 'CONDITIONS_SATISFIED'
                ? sprayResult.outcome
                : 'UNKNOWN',
            spraySummary: sprayResult.summary,
          };
        } catch {
          spray = {
            sprayStatus: 'UNKNOWN',
            spraySummary: `Spray evaluation unavailable for ${plot.cropRaw} due to an internal error.`,
          };
          sprayResult = null;
        }
      }

      let mandi: MandiBriefSummary | null = null;
      if (state) {
        try {
          mandi = await fetchMandi({ cropRaw: plot.cropRaw, state, now: nowDate });
        } catch {
          mandi = {
            cropRaw: plot.cropRaw,
            state,
            status: 'unavailable',
            modalInrPerKg: null,
            arrivalDate: null,
            isBenchmark: false,
            isStale: false,
            note: 'Mandi lookup failed.',
          };
        }
      }

      const plotBrief: CropPlotBriefing = {
        plotId: plot.plotId,
        cropRaw: plot.cropRaw,
        irrigation,
        harvest,
        spray,
        sprayResult,
        mandi,
      };

      const plotConflicts = detectCrossSkillConflicts({
        farmId: farm.farmId,
        plot: plotBrief,
        contextConflictCount: plot.conflicts.length,
      });

      farmConflicts.push(...plotConflicts);
      allConflicts.push(...plotConflicts);
      plotBriefings.push(plotBrief);

      const NON_ACTIONABLE = new Set([
        'INSUFFICIENT_INFORMATION',
        'MISSING_LOCATION',
        'UNKNOWN',
        'unavailable',
      ]);
      const contextManager = deps.contextStore
        ? new FarmerContextManager({ store: deps.contextStore, now: () => nowDate })
        : null;
      if (contextManager && plotBrief.irrigation && !NON_ACTIONABLE.has(plotBrief.irrigation.outcome)) {
        await contextManager.recordAdvice(farmerId, {
          adviceId: `${dateIst}:${farm.farmId}:${plot.plotId}:irrigation`,
          skill: 'irrigation',
          farmId: farm.farmId,
          plotId: plot.plotId,
          cropRaw: plot.cropRaw,
          dateIst,
          recommendation: plotBrief.irrigation.outcome,
          decisionStatus: plotBrief.irrigation.outcome,
          evidenceSummary: plotBrief.irrigation.outcome,
          dataFreshness: weatherFreshness ?? null,
        });
      }
      if (contextManager && plotBrief.harvest && !NON_ACTIONABLE.has(plotBrief.harvest.outcome)) {
        await contextManager.recordAdvice(farmerId, {
          adviceId: `${dateIst}:${farm.farmId}:${plot.plotId}:harvest`,
          skill: 'harvest',
          farmId: farm.farmId,
          plotId: plot.plotId,
          cropRaw: plot.cropRaw,
          dateIst,
          recommendation: plotBrief.harvest.outcome,
          decisionStatus: plotBrief.harvest.outcome,
          evidenceSummary: plotBrief.harvest.outcome,
          dataFreshness: weatherFreshness ?? null,
        });
      }
      if (contextManager && plotBrief.sprayResult && !NON_ACTIONABLE.has(plotBrief.sprayResult.outcome)) {
        await contextManager.recordAdvice(farmerId, {
          adviceId: `${dateIst}:${farm.farmId}:${plot.plotId}:spray`,
          skill: 'spray',
          farmId: farm.farmId,
          plotId: plot.plotId,
          cropRaw: plot.cropRaw,
          dateIst,
          recommendation: plotBrief.sprayResult.summary,
          decisionStatus: plotBrief.sprayResult.outcome,
          evidenceSummary: plotBrief.sprayResult.reasons.slice(0, 2).join('; ') || plotBrief.sprayResult.outcome,
          dataFreshness: weatherFreshness ?? null,
        });
      }

      if (!followUpQuestion && harvest.followUpQuestion) {
        followUpQuestion = harvest.followUpQuestion;
      }
    }

    farmBriefings.push({
      farmId: farm.farmId,
      label: farm.label,
      locationConfirmed: farm.locationConfirmed,
      weatherStatus,
      weatherFreshness,
      weatherErrorCode,
      plots: plotBriefings,
      conflicts: farmConflicts,
      missingInformation,
    });
  }

  const { formattedText, chunks } = formatMorningBriefing({
    dateIst,
    farms: farmBriefings,
    conflicts: allConflicts,
    followUpQuestion,
  });

  return {
    farmerId,
    generatedAt,
    dateIst,
    farms: farmBriefings,
    conflicts: allConflicts,
    followUpQuestion,
    formattedText,
    chunks,
  };
}
