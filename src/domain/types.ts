export type UndoProfile =
  | 'git-snapshot'
  | 'fs-snapshot'
  | 'event-journal'
  | 'saga-compensator'
  | 'full-stack';

export type SnapshotBackend = 'git' | 'fs' | 'none';

export type DeliveryMode = 'skill-cli' | 'mcp' | 'hooks';

export type ReversibilityTier = 'reversible' | 'compensatable' | 'irreversible';

export type IrreversiblePolicy = 'block' | 'warn' | 'allow';

export type UndoErrorCode =
  | 'NOT_INITIALIZED'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PATH_TRAVERSAL'
  | 'IRREVERSIBLE_BLOCKED'
  | 'BACKEND_DISABLED'
  | 'SNAPSHOT_ERROR'
  | 'COMPENSATION_FAILED'
  | 'COMMAND_FAILED'
  | 'CORRUPT_JOURNAL';

export class UndoError extends Error {
  readonly code: UndoErrorCode;
  readonly suggestion?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: UndoErrorCode,
    message: string,
    options?: { suggestion?: string; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = 'UndoError';
    this.code = code;
    this.suggestion = options?.suggestion;
    this.details = options?.details;
  }

  toJSON(): {
    code: UndoErrorCode;
    message: string;
    suggestion?: string;
    details?: Record<string, unknown>;
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.suggestion ? { suggestion: this.suggestion } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export interface AgentUndoConfig {
  schemaVersion: 1;
  profile: UndoProfile;
  snapshotBackend: SnapshotBackend;
  eventJournalEnabled: boolean;
  sagaEnabled: boolean;
  deliveryModes: DeliveryMode[];
  autoCheckpointOnHook: boolean;
  irreversiblePolicy: IrreversiblePolicy;
  retentionLimit: number;
  ignorePatterns: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CheckpointRecord {
  id: string;
  backend: 'git' | 'fs';
  label: string;
  createdAt: string;
  sessionId?: string;
  tags: string[];
  kind: 'manual' | 'auto-hook' | 'auto-safety' | 'pre-saga';
  ref: string;
  baseHead?: string;
  fileCount?: number;
}

export interface FileDiff {
  added: string[];
  modified: string[];
  deleted: string[];
}

export interface RollbackResult {
  checkpointId: string;
  dryRun: boolean;
  diff: FileDiff;
  safetyCheckpointId?: string;
  restoredPaths: string[];
  removedPaths: string[];
}

export interface UndoEvent {
  version: number;
  eventId: string;
  streamId: string;
  type: string;
  timestamp: string;
  correlationId?: string;
  causationId?: string;
  payload: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface AppendEventInput {
  eventId: string;
  streamId: string;
  type: string;
  correlationId?: string;
  causationId?: string;
  payload: Record<string, unknown>;
  expectedVersion?: number;
}

export interface JournalVerifyResult {
  valid: boolean;
  totalEvents: number;
  headHash: string;
  errors: Array<{
    line: number;
    version?: number;
    reason: string;
  }>;
}

export interface SagaStepDefinition {
  name: string;
  reversibility: ReversibilityTier;
  action: string;
  compensate?: string;
  timeoutMs?: number;
  idempotencyKey?: string;
  maxRetries?: number;
  retryBackoffMs?: number;
}

export interface SagaDefinition {
  id?: string;
  name: string;
  steps: SagaStepDefinition[];
  correlationId?: string;
}

export type SagaStepStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'COMPENSATED'
  | 'COMPENSATION_FAILED'
  | 'SKIPPED';

export interface SagaStepOutcome {
  name: string;
  reversibility: ReversibilityTier;
  status: SagaStepStatus;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  compensationExitCode?: number;
  compensationError?: string;
  durationMs: number;
}

export interface SagaResult {
  sagaId: string;
  name: string;
  status: 'SUCCEEDED' | 'ROLLED_BACK' | 'COMPENSATION_INCOMPLETE' | 'DRY_RUN' | 'ABORTED';
  preSagaCheckpointId?: string;
  steps: SagaStepOutcome[];
  manualRemediation: string[];
  warnings: string[];
}

export interface ReversibilityClassification {
  tier: ReversibilityTier;
  reasons: string[];
  suggestedCompensation?: string;
}

export interface ProjectSignals {
  rootDir: string;
  isGitRepo: boolean;
  isGitWritable: boolean;
  hasCommits: boolean;
  isDirtyGit: boolean;
  hasPackageJson: boolean;
  hasMigrationsOrDb: boolean;
  hasInfraOrDeploy: boolean;
  hasApiOrExternalSdk: boolean;
  hasMcpConfig: boolean;
  hasHooksOrAgentsDir: boolean;
  hasDocsOnly: boolean;
  hasComplianceKeywords: boolean;
  hasGitignoreForAgentUndo: boolean;
  detectedFiles: string[];
  totalSampledFiles: number;
}

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  message: string;
  suggestion?: string;
}

export interface DoctorReport {
  healthy: boolean;
  checks: DoctorCheck[];
  metrics: {
    checkpointCount: number;
    journalEvents: number;
    blobCount?: number;
    blobBytes?: number;
  };
}

export interface GcResult {
  prunedCheckpoints: string[];
  removedBlobs: number;
  reclaimedBytes: number;
}

export interface ProfileRecommendation {
  recommendedProfile: UndoProfile;
  recommendedDeliveryModes: DeliveryMode[];
  confidence: 'high' | 'medium' | 'low';
  summary: string;
  rationale: string[];
  alternatives: Array<{
    profile: UndoProfile;
    whenToChoose: string;
  }>;
  signals: ProjectSignals;
  suggestedConfig: Omit<AgentUndoConfig, 'createdAt' | 'updatedAt'>;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}
