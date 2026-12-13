import { generateMorningBriefing, type MorningOrchestratorDeps } from './orchestrator.ts';

/**
 * Delivery status recorded by the scheduler:
 * - `'pending'`: Briefing generation/send callback is in progress.
 * - `'sent'`: The injected `sendChunks` callback completed without throwing.
 *   This does NOT represent confirmed WhatsApp delivery or recipient read receipt.
 * - `'failed'`: Briefing generation or `sendChunks` failed after exhausting retries.
 */
export type DeliveryStatus = 'pending' | 'sent' | 'failed';

export interface MorningDeliveryRecord {
  farmerId: string;
  dateIst: string;
  status: DeliveryStatus;
  attempts: number;
  lastAttemptAt: string;
  errorCode?: string;
}

/**
 * In-memory delivery log keyed by `(farmerId, dateIst)`.
 * Note: All `pending`, `sent`, and `failed` records are lost on process restart.
 */
export class InMemoryMorningDeliveryLog {
  private readonly records = new Map<string, MorningDeliveryRecord>();

  private key(farmerId: string, dateIst: string): string {
    return `${farmerId}::${dateIst}`;
  }

  get(farmerId: string, dateIst: string): MorningDeliveryRecord | undefined {
    return this.records.get(this.key(farmerId, dateIst));
  }

  set(record: MorningDeliveryRecord): void {
    this.records.set(this.key(record.farmerId, record.dateIst), record);
  }
}

/**
 * Computes the next 06:00 Asia/Kolkata trigger timestamp in epoch milliseconds.
 */
export function nextMorningTriggerMs(now: Date, targetHourIst = 6): number {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);
  const target = new Date(
    Date.UTC(
      istNow.getUTCFullYear(),
      istNow.getUTCMonth(),
      istNow.getUTCDate(),
      targetHourIst,
      0,
      0,
      0,
    ),
  );
  if (target.getTime() <= istNow.getTime()) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target.getTime() - istOffsetMs;
}

export interface MorningRunSummary {
  dateIst: string;
  sent: string[];
  skippedAlreadySent: string[];
  skippedInFlight: string[];
  failed: Array<{ farmerId: string; errorCode: string }>;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;

export class MorningAdvisorScheduler {
  private readonly orchestratorDeps: MorningOrchestratorDeps;
  private readonly deliveryLog: InMemoryMorningDeliveryLog;
  private readonly sendChunks: (farmerId: string, chunks: string[]) => Promise<void>;
  private readonly now: () => Date;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly inFlightKeys = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private lifecycleGeneration = 0;
  private activeRun: Promise<MorningRunSummary> | null = null;

  constructor(options: {
    orchestratorDeps: MorningOrchestratorDeps;
    sendChunks: (farmerId: string, chunks: string[]) => Promise<void>;
    deliveryLog?: InMemoryMorningDeliveryLog;
    now?: () => Date;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    retryMaxDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
  }) {
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    const retryMaxDelayMs = options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;

    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new Error('maxRetries must be a non-negative integer.');
    }
    if (!Number.isFinite(retryBaseDelayMs) || retryBaseDelayMs < 0) {
      throw new Error('retryBaseDelayMs must be a non-negative finite number.');
    }
    if (!Number.isFinite(retryMaxDelayMs) || retryMaxDelayMs < retryBaseDelayMs) {
      throw new Error('retryMaxDelayMs must be finite and >= retryBaseDelayMs.');
    }

    this.orchestratorDeps = options.orchestratorDeps;
    this.sendChunks = options.sendChunks;
    this.deliveryLog = options.deliveryLog ?? new InMemoryMorningDeliveryLog();
    this.now = options.now ?? (() => new Date());
    this.maxRetries = maxRetries;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.retryMaxDelayMs = retryMaxDelayMs;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async runOnce(farmerIds: readonly string[]): Promise<MorningRunSummary> {
    const runPromise = this.executeRunOnce(farmerIds);
    this.activeRun = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this.activeRun === runPromise) {
        this.activeRun = null;
      }
    }
  }

  private async executeRunOnce(farmerIds: readonly string[]): Promise<MorningRunSummary> {
    const nowDate = this.now();
    const dateIst = nowDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    const sent: string[] = [];
    const skippedAlreadySent: string[] = [];
    const skippedInFlight: string[] = [];
    const failed: Array<{ farmerId: string; errorCode: string }> = [];

    for (const farmerId of farmerIds) {
      const flightKey = `${farmerId}::${dateIst}`;
      if (this.inFlightKeys.has(flightKey)) {
        skippedInFlight.push(farmerId);
        continue;
      }

      const existing = this.deliveryLog.get(farmerId, dateIst);
      if (existing?.status === 'sent') {
        skippedAlreadySent.push(farmerId);
        continue;
      }

      this.inFlightKeys.add(flightKey);
      try {
        let attempts = existing?.attempts ?? 0;
        let succeeded = false;
        let lastErrorCode = 'DELIVERY_FAILED';

        for (let retryIndex = 0; retryIndex <= this.maxRetries; retryIndex += 1) {
          attempts += 1;
          this.deliveryLog.set({
            farmerId,
            dateIst,
            status: 'pending',
            attempts,
            lastAttemptAt: this.now().toISOString(),
          });

          try {
            const briefing = await generateMorningBriefing(farmerId, {
              ...this.orchestratorDeps,
              now: () => nowDate,
            });
            await this.sendChunks(farmerId, briefing.chunks);
            this.deliveryLog.set({
              farmerId,
              dateIst,
              status: 'sent',
              attempts,
              lastAttemptAt: this.now().toISOString(),
            });
            sent.push(farmerId);
            succeeded = true;
            break;
          } catch (error) {
            lastErrorCode =
              error && typeof error === 'object' && 'code' in error
                ? String((error as { code?: unknown }).code ?? 'DELIVERY_FAILED')
                : 'DELIVERY_FAILED';

            if (retryIndex < this.maxRetries) {
              const delayMs = Math.min(
                this.retryMaxDelayMs,
                this.retryBaseDelayMs * 2 ** retryIndex,
              );
              if (delayMs > 0) {
                await this.sleep(delayMs);
              }
            }
          }
        }

        if (!succeeded) {
          const latest = this.deliveryLog.get(farmerId, dateIst);
          if (latest?.status !== 'sent') {
            this.deliveryLog.set({
              farmerId,
              dateIst,
              status: 'failed',
              attempts,
              lastAttemptAt: this.now().toISOString(),
              errorCode: lastErrorCode,
            });
          }
          failed.push({ farmerId, errorCode: lastErrorCode });
        }
      } finally {
        this.inFlightKeys.delete(flightKey);
      }
    }

    return { dateIst, sent, skippedAlreadySent, skippedInFlight, failed };
  }

  start(getFarmerIds: () => Promise<string[]> | string[], targetHourIst = 6): void {
    if (!this.stopped && this.timer) return;
    this.stopped = false;
    this.lifecycleGeneration += 1;
    const generation = this.lifecycleGeneration;

    const scheduleNext = () => {
      if (this.stopped || generation !== this.lifecycleGeneration) return;
      const delayMs = Math.max(
        1_000,
        nextMorningTriggerMs(this.now(), targetHourIst) - this.now().getTime(),
      );
      this.timer = setTimeout(async () => {
        this.timer = undefined;
        if (this.stopped || generation !== this.lifecycleGeneration) return;
        try {
          const ids = await getFarmerIds();
          if (this.stopped || generation !== this.lifecycleGeneration) return;
          await this.runOnce(ids);
        } finally {
          scheduleNext();
        }
      }, delayMs);
    };
    scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    this.lifecycleGeneration += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.activeRun) {
      await this.activeRun;
    }
  }
}
