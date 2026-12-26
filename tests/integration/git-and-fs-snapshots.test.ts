import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createContainer } from '../../src/container.ts';
import { createCheckpoint } from '../../src/use-cases/create-checkpoint.ts';
import { initProject } from '../../src/use-cases/init-project.ts';
import { recordAction } from '../../src/use-cases/record-action.ts';
import { rollbackCheckpoint } from '../../src/use-cases/rollback-checkpoint.ts';
import { runGc } from '../../src/use-cases/run-gc.ts';

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('git-snapshot preserves HEAD, branch, and staged index while restoring tracked & untracked files', async () => {
  const dir = await makeTempDir('agent-undo-git-');
  try {
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: dir });

    await fs.writeFile(path.join(dir, 'tracked.txt'), 'initial\n', 'utf8');
    await fs.writeFile(path.join(dir, 'delete-me.txt'), 'stay\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });

    // Create a staged modification the user wants preserved untouched!
    await fs.writeFile(path.join(dir, 'staged.txt'), 'user staged content\n', 'utf8');
    await execFileAsync('git', ['add', 'staged.txt'], { cwd: dir });

    const headBefore = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
    const indexBefore = (await execFileAsync('git', ['diff', '--cached', '--stat'], { cwd: dir })).stdout;

    let container = await createContainer(dir);
    await initProject(container, { profile: 'full-stack' });
    container = await createContainer(dir);

    const { checkpoint } = await createCheckpoint(container, { label: 'before agent edits' });

    // Mutate tracked, delete file, add untracked file
    await fs.writeFile(path.join(dir, 'tracked.txt'), 'agent broke it\n', 'utf8');
    await fs.unlink(path.join(dir, 'delete-me.txt'));
    await fs.writeFile(path.join(dir, 'untracked-junk.txt'), 'oops\n', 'utf8');

    // HEAD and staged index MUST remain identical after checkpoint
    assert.equal((await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim(), headBefore);
    assert.equal((await execFileAsync('git', ['diff', '--cached', '--stat'], { cwd: dir })).stdout, indexBefore);

    // Selective restore first: only restore tracked.txt
    await rollbackCheckpoint(container, { checkpointId: checkpoint.id, paths: ['tracked.txt'] });
    assert.equal(await fs.readFile(path.join(dir, 'tracked.txt'), 'utf8'), 'initial\n');
    assert.equal(await fs.readFile(path.join(dir, 'untracked-junk.txt'), 'utf8'), 'oops\n');

    // Full restore restores delete-me.txt and removes untracked-junk.txt
    const fullRollback = await rollbackCheckpoint(container, { checkpointId: checkpoint.id });
    assert.ok(fullRollback.safetyCheckpointId);
    assert.equal(await fs.readFile(path.join(dir, 'delete-me.txt'), 'utf8'), 'stay\n');
    await assert.rejects(() => fs.access(path.join(dir, 'untracked-junk.txt')));

    // HEAD and staged index STILL untouched!
    assert.equal((await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim(), headBefore);
    assert.equal((await execFileAsync('git', ['diff', '--cached', '--stat'], { cwd: dir })).stdout, indexBefore);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('git-snapshot works on a freshly initialized repo with zero commits (unborn HEAD)', async () => {
  const dir = await makeTempDir('agent-undo-git-unborn-');
  try {
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    await fs.writeFile(path.join(dir, 'hello.txt'), 'v1\n', 'utf8');

    let container = await createContainer(dir);
    await initProject(container, { profile: 'git-snapshot' });
    container = await createContainer(dir);

    const { checkpoint } = await createCheckpoint(container, { label: 'initial unborn' });
    await fs.writeFile(path.join(dir, 'hello.txt'), 'v2\n', 'utf8');
    await rollbackCheckpoint(container, { checkpointId: checkpoint.id });
    assert.equal(await fs.readFile(path.join(dir, 'hello.txt'), 'utf8'), 'v1\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('fs-snapshot restores non-git workspaces and jsonl event store detects tampering', async () => {
  const dir = await makeTempDir('agent-undo-fs-');
  try {
    await fs.writeFile(path.join(dir, 'notes.md'), 'original notes\n', 'utf8');
    let container = await createContainer(dir);
    await initProject(container, { profile: 'full-stack' });
    container = await createContainer(dir);

    assert.equal(container.snapshotPort?.backend, 'fs');

    const { checkpoint } = await createCheckpoint(container, { label: 'baseline' });
    await fs.writeFile(path.join(dir, 'notes.md'), 'corrupted\n', 'utf8');
    await fs.writeFile(path.join(dir, 'extra.md'), 'extra\n', 'utf8');
    await recordAction(container, { action: 'edit notes.md' });

    await rollbackCheckpoint(container, { checkpointId: checkpoint.id });
    assert.equal(await fs.readFile(path.join(dir, 'notes.md'), 'utf8'), 'original notes\n');
    await assert.rejects(() => fs.access(path.join(dir, 'extra.md')));

    const validBefore = await container.eventStore.verify();
    assert.equal(validBefore.valid, true);
    assert.ok(validBefore.totalEvents >= 4);

    // Tamper with the journal file directly
    const journalPath = path.join(dir, '.agent-undo', 'journal', 'events.jsonl');
    const raw = await fs.readFile(journalPath, 'utf8');
    await fs.writeFile(journalPath, raw.replace('edit notes.md', 'TAMPERED ACTION'), 'utf8');

    const validAfter = await container.eventStore.verify();
    assert.equal(validAfter.valid, false);
    assert.ok(validAfter.errors.length >= 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('fs-snapshot gc removes orphaned blobs while keeping blobs referenced by retained checkpoints', async () => {
  const dir = await makeTempDir('agent-undo-gc-');
  try {
    await fs.writeFile(path.join(dir, 'doc.txt'), 'unique-content-v1-should-be-gc\n', 'utf8');
    let container = await createContainer(dir);
    await initProject(container, { profile: 'fs-snapshot' });
    container = await createContainer(dir);

    await createCheckpoint(container, { label: 'old v1' });

    await fs.writeFile(path.join(dir, 'doc.txt'), 'retained-content-v2\n', 'utf8');
    await createCheckpoint(container, { label: 'new v2' });

    const blobsBefore = await fs.readdir(path.join(dir, '.agent-undo', 'blobs'));
    assert.equal(blobsBefore.length, 2);

    const gcRes = await runGc(container, { keepLatest: 1 });
    assert.equal(gcRes.prunedCheckpoints.length, 1);
    assert.equal(gcRes.removedBlobs, 1);
    assert.ok(gcRes.reclaimedBytes > 0);

    const blobsAfter = await fs.readdir(path.join(dir, '.agent-undo', 'blobs'));
    assert.equal(blobsAfter.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('fs-snapshot streams large binary files, uses stat cache, and handles corrupt cache gracefully', async () => {
  const dir = await makeTempDir('agent-undo-big-fs-');
  try {
    const bigPath = path.join(dir, 'asset.bin');
    const originalBuf = crypto.randomBytes(2 * 1024 * 1024); // 2 MiB binary file
    await fs.writeFile(bigPath, originalBuf);

    // Backdate mtime outside the racy window so stat cache stores this entry cleanly.
    const oldTime = new Date(Date.now() - 10_000);
    await fs.utimes(bigPath, oldTime, oldTime);

    let container = await createContainer(dir);
    await initProject(container, { profile: 'fs-snapshot' });
    container = await createContainer(dir);

    const { checkpoint } = await createCheckpoint(container, { label: 'big binary v1' });

    const statCachePath = path.join(dir, '.agent-undo', 'stat-cache.json');
    const cache = JSON.parse(await fs.readFile(statCachePath, 'utf8')) as Record<string, { sha256: string }>;
    assert.ok(cache['asset.bin']?.sha256);

    // Corrupt stat cache and verify snapshot/diff still succeeds without error.
    await fs.writeFile(statCachePath, '{not valid json', 'utf8');
    const sameDiff = await container.snapshotPort!.diff(checkpoint.id, ['.agent-undo']);
    assert.deepEqual(sameDiff, { added: [], modified: [], deleted: [] });

    // Overwrite binary file with different bytes and restore atomically.
    await fs.writeFile(bigPath, crypto.randomBytes(2 * 1024 * 1024));
    await rollbackCheckpoint(container, { checkpointId: checkpoint.id });
    const restoredBuf = await fs.readFile(bigPath);
    assert.equal(Buffer.compare(restoredBuf, originalBuf), 0);

    // Stale temp blob files are cleaned up by gc.
    await fs.writeFile(path.join(dir, '.agent-undo', 'blobs', '.tmp-stale-123'), 'partial', 'utf8');
    const gcRes = await runGc(container, { keepLatest: 10 });
    assert.equal(gcRes.removedBlobs, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
