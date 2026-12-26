import type { ConfigStorePort, EventStorePort, SnapshotPort } from '../domain/ports.ts';
import type { AgentUndoConfig, CheckpointRecord, FileDiff, JournalVerifyResult, UndoEvent } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

export interface InspectStatusDeps {
  configStore: ConfigStorePort;
  snapshotPort: SnapshotPort | null;
  eventStore: EventStorePort;
}

export interface StatusReport {
  initialized: boolean;
  config: AgentUndoConfig | null;
  checkpointCount: number;
  latestCheckpoint: CheckpointRecord | null;
  journalEvents: number;
  journalValid: boolean | null;
}

export async function getStatus(deps: InspectStatusDeps): Promise<StatusReport> {
  const config = await deps.configStore.read();
  if (!config) {
    return {
      initialized: false,
      config: null,
      checkpointCount: 0,
      latestCheckpoint: null,
      journalEvents: 0,
      journalValid: null,
    };
  }

  const checkpoints = deps.snapshotPort && config.snapshotBackend !== 'none'
    ? await deps.snapshotPort.list()
    : [];

  let journalEvents = 0;
  let journalValid: boolean | null = null;
  if (config.eventJournalEnabled) {
    const verify = await deps.eventStore.verify();
    journalEvents = verify.totalEvents;
    journalValid = verify.valid;
  }

  return {
    initialized: true,
    config,
    checkpointCount: checkpoints.length,
    latestCheckpoint: checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null,
    journalEvents,
    journalValid,
  };
}

export async function listCheckpoints(deps: InspectStatusDeps): Promise<CheckpointRecord[]> {
  const config = await deps.configStore.read();
  if (!config) {
    throw new UndoError('NOT_INITIALIZED', 'agent-undo is not initialized.');
  }
  if (!deps.snapshotPort || config.snapshotBackend === 'none') {
    return [];
  }
  return deps.snapshotPort.list();
}

export async function diffCheckpoint(
  deps: InspectStatusDeps,
  checkpointId: string,
): Promise<FileDiff> {
  const config = await deps.configStore.read();
  if (!config) {
    throw new UndoError('NOT_INITIALIZED', 'agent-undo is not initialized.');
  }
  if (!deps.snapshotPort || config.snapshotBackend === 'none') {
    throw new UndoError('BACKEND_DISABLED', `Snapshots disabled for profile "${config.profile}".`);
  }
  return deps.snapshotPort.diff(checkpointId, config.ignorePatterns);
}

export async function verifyJournal(deps: InspectStatusDeps): Promise<JournalVerifyResult> {
  return deps.eventStore.verify();
}

export async function listEvents(
  deps: InspectStatusDeps,
  options?: { streamId?: string; type?: string; limit?: number },
): Promise<UndoEvent[]> {
  return deps.eventStore.list(options);
}
