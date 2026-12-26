import type {
  ClockPort,
  CommandRunnerPort,
  ConfigStorePort,
  EventStorePort,
  SnapshotPort,
} from '../domain/ports.ts';
import type { RollbackResult, SagaResult } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';
import { rollbackCheckpoint } from './rollback-checkpoint.ts';
import { compensateSagaById } from './run-saga.ts';

export interface UndoLastDeps {
  configStore: ConfigStorePort;
  snapshotPort: SnapshotPort | null;
  eventStore: EventStorePort;
  commandRunner: CommandRunnerPort;
  clock: ClockPort;
}

export type UndoLastResult =
  | { mode: 'checkpoint'; rollback: RollbackResult }
  | { mode: 'saga'; saga: SagaResult };

export async function undoLast(
  deps: UndoLastDeps,
  options: { cwd: string; dryRun?: boolean; sessionId?: string },
): Promise<UndoLastResult> {
  const config = await deps.configStore.read();
  if (!config) {
    throw new UndoError('NOT_INITIALIZED', 'agent-undo is not initialized in this workspace.', {
      suggestion: 'Run `agent-undo init` first.',
    });
  }

  // Prefer rolling back the latest non-safety checkpoint when snapshots are active.
  if (deps.snapshotPort && config.snapshotBackend !== 'none') {
    const checkpoints = await deps.snapshotPort.list();
    const candidate = [...checkpoints].reverse().find((c) => c.kind !== 'auto-safety');
    if (candidate) {
      const rollback = await rollbackCheckpoint(deps, {
        checkpointId: candidate.id,
        dryRun: options.dryRun,
        sessionId: options.sessionId,
      });
      return { mode: 'checkpoint', rollback };
    }
  }

  // Fallback to compensating the most recent completed (un-rolled-back) saga.
  if (config.sagaEnabled && config.eventJournalEnabled) {
    const events = await deps.eventStore.list();
    const completedIds = events
      .filter((e) => e.type === 'saga.completed')
      .map((e) => String(e.payload.sagaId));
    const rolledBackIds = new Set(
      events
        .filter((e) => e.type === 'saga.rolled_back')
        .map((e) => String(e.payload.sagaId)),
    );
    const targetSagaId = [...completedIds].reverse().find((id) => !rolledBackIds.has(id));
    if (targetSagaId) {
      const saga = await compensateSagaById(deps, {
        sagaId: targetSagaId,
        cwd: options.cwd,
        dryRun: options.dryRun,
      });
      return { mode: 'saga', saga };
    }
  }

  throw new UndoError('NOT_FOUND', 'Nothing undoable found (no checkpoints or completed sagas).', {
    suggestion: 'Create a checkpoint with `agent-undo checkpoint -m "..."` before making edits.',
  });
}
