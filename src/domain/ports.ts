import type {
  AgentUndoConfig,
  AppendEventInput,
  CheckpointRecord,
  CommandResult,
  FileDiff,
  JournalVerifyResult,
  ProjectSignals,
  UndoEvent,
} from './types.ts';

export interface ClockPort {
  nowIso(): string;
  nowMs(): number;
  generateId(prefix: string): string;
}

export interface SnapshotCreateOptions {
  id: string;
  label: string;
  kind: CheckpointRecord['kind'];
  sessionId?: string;
  tags?: string[];
  ignorePatterns: string[];
}

export interface PruneResult {
  prunedIds: string[];
  removedBlobs: number;
  reclaimedBytes: number;
}

export interface SnapshotPort {
  readonly backend: 'git' | 'fs';
  create(options: SnapshotCreateOptions): Promise<CheckpointRecord>;
  list(): Promise<CheckpointRecord[]>;
  get(id: string): Promise<CheckpointRecord | null>;
  diff(id: string, ignorePatterns: string[]): Promise<FileDiff>;
  restore(
    id: string,
    options: { paths?: string[]; ignorePatterns: string[] },
  ): Promise<{ restoredPaths: string[]; removedPaths: string[] }>;
  prune(keepLatest: number): Promise<string[]>;
  gc?(keepLatest: number): Promise<PruneResult>;
}

export interface EventStorePort {
  append(input: AppendEventInput): Promise<UndoEvent>;
  list(options?: { streamId?: string; type?: string; limit?: number }): Promise<UndoEvent[]>;
  latestVersion(): Promise<number>;
  verify(): Promise<JournalVerifyResult>;
}

export interface CommandRunnerPort {
  run(
    command: string,
    options: { cwd: string; timeoutMs?: number; env?: Record<string, string | undefined> },
  ): Promise<CommandResult>;
}

export interface ConfigStorePort {
  exists(): Promise<boolean>;
  read(): Promise<AgentUndoConfig | null>;
  write(config: AgentUndoConfig): Promise<void>;
  scanSignals(): Promise<ProjectSignals>;
  writeIntegrationFile(relativePath: string, content: string): Promise<string>;
}
