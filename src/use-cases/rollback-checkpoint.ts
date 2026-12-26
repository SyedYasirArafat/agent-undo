import type { ClockPort, ConfigStorePort, EventStorePort, SnapshotPort } from '../domain/ports.ts';
import type { RollbackResult } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

export interface RollbackCheckpointInput {
  checkpointId: string;
  paths?: string[];
  dryRun?: boolean;
  skipSafetyCheckpoint?: boolean;
  sessionId?: string;
}

export interface RollbackCheckpointDeps {
  configStore: ConfigStorePort;
  snapshotPort: SnapshotPort | null;
  eventStore: EventStorePort;
  clock: ClockPort;
}

export async function rollbackCheckpoint(
  deps: RollbackCheckpointDeps,
  input: RollbackCheckpointInput,
): Promise<RollbackResult> {
  const config = await deps.configStore.read();
  if (!config) {
    throw new UndoError('NOT_INITIALIZED', 'agent-undo is not initialized in this workspace.', {
      suggestion: 'Run `agent-undo init` first.',
    });
  }
  if (!deps.snapshotPort || config.snapshotBackend === 'none') {
    throw new UndoError(
      'BACKEND_DISABLED',
      `Snapshots are disabled for active profile "${config.profile}".`,
    );
  }

  const target = await deps.snapshotPort.get(input.checkpointId);
  if (!target) {
    throw new UndoError('NOT_FOUND', `Checkpoint "${input.checkpointId}" was not found.`, {
      suggestion: 'Run `agent-undo list` to inspect available checkpoint IDs.',
    });
  }

  const fullDiff = await deps.snapshotPort.diff(input.checkpointId, config.ignorePatterns);
  const diff = input.paths && input.paths.length > 0
    ? (() => {
        const selected = new Set(input.paths.map((p) => p.replaceAll('\\', '/').replace(/^\.\//, '')));
        return {
          added: fullDiff.added.filter((p) => selected.has(p)),
          modified: fullDiff.modified.filter((p) => selected.has(p)),
          deleted: fullDiff.deleted.filter((p) => selected.has(p)),
        };
      })()
    : fullDiff;
  if (input.dryRun) {
    return {
      checkpointId: input.checkpointId,
      dryRun: true,
      diff,
      restoredPaths: [],
      removedPaths: [],
    };
  }

  let safetyCheckpointId: string | undefined;
  if (!input.skipSafetyCheckpoint) {
    const safetyId = deps.clock.generateId('chk-safety');
    const safety = await deps.snapshotPort.create({
      id: safetyId,
      label: `auto-safety before rollback to ${input.checkpointId}`,
      kind: 'auto-safety',
      sessionId: input.sessionId,
      tags: ['auto-safety', `before:${input.checkpointId}`],
      ignorePatterns: config.ignorePatterns,
    });
    safetyCheckpointId = safety.id;
  }

  const { restoredPaths, removedPaths } = await deps.snapshotPort.restore(input.checkpointId, {
    paths: input.paths,
    ignorePatterns: config.ignorePatterns,
  });

  if (config.eventJournalEnabled) {
    await deps.eventStore.append({
      eventId: deps.clock.generateId('evt'),
      streamId: `checkpoint:${input.checkpointId}`,
      type: 'checkpoint.rolled_back',
      correlationId: input.sessionId,
      payload: {
        checkpointId: input.checkpointId,
        safetyCheckpointId,
        selectivePaths: input.paths ?? null,
        restoredCount: restoredPaths.length,
        removedCount: removedPaths.length,
      },
    });
  }

  return {
    checkpointId: input.checkpointId,
    dryRun: false,
    diff,
    safetyCheckpointId,
    restoredPaths,
    removedPaths,
  };
}
