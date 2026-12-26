import crypto from 'node:crypto';
import { canonicalJson } from '../../src/domain/policies.ts';
import type {
  ClockPort,
  CommandRunnerPort,
  ConfigStorePort,
  EventStorePort,
  SnapshotCreateOptions,
  SnapshotPort,
} from '../../src/domain/ports.ts';
import type {
  AgentUndoConfig,
  AppendEventInput,
  CheckpointRecord,
  CommandResult,
  FileDiff,
  JournalVerifyResult,
  ProjectSignals,
  UndoEvent,
} from '../../src/domain/types.ts';
import { UndoError } from '../../src/domain/types.ts';

export class FakeClock implements ClockPort {
  private tick = 0;

  nowIso(): string {
    this.tick += 1;
    return `2026-12-26T00:00:${String(this.tick).padStart(2, '0')}.000Z`;
  }

  nowMs(): number {
    this.tick += 1;
    return 1_766_707_200_000 + this.tick * 1000;
  }

  generateId(prefix: string): string {
    this.tick += 1;
    return `${prefix}-${this.tick}`;
  }
}

export class InMemoryConfigStore implements ConfigStorePort {
  config: AgentUndoConfig | null = null;
  signals: ProjectSignals;
  writtenFiles = new Map<string, string>();

  constructor(signals?: Partial<ProjectSignals>) {
    this.signals = {
      rootDir: '/virtual/project',
      isGitRepo: true,
      isGitWritable: true,
      hasCommits: true,
      isDirtyGit: false,
      hasPackageJson: true,
      hasMigrationsOrDb: false,
      hasInfraOrDeploy: false,
      hasApiOrExternalSdk: false,
      hasMcpConfig: false,
      hasHooksOrAgentsDir: false,
      hasDocsOnly: false,
      hasComplianceKeywords: false,
      hasGitignoreForAgentUndo: true,
      detectedFiles: [],
      totalSampledFiles: 10,
      ...signals,
    };
  }

  async exists(): Promise<boolean> {
    return this.config !== null;
  }

  async read(): Promise<AgentUndoConfig | null> {
    return this.config;
  }

  async write(config: AgentUndoConfig): Promise<void> {
    this.config = structuredClone(config);
  }

  async scanSignals(): Promise<ProjectSignals> {
    return structuredClone(this.signals);
  }

  async writeIntegrationFile(relativePath: string, content: string): Promise<string> {
    this.writtenFiles.set(relativePath, content);
    return `/virtual/project/${relativePath}`;
  }
}

export class InMemorySnapshotAdapter implements SnapshotPort {
  readonly backend: 'git' | 'fs';
  files: Record<string, string>;
  private readonly clock: ClockPort;
  private readonly snapshots = new Map<string, { record: CheckpointRecord; files: Record<string, string> }>();

  constructor(backend: 'git' | 'fs', clock: ClockPort, initialFiles: Record<string, string> = {}) {
    this.backend = backend;
    this.clock = clock;
    this.files = { ...initialFiles };
  }

  async create(options: SnapshotCreateOptions): Promise<CheckpointRecord> {
    const record: CheckpointRecord = {
      id: options.id,
      backend: this.backend,
      label: options.label,
      createdAt: this.clock.nowIso(),
      sessionId: options.sessionId,
      tags: options.tags ?? [],
      kind: options.kind,
      ref: `${this.backend}:${options.id}`,
      fileCount: Object.keys(this.files).length,
    };
    this.snapshots.set(options.id, { record, files: { ...this.files } });
    return record;
  }

  async list(): Promise<CheckpointRecord[]> {
    return [...this.snapshots.values()].map((s) => s.record);
  }

  async get(id: string): Promise<CheckpointRecord | null> {
    return this.snapshots.get(id)?.record ?? null;
  }

  async diff(id: string, _ignorePatterns: string[]): Promise<FileDiff> {
    const snap = this.snapshots.get(id);
    if (!snap) throw new UndoError('NOT_FOUND', `Missing snapshot ${id}`);
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    for (const [k, v] of Object.entries(this.files)) {
      if (!(k in snap.files)) added.push(k);
      else if (snap.files[k] !== v) modified.push(k);
    }
    for (const k of Object.keys(snap.files)) {
      if (!(k in this.files)) deleted.push(k);
    }
    return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
  }

  async restore(
    id: string,
    options: { paths?: string[]; ignorePatterns: string[] },
  ): Promise<{ restoredPaths: string[]; removedPaths: string[] }> {
    const snap = this.snapshots.get(id);
    if (!snap) throw new UndoError('NOT_FOUND', `Missing snapshot ${id}`);
    const restoredPaths: string[] = [];
    const removedPaths: string[] = [];
    if (options.paths && options.paths.length > 0) {
      for (const p of options.paths) {
        if (p in snap.files) {
          this.files[p] = snap.files[p];
          restoredPaths.push(p);
        } else if (p in this.files) {
          delete this.files[p];
          removedPaths.push(p);
        }
      }
      return { restoredPaths, removedPaths };
    }
    const d = await this.diff(id, options.ignorePatterns);
    this.files = { ...snap.files };
    return { restoredPaths: [...d.modified, ...d.deleted].sort(), removedPaths: d.added.sort() };
  }

  async prune(keepLatest: number): Promise<string[]> {
    const keys = [...this.snapshots.keys()];
    if (keys.length <= keepLatest) return [];
    const toRemove = keys.slice(0, keys.length - keepLatest);
    for (const k of toRemove) this.snapshots.delete(k);
    return toRemove;
  }
}

export class InMemoryEventStore implements EventStorePort {
  events: UndoEvent[] = [];
  private readonly clock: ClockPort;

  constructor(clock: ClockPort) {
    this.clock = clock;
  }

  async latestVersion(): Promise<number> {
    return this.events.length === 0 ? 0 : this.events[this.events.length - 1].version;
  }

  async append(input: AppendEventInput): Promise<UndoEvent> {
    const dup = this.events.find((e) => e.eventId === input.eventId);
    if (dup) return dup;

    const currentVersion = await this.latestVersion();
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw new UndoError('CONFLICT', `Expected version ${input.expectedVersion}, got ${currentVersion}`);
    }
    const prevHash = this.events.length === 0 ? 'GENESIS' : this.events[this.events.length - 1].hash;
    const base: Omit<UndoEvent, 'hash'> = {
      version: currentVersion + 1,
      eventId: input.eventId,
      streamId: input.streamId,
      type: input.type,
      timestamp: this.clock.nowIso(),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(input.causationId ? { causationId: input.causationId } : {}),
      payload: input.payload,
      prevHash,
    };
    const hash = crypto.createHash('sha256').update(canonicalJson(base)).digest('hex');
    const event: UndoEvent = { ...base, hash };
    this.events.push(event);
    return event;
  }

  async list(options?: { streamId?: string; type?: string; limit?: number }): Promise<UndoEvent[]> {
    let out = [...this.events];
    if (options?.streamId) out = out.filter((e) => e.streamId === options.streamId);
    if (options?.type) out = out.filter((e) => e.type === options.type);
    if (options?.limit) out = out.slice(-options.limit);
    return out;
  }

  async verify(): Promise<JournalVerifyResult> {
    let prev = 'GENESIS';
    const errors: JournalVerifyResult['errors'] = [];
    for (let i = 0; i < this.events.length; i += 1) {
      const { hash, ...rest } = this.events[i];
      const computed = crypto.createHash('sha256').update(canonicalJson(rest)).digest('hex');
      if (rest.prevHash !== prev || computed !== hash) {
        errors.push({ line: i + 1, version: rest.version, reason: 'Tampered event.' });
      }
      prev = hash;
    }
    return { valid: errors.length === 0, totalEvents: this.events.length, headHash: prev, errors };
  }
}

export class FakeCommandRunner implements CommandRunnerPort {
  executed: string[] = [];
  private readonly handler: (command: string) => Partial<CommandResult>;

  constructor(handler?: (command: string) => Partial<CommandResult>) {
    this.handler = handler ?? (() => ({ exitCode: 0 }));
  }

  async run(command: string): Promise<CommandResult> {
    this.executed.push(command);
    const res = this.handler(command);
    return {
      exitCode: res.exitCode ?? 0,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      timedOut: res.timedOut ?? false,
      durationMs: res.durationMs ?? 5,
    };
  }
}
