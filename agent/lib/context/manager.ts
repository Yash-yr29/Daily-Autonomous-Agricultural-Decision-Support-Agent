import { parseFarmerPlantingDate } from '../irrigation/planting-date.ts';
import type { FarmLocation } from '../weather/types.ts';
import {
  FARMER_CONTEXT_SCHEMA_VERSION,
  type AdviceOutcomeRecord,
  type AdviceOutcomeStatus,
  type AdviceSkill,
  type ContextConflict,
  type ContextProvenance,
  type CropPlotRecord,
  type FarmerContext,
  type FarmerContextStore,
  type FarmRecord,
} from './types.ts';

export interface UpsertFarmInput {
  farmId: string;
  label: string;
  location?: FarmLocation | null;
  locationConfirmed?: boolean;
  locationProvenance?: ContextProvenance | null;
  waterAvailability?: 'available' | 'unavailable' | 'unknown';
  setAsActive?: boolean;
}

export interface UpsertCropPlotInput {
  farmId: string;
  plotId: string;
  cropRaw: string;
  sowingDateRaw?: string | null;
  soilCondition?: CropPlotRecord['soilCondition'];
  rootZoneCondition?: CropPlotRecord['rootZoneCondition'];
  maturityStatus?: CropPlotRecord['maturityStatus'];
  lastSprayDate?: string | null;
  phiDays?: number | null;
  phiProvenance?: CropPlotRecord['phiProvenance'];
  phiCountingConvention?: CropPlotRecord['phiCountingConvention'];
}

export class FarmerContextManager {
  private readonly store: FarmerContextStore;
  private readonly now: () => Date;

  constructor(options: { store: FarmerContextStore; now?: () => Date }) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
  }

  async getContext(farmerId: string): Promise<FarmerContext | undefined> {
    return this.store.get(farmerId);
  }

  async getOrCreateContext(
    farmerId: string,
    preferredLanguage?: string,
  ): Promise<FarmerContext> {
    const existing = await this.store.get(farmerId);
    if (existing) {
      return existing;
    }
    const iso = this.now().toISOString();
    const created: FarmerContext = {
      schemaVersion: FARMER_CONTEXT_SCHEMA_VERSION,
      farmerId,
      preferredLanguage,
      activeFarmId: null,
      farms: [],
      createdAt: iso,
      updatedAt: iso,
    };
    await this.store.set(created);
    return created;
  }

  async upsertFarm(farmerId: string, input: UpsertFarmInput): Promise<FarmerContext> {
    const ctx = await this.getOrCreateContext(farmerId);
    const iso = this.now().toISOString();
    const idx = ctx.farms.findIndex((f) => f.farmId === input.farmId);
    const existing = idx >= 0 ? ctx.farms[idx] : undefined;

    const locationChanged = input.location !== undefined;
    const nextLocation = locationChanged ? input.location! : (existing?.location ?? null);
    const nextConfirmed = locationChanged
      ? input.locationConfirmed === true && nextLocation !== null
      : (input.locationConfirmed ?? existing?.locationConfirmed ?? false);

    const nextFarm: FarmRecord = {
      farmId: input.farmId,
      label: input.label.trim() || existing?.label || input.farmId,
      location: nextLocation,
      locationConfirmed: nextConfirmed,
      locationConfirmedAt: nextConfirmed ? (existing?.locationConfirmedAt ?? iso) : null,
      locationProvenance: nextConfirmed
        ? (input.locationProvenance ?? existing?.locationProvenance ?? 'farmer_reported')
        : null,
      waterAvailability: input.waterAvailability ?? existing?.waterAvailability,
      crops: existing?.crops ?? [],
      updatedAt: iso,
    };

    if (idx >= 0) {
      ctx.farms[idx] = nextFarm;
    } else {
      ctx.farms.push(nextFarm);
    }

    if (input.setAsActive || !ctx.activeFarmId) {
      ctx.activeFarmId = nextFarm.farmId;
    }
    ctx.updatedAt = iso;
    await this.store.set(ctx);
    return ctx;
  }

  async upsertCropPlot(farmerId: string, input: UpsertCropPlotInput): Promise<FarmerContext> {
    const ctx = await this.getOrCreateContext(farmerId);
    const farmIdx = ctx.farms.findIndex((f) => f.farmId === input.farmId);
    if (farmIdx < 0) {
      throw new Error(`Farm "${input.farmId}" not found for farmer.`);
    }

    const nowDate = this.now();
    const iso = nowDate.toISOString();
    const asOfYmd = nowDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    const farm = ctx.farms[farmIdx]!;
    const plotIdx = farm.crops.findIndex((c) => c.plotId === input.plotId);
    const existing = plotIdx >= 0 ? farm.crops[plotIdx] : undefined;

    const conflicts: ContextConflict[] = [...(existing?.conflicts ?? [])];
    let nextSowingRaw = existing?.sowingDateRaw ?? null;
    let nextParsedSowing = existing?.parsedSowingDate ?? null;

    if (input.sowingDateRaw !== undefined) {
      const trimmed = input.sowingDateRaw?.trim() || null;
      if (existing?.sowingDateRaw && trimmed && existing.sowingDateRaw !== trimmed) {
        conflicts.push({
          field: 'sowingDateRaw',
          previousValue: existing.sowingDateRaw,
          newValue: trimmed,
          detectedAt: iso,
          note: 'Farmer reported a conflicting sowing/transplanting date; existing value preserved.',
        });
      } else {
        nextSowingRaw = trimmed;
        nextParsedSowing = trimmed ? parseFarmerPlantingDate(trimmed, asOfYmd) : null;
      }
    }

    const nextPlot: CropPlotRecord = {
      plotId: input.plotId,
      cropRaw: input.cropRaw.trim(),
      sowingDateRaw: nextSowingRaw,
      parsedSowingDate: nextParsedSowing,
      soilCondition: input.soilCondition ?? existing?.soilCondition,
      rootZoneCondition: input.rootZoneCondition ?? existing?.rootZoneCondition,
      maturityStatus: input.maturityStatus ?? existing?.maturityStatus,
      lastSprayDate:
        input.lastSprayDate !== undefined
          ? (input.lastSprayDate?.trim() || null)
          : (existing?.lastSprayDate ?? null),
      phiDays: input.phiDays !== undefined ? input.phiDays : (existing?.phiDays ?? null),
      phiProvenance:
        input.phiProvenance !== undefined
          ? input.phiProvenance
          : (existing?.phiProvenance ?? null),
      phiCountingConvention:
        input.phiCountingConvention !== undefined
          ? input.phiCountingConvention
          : (existing?.phiCountingConvention ?? null),
      provenance: 'farmer_reported',
      conflicts,
      updatedAt: iso,
    };

    if (plotIdx >= 0) {
      farm.crops[plotIdx] = nextPlot;
    } else {
      farm.crops.push(nextPlot);
    }

    farm.updatedAt = iso;
    ctx.updatedAt = iso;
    await this.store.set(ctx);
    return ctx;
  }

  async deleteContext(farmerId: string): Promise<void> {
    await this.store.delete(farmerId);
  }

  async getRecentAdvice(farmerId: string, limit = 10): Promise<AdviceOutcomeRecord[]> {
    const ctx = await this.store.get(farmerId);
    if (!ctx?.adviceHistory?.length) {
      return [];
    }
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    return ctx.adviceHistory.slice(-safeLimit).reverse();
  }

  async recordAdvice(
    farmerId: string,
    input: {
      adviceId: string;
      skill: AdviceSkill;
      farmId?: string | null;
      plotId?: string | null;
      cropRaw?: string | null;
      dateIst?: string;
      recommendation: string;
      decisionStatus: string;
      evidenceSummary: string;
      dataFreshness?: string | null;
    },
  ): Promise<AdviceOutcomeRecord> {
    const adviceId = input.adviceId.trim();
    if (!adviceId) {
      throw new Error('adviceId is required.');
    }
    const nowIso = this.now().toISOString();
    const ctx = (await this.store.get(farmerId)) ?? {
      schemaVersion: FARMER_CONTEXT_SCHEMA_VERSION,
      farmerId,
      farms: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const history = [...(ctx.adviceHistory ?? [])];
    const existing = history.find((item) => item.adviceId === adviceId);
    if (existing) {
      return existing;
    }

    const record: AdviceOutcomeRecord = {
      adviceId,
      skill: input.skill,
      farmId: input.farmId ?? null,
      plotId: input.plotId ?? null,
      cropRaw: input.cropRaw ?? null,
      dateIst: input.dateIst,
      recommendation: input.recommendation,
      decisionStatus: input.decisionStatus,
      evidenceSummary: input.evidenceSummary,
      dataFreshness: input.dataFreshness ?? null,
      recommendedAt: nowIso,
      outcomeStatus: 'pending_feedback',
      farmerReportedOutcome: null,
      outcomeReportedAt: null,
    };

    history.push(record);
    ctx.adviceHistory = history.slice(-50);
    ctx.updatedAt = nowIso;
    await this.store.set(ctx);
    return record;
  }

  async recordAdviceOutcome(
    farmerId: string,
    input: {
      adviceId: string;
      outcomeStatus: Exclude<AdviceOutcomeStatus, 'pending_feedback'>;
      farmerReportedOutcome?: string;
    },
  ): Promise<AdviceOutcomeRecord> {
    const adviceId = input.adviceId.trim();
    if (!adviceId) {
      throw new Error('adviceId is required.');
    }
    const ctx = await this.store.get(farmerId);
    if (!ctx?.adviceHistory?.length) {
      throw new Error(`Advice "${adviceId}" not found for farmer.`);
    }
    const index = ctx.adviceHistory.findIndex((item) => item.adviceId === adviceId);
    if (index === -1) {
      throw new Error(`Advice "${adviceId}" not found for farmer.`);
    }

    const nowIso = this.now().toISOString();
    const existing = ctx.adviceHistory[index]!;
    const updated: AdviceOutcomeRecord = {
      ...existing,
      outcomeStatus: input.outcomeStatus,
      farmerReportedOutcome:
        input.farmerReportedOutcome?.trim() || existing.farmerReportedOutcome || null,
      outcomeReportedAt: nowIso,
    };

    const nextHistory = [...ctx.adviceHistory];
    nextHistory[index] = updated;
    ctx.adviceHistory = nextHistory;
    ctx.updatedAt = nowIso;
    await this.store.set(ctx);
    return updated;
  }
}
