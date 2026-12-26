import type { ConfigStorePort, EventStorePort, SnapshotPort } from '../domain/ports.ts';
import type { DoctorCheck, DoctorReport } from '../domain/types.ts';

export interface RunDoctorDeps {
  configStore: ConfigStorePort;
  snapshotPort: SnapshotPort | null;
  eventStore: EventStorePort;
  snapshotFallbackReason?: string;
}

export async function runDoctor(deps: RunDoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  // 1. Node runtime check
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 24) {
    checks.push({
      name: 'node-runtime',
      status: 'ok',
      message: `Node.js ${process.versions.node} supports native TypeScript stripping.`,
    });
  } else {
    checks.push({
      name: 'node-runtime',
      status: 'fail',
      message: `Node.js ${process.versions.node} is older than required >= 24.0.0.`,
      suggestion: 'Upgrade to Node.js 24+.',
    });
  }

  // 2. Workspace signals check
  const signals = await deps.configStore.scanSignals();
  if (signals.isGitRepo) {
    checks.push({
      name: 'git-repository',
      status: signals.isGitWritable ? 'ok' : 'warn',
      message: signals.isGitWritable
        ? 'Git repository detected and .git/objects is writable.'
        : 'Git repository detected, but .git/objects is read-only (fs blob fallback active).',
      suggestion: signals.isGitWritable
        ? undefined
        : 'Use fs-snapshot inside read-only sandboxes, or run outside the sandbox for git ref snapshots.',
    });
  } else {
    checks.push({
      name: 'git-repository',
      status: 'ok',
      message: 'Not a git repository (fs-snapshot backend works without git).',
    });
  }

  // 3. .gitignore check
  checks.push({
    name: 'gitignore',
    status: signals.hasGitignoreForAgentUndo ? 'ok' : 'warn',
    message: signals.hasGitignoreForAgentUndo
      ? '.gitignore excludes .agent-undo/.'
      : '.gitignore does not exclude .agent-undo/.',
    suggestion: signals.hasGitignoreForAgentUndo
      ? undefined
      : 'Add `.agent-undo/` to .gitignore so local checkpoints and journals are never committed accidentally.',
  });

  // 4. Config check
  const config = await deps.configStore.read();
  if (!config) {
    checks.push({
      name: 'config',
      status: 'warn',
      message: 'agent-undo is not initialized in this workspace.',
      suggestion: 'Run `agent-undo detect` then `agent-undo init --profile auto`.',
    });
    return {
      healthy: checks.every((c) => c.status !== 'fail'),
      checks,
      metrics: { checkpointCount: 0, journalEvents: 0 },
    };
  }

  checks.push({
    name: 'config',
    status: 'ok',
    message: `Initialized with profile "${config.profile}" (backend=${config.snapshotBackend}, journal=${config.eventJournalEnabled}, saga=${config.sagaEnabled}).`,
  });

  if (deps.snapshotFallbackReason) {
    checks.push({
      name: 'snapshot-fallback',
      status: 'warn',
      message: deps.snapshotFallbackReason,
    });
  }

  // 5. Checkpoints & blob stats
  let checkpointCount = 0;
  let blobCount: number | undefined;
  let blobBytes: number | undefined;
  if (deps.snapshotPort && config.snapshotBackend !== 'none') {
    const list = await deps.snapshotPort.list();
    checkpointCount = list.length;
    checks.push({
      name: 'checkpoints',
      status: checkpointCount > config.retentionLimit ? 'warn' : 'ok',
      message: `${checkpointCount} checkpoint(s) stored (retention limit: ${config.retentionLimit}).`,
      suggestion: checkpointCount > config.retentionLimit
        ? 'Run `agent-undo gc` to prune expired checkpoints and reclaim space.'
        : undefined,
    });

    const maybeBlobStats = deps.snapshotPort as SnapshotPort & {
      getBlobStats?: () => Promise<{ blobCount: number; blobBytes: number }>;
    };
    if (typeof maybeBlobStats.getBlobStats === 'function') {
      const stats = await maybeBlobStats.getBlobStats();
      blobCount = stats.blobCount;
      blobBytes = stats.blobBytes;
    }
  }

  // 6. Event journal integrity
  let journalEvents = 0;
  if (config.eventJournalEnabled) {
    const verify = await deps.eventStore.verify();
    journalEvents = verify.totalEvents;
    checks.push({
      name: 'event-journal',
      status: verify.valid ? 'ok' : 'fail',
      message: verify.valid
        ? `SHA-256 hash chain valid across ${verify.totalEvents} event(s).`
        : `Journal integrity FAILED with ${verify.errors.length} error(s).`,
      suggestion: verify.valid
        ? undefined
        : 'Inspect .agent-undo/journal/events.jsonl; tampering or corruption detected.',
    });
  }

  return {
    healthy: checks.every((c) => c.status !== 'fail'),
    checks,
    metrics: {
      checkpointCount,
      journalEvents,
      ...(blobCount !== undefined ? { blobCount } : {}),
      ...(blobBytes !== undefined ? { blobBytes } : {}),
    },
  };
}
