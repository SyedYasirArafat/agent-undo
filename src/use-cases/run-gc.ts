import type { ClockPort, ConfigStorePort, EventStorePort, SnapshotPort } from '../domain/ports.ts';
import type { GcResult } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

export interface RunGcDeps {
  configStore: ConfigStorePort;
  snapshotPort: SnapshotPort | null;
  eventStore: EventStorePort;
  clock: ClockPort;
}

export async function runGc(
  deps: RunGcDeps,
  options: { keepLatest?: number } = {},
): Promise<GcResult> {
  const config = await deps.configStore.read();
  if (!config) {
    throw new UndoError('NOT_INITIALIZED', 'agent-undo is not initialized in this workspace.', {
      suggestion: 'Run `agent-undo init` first.',
    });
  }
  if (!deps.snapshotPort || config.snapshotBackend === 'none') {
    return { prunedCheckpoints: [], removedBlobs: 0, reclaimedBytes: 0 };
  }

  const keepLatest = options.keepLatest ?? config.retentionLimit;
  if (typeof deps.snapshotPort.gc === 'function') {
    const res = await deps.snapshotPort.gc(keepLatest);
    if (config.eventJournalEnabled && (res.prunedIds.length > 0 || res.removedBlobs > 0)) {
      await deps.eventStore.append({
        eventId: deps.clock.generateId('evt'),
        streamId: 'storage:gc',
        type: 'storage.gc',
        payload: {
          keepLatest,
          prunedCount: res.prunedIds.length,
          removedBlobs: res.removedBlobs,
          reclaimedBytes: res.reclaimedBytes,
        },
      });
    }
    return {
      prunedCheckpoints: res.prunedIds,
      removedBlobs: res.removedBlobs,
      reclaimedBytes: res.reclaimedBytes,
    };
  }

  const prunedCheckpoints = await deps.snapshotPort.prune(keepLatest);
  return { prunedCheckpoints, removedBlobs: 0, reclaimedBytes: 0 };
}
