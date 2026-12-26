import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertSafeRelativePath,
  classifyReversibility,
  recommendProfile,
  resolveSnapshotBackend,
} from '../../src/domain/policies.ts';
import { UndoError } from '../../src/domain/types.ts';
import { createCheckpoint } from '../../src/use-cases/create-checkpoint.ts';
import { runDoctor } from '../../src/use-cases/doctor.ts';
import { initProject } from '../../src/use-cases/init-project.ts';
import { recordAction } from '../../src/use-cases/record-action.ts';
import { rollbackCheckpoint } from '../../src/use-cases/rollback-checkpoint.ts';
import { runSaga } from '../../src/use-cases/run-saga.ts';
import { undoLast } from '../../src/use-cases/undo-last.ts';
import {
  FakeClock,
  FakeCommandRunner,
  InMemoryConfigStore,
  InMemoryEventStore,
  InMemorySnapshotAdapter,
} from '../helpers/in-memory-adapters.ts';

test('classifyReversibility accurately categorizes commands', () => {
  assert.equal(classifyReversibility('rm -rf ./data').tier, 'irreversible');
  assert.equal(classifyReversibility('git push origin main --force').tier, 'irreversible');
  assert.equal(classifyReversibility('DROP TABLE users;').tier, 'irreversible');
  assert.equal(classifyReversibility('terraform destroy -auto-approve').tier, 'irreversible');
  assert.equal(classifyReversibility('npm install lodash').tier, 'compensatable');
  assert.equal(classifyReversibility('prisma migrate deploy').tier, 'compensatable');
  assert.equal(classifyReversibility('echo hello').tier, 'reversible');
});

test('recommendProfile chooses right profile across all 5 project archetypes', () => {
  const base = {
    rootDir: '/p',
    isGitRepo: false,
    isGitWritable: false,
    hasCommits: false,
    isDirtyGit: false,
    hasPackageJson: false,
    hasMigrationsOrDb: false,
    hasInfraOrDeploy: false,
    hasApiOrExternalSdk: false,
    hasMcpConfig: false,
    hasHooksOrAgentsDir: false,
    hasDocsOnly: false,
    hasComplianceKeywords: false,
    hasGitignoreForAgentUndo: true,
    detectedFiles: [],
    totalSampledFiles: 5,
  };

  assert.equal(recommendProfile({ ...base, isGitRepo: true, isGitWritable: true }).recommendedProfile, 'git-snapshot');
  assert.equal(recommendProfile({ ...base, isGitRepo: false }).recommendedProfile, 'fs-snapshot');
  assert.equal(
    recommendProfile({ ...base, isGitRepo: false, hasDocsOnly: true, hasComplianceKeywords: true }).recommendedProfile,
    'event-journal',
  );
  assert.equal(
    recommendProfile({ ...base, isGitRepo: false, hasMigrationsOrDb: true }).recommendedProfile,
    'saga-compensator',
  );
  const full = recommendProfile({
    ...base,
    isGitRepo: true,
    isGitWritable: true,
    hasInfraOrDeploy: true,
    hasMcpConfig: true,
  });
  assert.equal(full.recommendedProfile, 'full-stack');
  assert.ok(full.recommendedDeliveryModes.includes('mcp'));
  assert.ok(full.recommendedDeliveryModes.includes('hooks'));

  // Read-only .git automatically falls back to fs snapshot backend
  assert.equal(resolveSnapshotBackend('full-stack', true, false), 'fs');
  assert.equal(resolveSnapshotBackend('git-snapshot', true, false), 'fs');
  const roRec = recommendProfile({ ...base, isGitRepo: true, isGitWritable: false });
  assert.equal(roRec.suggestedConfig.snapshotBackend, 'fs');
  assert.ok(roRec.rationale.some((r) => r.includes('read-only')));
});

test('assertSafeRelativePath rejects traversal, absolute paths, and protected dirs', () => {
  assert.equal(assertSafeRelativePath('/repo', 'src/index.ts'), 'src/index.ts');
  assert.throws(() => assertSafeRelativePath('/repo', '../etc/passwd'), UndoError);
  assert.throws(() => assertSafeRelativePath('/repo', '/etc/passwd'), UndoError);
  assert.throws(() => assertSafeRelativePath('/repo', '.git/config'), UndoError);
  assert.throws(() => assertSafeRelativePath('/repo', '.agent-undo/config.json'), UndoError);
});

test('createCheckpoint + rollbackCheckpoint supports dry-run and safety backup for undo-of-undo', async () => {
  const clock = new FakeClock();
  const configStore = new InMemoryConfigStore({ isGitRepo: true });
  const eventStore = new InMemoryEventStore(clock);
  const snapshotPort = new InMemorySnapshotAdapter('git', clock, { 'a.txt': 'v1' });

  await initProject({ configStore, eventStore, clock }, { profile: 'full-stack' });
  const { checkpoint } = await createCheckpoint(
    { configStore, snapshotPort, eventStore, clock },
    { label: 'before edit' },
  );

  snapshotPort.files['a.txt'] = 'v2';
  snapshotPort.files['new.txt'] = 'created';

  const preview = await rollbackCheckpoint(
    { configStore, snapshotPort, eventStore, clock },
    { checkpointId: checkpoint.id, dryRun: true },
  );
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.diff.modified, ['a.txt']);
  assert.deepEqual(preview.diff.added, ['new.txt']);
  assert.equal(snapshotPort.files['a.txt'], 'v2');

  const applied = await rollbackCheckpoint(
    { configStore, snapshotPort, eventStore, clock },
    { checkpointId: checkpoint.id },
  );
  assert.ok(applied.safetyCheckpointId);
  assert.equal(snapshotPort.files['a.txt'], 'v1');
  assert.equal('new.txt' in snapshotPort.files, false);

  // Undo the rollback using the auto-safety checkpoint!
  await rollbackCheckpoint(
    { configStore, snapshotPort, eventStore, clock },
    { checkpointId: applied.safetyCheckpointId! },
  );
  assert.equal(snapshotPort.files['a.txt'], 'v2');
  assert.equal(snapshotPort.files['new.txt'], 'created');
});

test('recordAction is idempotent by eventId and enforces optimistic concurrency', async () => {
  const clock = new FakeClock();
  const configStore = new InMemoryConfigStore({ isGitRepo: false, hasDocsOnly: true, hasComplianceKeywords: true });
  const eventStore = new InMemoryEventStore(clock);

  await initProject({ configStore, eventStore, clock }, { profile: 'event-journal' });
  const first = await recordAction({ configStore, eventStore, clock }, { action: 'read doc', eventId: 'evt-fixed' });
  const dup = await recordAction({ configStore, eventStore, clock }, { action: 'read doc', eventId: 'evt-fixed' });
  assert.equal(first.event.version, dup.event.version);
  assert.equal(eventStore.events.length, 2); // init + 1 action

  await assert.rejects(
    () => recordAction({ configStore, eventStore, clock }, { action: 'stale write', expectedVersion: 1 }),
    (err: unknown) => err instanceof UndoError && err.code === 'CONFLICT',
  );
});

test('runSaga compensates completed steps in strict reverse order on failure', async () => {
  const clock = new FakeClock();
  const configStore = new InMemoryConfigStore({ isGitRepo: false, hasMigrationsOrDb: true });
  const eventStore = new InMemoryEventStore(clock);
  const runner = new FakeCommandRunner((cmd) => {
    if (cmd === 'do-3') return { exitCode: 1, stderr: 'boom' };
    return { exitCode: 0 };
  });

  await initProject({ configStore, eventStore, clock }, { profile: 'saga-compensator' });
  const result = await runSaga(
    { configStore, snapshotPort: null, eventStore, commandRunner: runner, clock },
    {
      cwd: '/virtual/project',
      definition: {
        name: 'deploy',
        steps: [
          { name: 's1', reversibility: 'compensatable', action: 'do-1', compensate: 'undo-1' },
          { name: 's2', reversibility: 'compensatable', action: 'do-2', compensate: 'undo-2' },
          { name: 's3', reversibility: 'compensatable', action: 'do-3', compensate: 'undo-3' },
          { name: 's4', reversibility: 'compensatable', action: 'do-4', compensate: 'undo-4' },
        ],
      },
    },
  );

  assert.equal(result.status, 'ROLLED_BACK');
  assert.deepEqual(runner.executed, ['do-1', 'do-2', 'do-3', 'undo-2', 'undo-1']);
  assert.equal(result.steps[3].status, 'SKIPPED');
});

test('runSaga blocks unconfirmed irreversible steps and reports failed compensations', async () => {
  const clock = new FakeClock();
  const configStore = new InMemoryConfigStore({ isGitRepo: false, hasInfraOrDeploy: true });
  const eventStore = new InMemoryEventStore(clock);
  const runner = new FakeCommandRunner((cmd) => {
    if (cmd === 'step-2' || cmd === 'undo-1') return { exitCode: 1, stderr: 'failed' };
    return { exitCode: 0 };
  });

  await initProject({ configStore, eventStore, clock }, { profile: 'saga-compensator' });

  await assert.rejects(
    () =>
      runSaga(
        { configStore, snapshotPort: null, eventStore, commandRunner: runner, clock },
        {
          cwd: '/virtual/project',
          definition: {
            name: 'danger',
            steps: [{ name: 'nuke', reversibility: 'irreversible', action: 'terraform destroy' }],
          },
        },
      ),
    (err: unknown) => err instanceof UndoError && err.code === 'IRREVERSIBLE_BLOCKED',
  );

  const partial = await runSaga(
    { configStore, snapshotPort: null, eventStore, commandRunner: runner, clock },
    {
      cwd: '/virtual/project',
      definition: {
        name: 'partial-fail',
        steps: [
          { name: 's1', reversibility: 'compensatable', action: 'step-1', compensate: 'undo-1' },
          { name: 's2', reversibility: 'compensatable', action: 'step-2', compensate: 'undo-2' },
        ],
      },
    },
  );
  assert.equal(partial.status, 'COMPENSATION_INCOMPLETE');
  assert.equal(partial.manualRemediation.length, 1);
  assert.match(partial.manualRemediation[0], /undo-1/);
});

test('undoLast compensates latest completed saga when snapshots are disabled', async () => {
  const clock = new FakeClock();
  const configStore = new InMemoryConfigStore({ isGitRepo: false, hasMigrationsOrDb: true });
  const eventStore = new InMemoryEventStore(clock);
  const runner = new FakeCommandRunner(() => ({ exitCode: 0 }));

  await initProject({ configStore, eventStore, clock }, { profile: 'saga-compensator' });
  await runSaga(
    { configStore, snapshotPort: null, eventStore, commandRunner: runner, clock },
    {
      cwd: '/virtual/project',
      definition: {
        name: 'migrate',
        steps: [{ name: 'up', reversibility: 'compensatable', action: 'migrate up', compensate: 'migrate down' }],
      },
    },
  );

  const undone = await undoLast(
    { configStore, snapshotPort: null, eventStore, commandRunner: runner, clock },
    { cwd: '/virtual/project' },
  );
  assert.equal(undone.mode, 'saga');
  assert.equal(undone.saga.status, 'ROLLED_BACK');
  assert.deepEqual(runner.executed, ['migrate up', 'migrate down']);
});

test('selective rollback dry-run scopes diff to requested paths and doctor flags warnings', async () => {
  const clock = new FakeClock();
  const configStore = new InMemoryConfigStore({
    isGitRepo: true,
    isGitWritable: false,
    hasGitignoreForAgentUndo: false,
  });
  const eventStore = new InMemoryEventStore(clock);
  const snapshotPort = new InMemorySnapshotAdapter('fs', clock, { 'a.txt': 'v1', 'b.txt': 'v1' });

  await initProject({ configStore, eventStore, clock }, { profile: 'full-stack' });
  const { checkpoint } = await createCheckpoint(
    { configStore, snapshotPort, eventStore, clock },
    { label: 'both v1' },
  );

  snapshotPort.files['a.txt'] = 'v2';
  snapshotPort.files['b.txt'] = 'v2';
  snapshotPort.files['extra.txt'] = 'new';

  const scoped = await rollbackCheckpoint(
    { configStore, snapshotPort, eventStore, clock },
    { checkpointId: checkpoint.id, paths: ['a.txt'], dryRun: true },
  );
  assert.deepEqual(scoped.diff, { added: [], modified: ['a.txt'], deleted: [] });

  const report = await runDoctor({
    configStore,
    snapshotPort,
    eventStore,
    snapshotFallbackReason: '.git/objects is read-only',
  });
  assert.equal(report.healthy, true);
  assert.ok(report.checks.some((c) => c.name === 'gitignore' && c.status === 'warn'));
  assert.ok(report.checks.some((c) => c.name === 'snapshot-fallback' && c.status === 'warn'));
  assert.ok(report.checks.some((c) => c.name === 'event-journal' && c.status === 'ok'));
});
