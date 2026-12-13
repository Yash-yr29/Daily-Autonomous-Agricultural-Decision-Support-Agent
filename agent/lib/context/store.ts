import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FARMER_CONTEXT_SCHEMA_VERSION,
  type FarmerContext,
  type FarmerContextStore,
} from './types.ts';

export const DEFAULT_FARMER_CONTEXT_DIR = '.farmer_context';

export class FarmerContextStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'FarmerContextStoreError';
    this.code = code;
  }
}

function sanitizeFarmerFileKey(farmerId: string): string {
  const safe = farmerId.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!safe) {
    throw new FarmerContextStoreError('INVALID_FARMER_ID', 'Farmer ID must be non-empty.');
  }
  return safe;
}

export class InMemoryFarmerContextStore implements FarmerContextStore {
  private readonly store = new Map<string, FarmerContext>();

  async get(farmerId: string): Promise<FarmerContext | undefined> {
    const existing = this.store.get(farmerId);
    return existing ? structuredClone(existing) : undefined;
  }

  async set(context: FarmerContext): Promise<void> {
    this.store.set(context.farmerId, structuredClone(context));
  }

  async delete(farmerId: string): Promise<void> {
    this.store.delete(farmerId);
  }
}

export class JsonFileFarmerContextStore implements FarmerContextStore {
  private readonly dirPath: string;

  constructor(dirPath = DEFAULT_FARMER_CONTEXT_DIR) {
    this.dirPath = dirPath;
  }

  private filePathFor(farmerId: string): string {
    return join(this.dirPath, `${sanitizeFarmerFileKey(farmerId)}.json`);
  }

  async get(farmerId: string): Promise<FarmerContext | undefined> {
    const filePath = this.filePathFor(farmerId);
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as FarmerContext;
      if (!parsed || typeof parsed !== 'object' || parsed.farmerId !== farmerId) {
        throw new FarmerContextStoreError(
          'CORRUPT_CONTEXT_FILE',
          'Stored farmer context file is invalid.',
        );
      }
      if (parsed.schemaVersion !== FARMER_CONTEXT_SCHEMA_VERSION) {
        throw new FarmerContextStoreError(
          'UNSUPPORTED_SCHEMA_VERSION',
          `Unsupported farmer context schema version: ${String(parsed.schemaVersion)}.`,
        );
      }
      return parsed;
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: string }).code === 'ENOENT'
      ) {
        return undefined;
      }
      if (error instanceof FarmerContextStoreError) {
        throw error;
      }
      throw new FarmerContextStoreError(
        'CONTEXT_READ_FAILED',
        'Unable to read stored farmer context.',
      );
    }
  }

  async set(context: FarmerContext): Promise<void> {
    const filePath = this.filePathFor(context.farmerId);
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await mkdir(this.dirPath, { recursive: true });
      await writeFile(tmpPath, JSON.stringify(context, null, 2), 'utf8');
      await rename(tmpPath, filePath);
    } catch {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw new FarmerContextStoreError(
        'CONTEXT_WRITE_FAILED',
        'Unable to persist farmer context.',
      );
    }
  }

  async delete(farmerId: string): Promise<void> {
    const filePath = this.filePathFor(farmerId);
    try {
      await rm(filePath, { force: true });
    } catch {
      throw new FarmerContextStoreError(
        'CONTEXT_DELETE_FAILED',
        'Unable to delete farmer context.',
      );
    }
  }
}
