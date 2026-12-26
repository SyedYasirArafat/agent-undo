import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertSafeRelativePath, isIgnoredPath } from '../domain/policies.ts';
import type { ClockPort, SnapshotCreateOptions, SnapshotPort } from '../domain/ports.ts';
import type { CheckpointRecord, FileDiff } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

const execFileAsync = promisify(execFile);

/**
 * Non-destructive git snapshot adapter.
 *
 * Uses an isolated temporary GIT_INDEX_FILE so creating checkpoints, diffing,
 * and restoring files never mutates HEAD, the active branch, or the user's
 * real staging index (.git/index).
 */
export class GitSnapshotAdapter implements SnapshotPort {
  readonly backend = 'git' as const;
  private readonly rootDir: string;
  private readonly metaDir: string;
  private readonly clock: ClockPort;

  constructor(rootDir: string, clock: ClockPort) {
    this.rootDir = path.resolve(rootDir);
    this.metaDir = path.join(this.rootDir, '.agent-undo', 'checkpoints');
    this.clock = clock;
  }

  private async git(
    args: string[],
    options?: { env?: Record<string, string | undefined>; allowFailure?: boolean; encoding?: 'utf8' | 'buffer' },
  ): Promise<{ stdout: string | Buffer; stderr: string; exitCode: number }> {
    try {
      const result = await execFileAsync('git', args, {
        cwd: this.rootDir,
        env: { ...process.env, ...options?.env },
        maxBuffer: 32 * 1024 * 1024,
        encoding: options?.encoding ?? 'utf8',
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr.toString(),
        exitCode: 0,
      };
    } catch (error) {
      const err = error as { code?: number; stdout?: string | Buffer; stderr?: string | Buffer; message: string };
      if (options?.allowFailure) {
        return {
          stdout: err.stdout ?? (options.encoding === 'buffer' ? Buffer.alloc(0) : ''),
          stderr: err.stderr ? err.stderr.toString() : err.message,
          exitCode: typeof err.code === 'number' ? err.code : 1,
        };
      }
      const errText = err.stderr?.toString() || err.message;
      const isReadOnly = /read-only file system/i.test(errText);
      throw new UndoError('SNAPSHOT_ERROR', `git ${args.join(' ')} failed: ${errText}`, {
        suggestion: isReadOnly
          ? '.git is mounted read-only in this environment. Switch to fs-snapshot (`agent-undo init --profile fs-snapshot --force`) or run outside the read-only sandbox.'
          : undefined,
      });
    }
  }

  private async withTempIndex<T>(fn: (indexFile: string) => Promise<T>): Promise<T> {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-undo-idx-'));
    const indexFile = path.join(tmpDir, 'index');
    try {
      return await fn(indexFile);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  private async snapshotCurrentTree(indexFile: string): Promise<string> {
    const env = { GIT_INDEX_FILE: indexFile };
    await this.git(['add', '-A', '--', '.', ':(exclude).agent-undo'], { env });
    const { stdout } = await this.git(['write-tree'], { env });
    return stdout.toString('utf8').trim();
  }

  private metaPath(id: string): string {
    return path.join(this.metaDir, `${id}.json`);
  }

  private async readMeta(id: string): Promise<CheckpointRecord | null> {
    try {
      const raw = await fs.readFile(this.metaPath(id), 'utf8');
      const parsed = JSON.parse(raw) as CheckpointRecord | { record: CheckpointRecord };
      const record = 'record' in parsed ? parsed.record : parsed;
      return record.backend === 'git' ? record : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async create(options: SnapshotCreateOptions): Promise<CheckpointRecord> {
    await fs.mkdir(this.metaDir, { recursive: true });
    const headCheck = await this.git(['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
    const baseHead = headCheck.exitCode === 0 ? headCheck.stdout.toString('utf8').trim() : undefined;

    const commitSha = await this.withTempIndex(async (indexFile) => {
      const treeSha = await this.snapshotCurrentTree(indexFile);
      const commitArgs = ['commit-tree', treeSha, '-m', `agent-undo: ${options.label}`];
      if (baseHead) {
        commitArgs.push('-p', baseHead);
      }
      const { stdout } = await this.git(commitArgs);
      return stdout.toString('utf8').trim();
    });

    const ref = `refs/agent-undo/${options.id}`;
    await this.git(['update-ref', ref, commitSha]);

    const lsOut = await this.git(['ls-tree', '-r', '--name-only', '-z', commitSha]);
    const fileCount = lsOut.stdout.toString('utf8').split('\0').filter(Boolean).length;

    const record: CheckpointRecord = {
      id: options.id,
      backend: 'git',
      label: options.label,
      createdAt: this.clock.nowIso(),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      tags: options.tags ?? [],
      kind: options.kind,
      ref,
      ...(baseHead ? { baseHead } : {}),
      fileCount,
    };

    await fs.writeFile(this.metaPath(options.id), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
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
      const parsed = JSON.parse(raw) as CheckpointRecord | { record: CheckpointRecord };
      const record = 'record' in parsed ? parsed.record : parsed;
      if (record.backend === 'git') {
        records.push(record);
      }
    }
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<CheckpointRecord | null> {
    return this.readMeta(id);
  }

  async diff(id: string, _ignorePatterns: string[]): Promise<FileDiff> {
    const record = await this.readMeta(id);
    if (!record) {
      throw new UndoError('NOT_FOUND', `Git checkpoint "${id}" not found.`);
    }

    const raw = await this.withTempIndex(async (indexFile) => {
      const currentTreeSha = await this.snapshotCurrentTree(indexFile);
      const { stdout } = await this.git([
        'diff-tree',
        '-r',
        '--no-commit-id',
        '--name-status',
        '-z',
        record.ref,
        currentTreeSha,
      ]);
      return stdout.toString('utf8');
    });

    const parts = raw.split('\0').filter((part) => part.length > 0);
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];

    for (let i = 0; i < parts.length; i += 2) {
      const status = parts[i];
      const filePath = parts[i + 1];
      if (!filePath) continue;
      if (status.startsWith('A')) added.push(filePath);
      else if (status.startsWith('D')) deleted.push(filePath);
      else modified.push(filePath);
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
    const record = await this.readMeta(id);
    if (!record) {
      throw new UndoError('NOT_FOUND', `Git checkpoint "${id}" not found.`);
    }

    const restoredPaths: string[] = [];
    const removedPaths: string[] = [];

    if (options.paths && options.paths.length > 0) {
      for (const candidate of options.paths) {
        const safeRel = assertSafeRelativePath(this.rootDir, candidate);
        const existsInRef = await this.git(['cat-file', '-e', `${record.ref}:${safeRel}`], { allowFailure: true });
        const absTarget = path.join(this.rootDir, safeRel);
        if (existsInRef.exitCode === 0) {
          const contentRes = await this.git(['show', `${record.ref}:${safeRel}`], { encoding: 'buffer' });
          await fs.mkdir(path.dirname(absTarget), { recursive: true });
          await fs.writeFile(absTarget, contentRes.stdout as Buffer);
          const modeRes = await this.git(['ls-tree', record.ref, '--', safeRel]);
          const modePrefix = modeRes.stdout.toString('utf8').split(' ')[0];
          if (modePrefix === '100755') {
            await fs.chmod(absTarget, 0o755);
          }
          restoredPaths.push(safeRel);
        } else {
          try {
            await fs.unlink(absTarget);
            removedPaths.push(safeRel);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      }
      restoredPaths.sort();
      removedPaths.sort();
      return { restoredPaths, removedPaths };
    }

    const currentDiff = await this.diff(id, options.ignorePatterns);

    await this.withTempIndex(async (indexFile) => {
      const env = { GIT_INDEX_FILE: indexFile };
      await this.git(['read-tree', record.ref], { env });
      await this.git(['checkout-index', '--force', '--all'], { env });
    });

    for (const rel of [...currentDiff.modified, ...currentDiff.deleted]) {
      restoredPaths.push(rel);
    }

    for (const rel of currentDiff.added) {
      if (isIgnoredPath(rel, ['.git', '.agent-undo'])) continue;
      const safeRel = assertSafeRelativePath(this.rootDir, rel);
      const absTarget = path.join(this.rootDir, safeRel);
      try {
        await fs.unlink(absTarget);
        removedPaths.push(safeRel);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }

    restoredPaths.sort();
    removedPaths.sort();
    return { restoredPaths, removedPaths };
  }

  async prune(keepLatest: number): Promise<string[]> {
    const all = await this.list();
    if (keepLatest < 0 || all.length <= keepLatest) {
      return [];
    }
    const toRemove = all.slice(0, all.length - keepLatest);
    const removedIds: string[] = [];
    for (const record of toRemove) {
      await this.git(['update-ref', '-d', record.ref], { allowFailure: true });
      await fs.rm(this.metaPath(record.id), { force: true });
      removedIds.push(record.id);
    }
    return removedIds;
  }
}
