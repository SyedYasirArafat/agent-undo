import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeRelativePath, isIgnoredPath } from '../domain/policies.ts';
import type { ClockPort, PruneResult, SnapshotCreateOptions, SnapshotPort } from '../domain/ports.ts';
import type { CheckpointRecord, FileDiff } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

interface FsManifestEntry {
  sha256: string;
  mode: number;
}

interface FsManifestFile {
  record: CheckpointRecord;
  files: Record<string, FsManifestEntry>;
}

export class FsSnapshotAdapter implements SnapshotPort {
  readonly backend = 'fs' as const;
  private readonly rootDir: string;
  private readonly metaDir: string;
  private readonly blobsDir: string;
  private readonly clock: ClockPort;

  constructor(rootDir: string, clock: ClockPort) {
    this.rootDir = path.resolve(rootDir);
    this.metaDir = path.join(this.rootDir, '.agent-undo', 'checkpoints');
    this.blobsDir = path.join(this.rootDir, '.agent-undo', 'blobs');
    this.clock = clock;
  }

  private async walkFiles(ignorePatterns: string[]): Promise<Map<string, FsManifestEntry & { absPath: string }>> {
    const result = new Map<string, FsManifestEntry & { absPath: string }>();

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
          const stat = await fs.stat(abs);
          const data = await fs.readFile(abs);
          const sha256 = crypto.createHash('sha256').update(data).digest('hex');
          result.set(rel, { sha256, mode: stat.mode & 0o777, absPath: abs });
        }
      }
    };

    await walk(this.rootDir);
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

    for (const [rel, entry] of current.entries()) {
      const blobPath = path.join(this.blobsDir, entry.sha256);
      try {
        await fs.access(blobPath);
      } catch {
        const content = await fs.readFile(entry.absPath);
        await fs.writeFile(blobPath, content);
      }
      files[rel] = { sha256: entry.sha256, mode: entry.mode };
    }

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
        const content = await fs.readFile(blobPath);
        await fs.mkdir(path.dirname(absTarget), { recursive: true });
        await fs.writeFile(absTarget, content);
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
      for (const rel of [...currentDiff.modified, ...currentDiff.deleted]) {
        const safeRel = assertSafeRelativePath(this.rootDir, rel);
        await restoreOne(safeRel);
      }
      for (const rel of currentDiff.added) {
        const safeRel = assertSafeRelativePath(this.rootDir, rel);
        await restoreOne(safeRel);
      }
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
    for (const sha of blobEntries) {
      if (referenced.has(sha)) continue;
      const blobPath = path.join(this.blobsDir, sha);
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
    let blobBytes = 0;
    for (const sha of blobEntries) {
      try {
        const stat = await fs.stat(path.join(this.blobsDir, sha));
        blobBytes += stat.size;
      } catch {
        // Ignore missing entry
      }
    }
    return { blobCount: blobEntries.length, blobBytes };
  }
}
