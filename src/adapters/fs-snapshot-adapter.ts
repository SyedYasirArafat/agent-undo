import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeRelativePath, isIgnoredPath } from '../domain/policies.ts';
import type { ClockPort, PruneResult, SnapshotCreateOptions, SnapshotPort } from '../domain/ports.ts';
import type { CheckpointRecord, FileDiff } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

interface FsManifestEntry {
  sha256: string;
  mode: number;
  size?: number;
  mtimeMs?: number;
}

interface FsManifestFile {
  record: CheckpointRecord;
  files: Record<string, FsManifestEntry>;
}

interface StatCacheEntry {
  sha256: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

interface WalkedFileEntry extends FsManifestEntry {
  absPath: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

const HASH_CONCURRENCY = 8;
// Avoid trusting a cached hash when the file was modified right around the scan
// (prevents racy-clean misses when scripts rewrite same-length content quickly).
const RACY_WINDOW_MS = 1_000;

async function hashFileStreaming(absPath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(absPath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function copyFileAtomic(srcPath: string, destPath: string): Promise<void> {
  const dir = path.dirname(destPath);
  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    await fs.copyFile(srcPath, tmpPath);
    await fs.rename(tmpPath, destPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      await worker(items[idx]);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
}

/**
 * Content-addressed filesystem snapshot adapter optimized for large local folders:
 * - Streaming SHA-256 hashing (constant low RAM even for multi-GB files)
 * - `fs.copyFile` + atomic rename for blob storage and restore (zero double-read)
 * - Racy-safe stat cache (size + mtimeMs + ctimeMs + ino) to skip unchanged files
 * - Bounded parallel hashing across many files
 */
export class FsSnapshotAdapter implements SnapshotPort {
  readonly backend = 'fs' as const;
  private readonly rootDir: string;
  private readonly metaDir: string;
  private readonly blobsDir: string;
  private readonly statCachePath: string;
  private readonly clock: ClockPort;

  constructor(rootDir: string, clock: ClockPort) {
    this.rootDir = path.resolve(rootDir);
    this.metaDir = path.join(this.rootDir, '.agent-undo', 'checkpoints');
    this.blobsDir = path.join(this.rootDir, '.agent-undo', 'blobs');
    this.statCachePath = path.join(this.rootDir, '.agent-undo', 'stat-cache.json');
    this.clock = clock;
  }

  private async readStatCache(): Promise<Record<string, StatCacheEntry>> {
    try {
      const raw = await fs.readFile(this.statCachePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, StatCacheEntry>;
      }
      return {};
    } catch {
      // Missing or corrupt cache is harmless — fall back to fresh hashing.
      return {};
    }
  }

  private async writeStatCache(cache: Record<string, StatCacheEntry>): Promise<void> {
    await fs.mkdir(path.dirname(this.statCachePath), { recursive: true });
    const tmpPath = `${this.statCachePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      await fs.writeFile(tmpPath, JSON.stringify(cache), 'utf8');
      await fs.rename(tmpPath, this.statCachePath);
    } catch {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  private async walkFiles(ignorePatterns: string[]): Promise<Map<string, WalkedFileEntry>> {
    const discovered: Array<{ rel: string; abs: string }> = [];

    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        const rel = path.relative(this.rootDir, abs).replaceAll('\\', '/');
        if (isIgnoredPath(rel, ignorePatterns)) continue;

        if (entry.isDirectory()) {
          await walk(abs);
        } else if (entry.isFile()) {
          discovered.push({ rel, abs });
        }
      }
    };

    await walk(this.rootDir);

    const prevCache = await this.readStatCache();
    const nextCache: Record<string, StatCacheEntry> = {};
    const result = new Map<string, WalkedFileEntry>();
    const scanStartedMs = Date.now();
    let cacheDirty = false;

    await mapWithConcurrency(discovered, HASH_CONCURRENCY, async ({ rel, abs }) => {
      let stat;
      try {
        stat = await fs.stat(abs);
      } catch {
        return;
      }

      const cached = prevCache[rel];
      const isRacy = Math.abs(scanStartedMs - stat.mtimeMs) < RACY_WINDOW_MS;
      let sha256: string;

      if (
        cached &&
        !isRacy &&
        cached.size === stat.size &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.ctimeMs === stat.ctimeMs &&
        cached.ino === stat.ino
      ) {
        sha256 = cached.sha256;
      } else {
        sha256 = await hashFileStreaming(abs);
        cacheDirty = true;
      }

      if (!isRacy) {
        nextCache[rel] = {
          sha256,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          ino: stat.ino,
        };
      }

      result.set(rel, {
        sha256,
        mode: stat.mode & 0o777,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        absPath: abs,
      });
    });

    if (cacheDirty || Object.keys(prevCache).length !== Object.keys(nextCache).length) {
      await this.writeStatCache(nextCache);
    }

    return result;
  }

  private manifestPath(id: string): string {
    return path.join(this.metaDir, `${id}.json`);
  }

  private async readManifest(id: string): Promise<FsManifestFile | null> {
    try {
      const raw = await fs.readFile(this.manifestPath(id), 'utf8');
      return JSON.parse(raw) as FsManifestFile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async create(options: SnapshotCreateOptions): Promise<CheckpointRecord> {
    await fs.mkdir(this.metaDir, { recursive: true });
    await fs.mkdir(this.blobsDir, { recursive: true });

    const current = await this.walkFiles(options.ignorePatterns);
    const files: Record<string, FsManifestEntry> = {};
    const entries = [...current.entries()];

    await mapWithConcurrency(entries, HASH_CONCURRENCY, async ([rel, entry]) => {
      const blobPath = path.join(this.blobsDir, entry.sha256);
      try {
        await fs.access(blobPath);
      } catch {
        await copyFileAtomic(entry.absPath, blobPath);
      }
      files[rel] = {
        sha256: entry.sha256,
        mode: entry.mode,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
      };
    });

    const record: CheckpointRecord = {
      id: options.id,
      backend: 'fs',
      label: options.label,
      createdAt: this.clock.nowIso(),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      tags: options.tags ?? [],
      kind: options.kind,
      ref: `fs:${options.id}`,
      fileCount: Object.keys(files).length,
    };

    const manifest: FsManifestFile = { record, files };
    await fs.writeFile(this.manifestPath(options.id), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return record;
  }

  async list(): Promise<CheckpointRecord[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.metaDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }

    const records: CheckpointRecord[] = [];
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      const raw = await fs.readFile(path.join(this.metaDir, file), 'utf8');
      const parsed = JSON.parse(raw) as FsManifestFile | CheckpointRecord;
      const record = 'record' in parsed ? parsed.record : parsed;
      if (record.backend === 'fs') {
        records.push(record);
      }
    }
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<CheckpointRecord | null> {
    const manifest = await this.readManifest(id);
    if (!manifest || !manifest.record || manifest.record.backend !== 'fs') {
      return null;
    }
    return manifest.record;
  }

  async diff(id: string, ignorePatterns: string[]): Promise<FileDiff> {
    const manifest = await this.readManifest(id);
    if (!manifest) {
      throw new UndoError('NOT_FOUND', `FS checkpoint "${id}" not found.`);
    }

    const current = await this.walkFiles(ignorePatterns);
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];

    for (const [rel, currentEntry] of current.entries()) {
      const saved = manifest.files[rel];
      if (!saved) {
        added.push(rel);
      } else if (saved.sha256 !== currentEntry.sha256) {
        modified.push(rel);
      }
    }

    for (const rel of Object.keys(manifest.files)) {
      if (!current.has(rel)) {
        deleted.push(rel);
      }
    }

    added.sort();
    modified.sort();
    deleted.sort();
    return { added, modified, deleted };
  }

  async restore(
    id: string,
    options: { paths?: string[]; ignorePatterns: string[] },
  ): Promise<{ restoredPaths: string[]; removedPaths: string[] }> {
    const manifest = await this.readManifest(id);
    if (!manifest) {
      throw new UndoError('NOT_FOUND', `FS checkpoint "${id}" not found.`);
    }

    const restoredPaths: string[] = [];
    const removedPaths: string[] = [];

    const restoreOne = async (safeRel: string): Promise<void> => {
      const saved = manifest.files[safeRel];
      const absTarget = path.join(this.rootDir, safeRel);
      if (saved) {
        const blobPath = path.join(this.blobsDir, saved.sha256);
        await fs.mkdir(path.dirname(absTarget), { recursive: true });
        await copyFileAtomic(blobPath, absTarget);
        await fs.chmod(absTarget, saved.mode);
        restoredPaths.push(safeRel);
      } else {
        try {
          await fs.unlink(absTarget);
          removedPaths.push(safeRel);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    };

    if (options.paths && options.paths.length > 0) {
      for (const candidate of options.paths) {
        const safeRel = assertSafeRelativePath(this.rootDir, candidate);
        await restoreOne(safeRel);
      }
    } else {
      const currentDiff = await this.diff(id, options.ignorePatterns);
      const targets = [...currentDiff.modified, ...currentDiff.deleted, ...currentDiff.added];
      await mapWithConcurrency(targets, HASH_CONCURRENCY, async (rel) => {
        const safeRel = assertSafeRelativePath(this.rootDir, rel);
        await restoreOne(safeRel);
      });
    }

    restoredPaths.sort();
    removedPaths.sort();
    return { restoredPaths, removedPaths };
  }

  async prune(keepLatest: number): Promise<string[]> {
    const res = await this.gc(keepLatest);
    return res.prunedIds;
  }

  async gc(keepLatest: number): Promise<PruneResult> {
    const all = await this.list();
    const prunedIds: string[] = [];
    if (keepLatest >= 0 && all.length > keepLatest) {
      const toRemove = all.slice(0, all.length - keepLatest);
      for (const record of toRemove) {
        await fs.rm(this.manifestPath(record.id), { force: true });
        prunedIds.push(record.id);
      }
    }

    // Collect every blob SHA still referenced by remaining manifests.
    const referenced = new Set<string>();
    let metaEntries: string[] = [];
    try {
      metaEntries = await fs.readdir(this.metaDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const file of metaEntries) {
      if (!file.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(this.metaDir, file), 'utf8');
        const parsed = JSON.parse(raw) as FsManifestFile | CheckpointRecord;
        if ('files' in parsed && parsed.files) {
          for (const entry of Object.values(parsed.files)) {
            referenced.add(entry.sha256);
          }
        }
      } catch {
        // Ignore unreadable manifest during GC scan
      }
    }

    let removedBlobs = 0;
    let reclaimedBytes = 0;
    let blobEntries: string[] = [];
    try {
      blobEntries = await fs.readdir(this.blobsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const name of blobEntries) {
      if (!name.startsWith('.tmp-') && referenced.has(name)) continue;
      const blobPath = path.join(this.blobsDir, name);
      try {
        const stat = await fs.stat(blobPath);
        await fs.unlink(blobPath);
        removedBlobs += 1;
        reclaimedBytes += stat.size;
      } catch {
        // Ignore already-deleted blob
      }
    }

    return { prunedIds, removedBlobs, reclaimedBytes };
  }

  async getBlobStats(): Promise<{ blobCount: number; blobBytes: number }> {
    let blobEntries: string[] = [];
    try {
      blobEntries = await fs.readdir(this.blobsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { blobCount: 0, blobBytes: 0 };
      }
      throw error;
    }
    let blobCount = 0;
    let blobBytes = 0;
    for (const name of blobEntries) {
      if (name.startsWith('.tmp-')) continue;
      try {
        const stat = await fs.stat(path.join(this.blobsDir, name));
        blobCount += 1;
        blobBytes += stat.size;
      } catch {
        // Ignore missing entry
      }
    }
    return { blobCount, blobBytes };
  }
}
