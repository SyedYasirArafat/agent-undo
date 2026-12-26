import path from 'node:path';
import { FsConfigStore } from './adapters/fs-config-store.ts';
import { FsSnapshotAdapter } from './adapters/fs-snapshot-adapter.ts';
import { GitSnapshotAdapter } from './adapters/git-snapshot-adapter.ts';
import { JsonlEventStore } from './adapters/jsonl-event-store.ts';
import { ShellCommandRunner } from './adapters/shell-command-runner.ts';
import { SystemClock } from './adapters/system-clock.ts';
import type { ClockPort, CommandRunnerPort, ConfigStorePort, EventStorePort, SnapshotPort } from './domain/ports.ts';

export interface UndoContainer {
  rootDir: string;
  clock: ClockPort;
  configStore: ConfigStorePort;
  eventStore: EventStorePort;
  commandRunner: CommandRunnerPort;
  snapshotPort: SnapshotPort | null;
  snapshotFallbackReason?: string;
}

export async function createContainer(rootDir: string): Promise<UndoContainer> {
  const resolvedRoot = path.resolve(rootDir);
  const clock = new SystemClock();
  const configStore = new FsConfigStore(resolvedRoot);
  const eventStore = new JsonlEventStore(resolvedRoot, clock);
  const commandRunner = new ShellCommandRunner();

  const config = await configStore.read();
  let snapshotPort: SnapshotPort | null = null;
  let snapshotFallbackReason: string | undefined;

  if (config) {
    if (config.snapshotBackend === 'git') {
      const signals = await configStore.scanSignals();
      if (signals.isGitRepo && signals.isGitWritable) {
        snapshotPort = new GitSnapshotAdapter(resolvedRoot, clock);
      } else {
        snapshotPort = new FsSnapshotAdapter(resolvedRoot, clock);
        snapshotFallbackReason = !signals.isGitRepo
          ? 'Not a git repository — falling back to fs blob snapshots.'
          : '.git/objects is read-only — falling back to fs blob snapshots.';
      }
    } else if (config.snapshotBackend === 'fs') {
      snapshotPort = new FsSnapshotAdapter(resolvedRoot, clock);
    }
  }

  return {
    rootDir: resolvedRoot,
    clock,
    configStore,
    eventStore,
    commandRunner,
    snapshotPort,
    ...(snapshotFallbackReason ? { snapshotFallbackReason } : {}),
  };
}
