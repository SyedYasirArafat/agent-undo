import type { ClockPort, ConfigStorePort, EventStorePort, SnapshotPort } from '../domain/ports.ts';
import type { CheckpointRecord } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

export interface CreateCheckpointInput {
  label: string;
  kind?: CheckpointRecord['kind'];
  sessionId?: string;
  tags?: string[];
  prune?: boolean;
}

export interface CreateCheckpointDeps {
  configStore: ConfigStorePort;
  snapshotPort: SnapshotPort | null;
  eventStore: EventStorePort;
  clock: ClockPort;
}

export async function createCheckpoint(
  deps: CreateCheckpointDeps,
  input: CreateCheckpointInput,
): Promise<{ checkpoint: CheckpointRecord; prunedIds: string[] }> {
  const config = await deps.configStore.read();
  if (!config) {
    throw new UndoError('NOT_INITIALIZED', 'agent-undo is not initialized in this workspace.', {
      suggestion: 'Run `agent-undo init` (or `agent-undo detect` first to choose a profile).',
    });
  }
  if (!deps.snapshotPort || config.snapshotBackend === 'none') {
    throw new UndoError(
      'BACKEND_DISABLED',
      `Snapshots are disabled for active profile "${config.profile}".`,
      { suggestion: 'Re-initialize with git-snapshot, fs-snapshot, or full-stack to enable checkpoints.' },
    );
  }

  const label = input.label.trim() || 'manual checkpoint';
  const id = deps.clock.generateId('chk');
  const checkpoint = await deps.snapshotPort.create({
    id,
    label,
    kind: input.kind ?? 'manual',
    sessionId: input.sessionId,
    tags: input.tags,
    ignorePatterns: config.ignorePatterns,
  });

  if (config.eventJournalEnabled) {
    await deps.eventStore.append({
      eventId: deps.clock.generateId('evt'),
      streamId: `checkpoint:${checkpoint.id}`,
      type: 'checkpoint.created',
      correlationId: input.sessionId,
      payload: {
        checkpointId: checkpoint.id,
        backend: checkpoint.backend,
        label: checkpoint.label,
        kind: checkpoint.kind,
        fileCount: checkpoint.fileCount,
        ref: checkpoint.ref,
      },
    });
  }

  let prunedIds: string[] = [];
  if (input.prune !== false && config.retentionLimit > 0) {
    prunedIds = await deps.snapshotPort.prune(config.retentionLimit);
  }

  return { checkpoint, prunedIds };
}
