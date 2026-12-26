import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContainer } from '../container.ts';
import { classifyReversibility } from '../domain/policies.ts';
import type { DeliveryMode, IrreversiblePolicy, ReversibilityTier, SagaDefinition, UndoProfile } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';
import { createCheckpoint } from '../use-cases/create-checkpoint.ts';
import { detectProject } from '../use-cases/detect-project.ts';
import { runDoctor } from '../use-cases/doctor.ts';
import { generateIntegrations } from '../use-cases/generate-integrations.ts';
import { initProject } from '../use-cases/init-project.ts';
import { diffCheckpoint, getStatus, listCheckpoints, listEvents, verifyJournal } from '../use-cases/inspect-status.ts';
import { recordAction } from '../use-cases/record-action.ts';
import { rollbackCheckpoint } from '../use-cases/rollback-checkpoint.ts';
import { runGc } from '../use-cases/run-gc.ts';
import { compensateSagaById, runSaga } from '../use-cases/run-saga.ts';
import { undoLast } from '../use-cases/undo-last.ts';
import {
  formatCheckpoints,
  formatClassify,
  formatDiff,
  formatDoctor,
  formatEvents,
  formatGc,
  formatRecommendation,
  formatRollback,
  formatSaga,
  formatStatus,
  formatUndoLast,
  formatVerify,
} from './formatters.ts';
import { runHookFromStdin } from './hook-handler.ts';
import { runMcpStdioServer } from './mcp-server.ts';

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        const key = token.slice(2, eq);
        const val = token.slice(eq + 1);
        pushFlag(flags, key, val);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--') && !next.startsWith('-')) {
          pushFlag(flags, key, next);
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token.startsWith('-') && token.length === 2) {
      const alias = token[1];
      const map: Record<string, string> = { m: 'message', p: 'profile', c: 'cwd', f: 'force' };
      const key = map[alias] ?? alias;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-') && alias !== 'f') {
        pushFlag(flags, key, next);
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function pushFlag(flags: ParsedArgs['flags'], key: string, value: string): void {
  const existing = flags[key];
  if (existing === undefined) {
    flags[key] = value;
  } else if (Array.isArray(existing)) {
    existing.push(value);
  } else if (typeof existing === 'string') {
    flags[key] = [existing, value];
  } else {
    flags[key] = value;
  }
}

function flagString(flags: ParsedArgs['flags'], key: string): string | undefined {
  const v = flags[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[v.length - 1];
  return undefined;
}

function flagList(flags: ParsedArgs['flags'], key: string): string[] | undefined {
  const v = flags[key];
  if (v === undefined || typeof v === 'boolean') return undefined;
  const items = Array.isArray(v) ? v : [v];
  return items.flatMap((item) => item.split(',').map((s) => s.trim()).filter(Boolean));
}

function flagBool(flags: ParsedArgs['flags'], key: string): boolean {
  return flags[key] === true || flags[key] === 'true';
}

function printOutput(data: unknown, asJson: boolean, humanText?: string): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  if (humanText !== undefined) {
    process.stdout.write(`${humanText}\n`);
    return;
  }
  if (typeof data === 'string') {
    process.stdout.write(`${data}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function usageText(): string {
  return `agent-undo — unified undo system for AI agents

Usage: agent-undo <command> [options]

Commands:
  detect                         Scan project signals and recommend the best undo profile
  init [--profile auto|git-snapshot|fs-snapshot|event-journal|saga-compensator|full-stack]
       [--delivery skill-cli,mcp,hooks] [--auto-checkpoint] [--policy block|warn|allow] [--force]
  status                         Show active profile, checkpoints, and journal integrity
  checkpoint -m <label> [--tag a,b] [--session <id>]
  list                           List checkpoints
  diff <checkpointId>            Preview working-tree diff vs checkpoint
  rollback <checkpointId> [--path a,b] [--dry-run] [--skip-safety]
  classify <command>             Classify action as reversible / compensatable / irreversible
  record <action> [--tool <name>] [--reversibility <tier>] [--compensate <cmd>] [--event-id <id>] [--metadata <json>]
  journal [--stream <id>] [--limit <n>]
  verify                         Verify SHA-256 hash chain integrity of event journal
  saga run <file.json> [--dry-run] [--confirm-irreversible]
  saga compensate <sagaId> [--dry-run]
  undo [--dry-run]               Undo last checkpoint (or compensate last completed saga)
  doctor                         Check runtime, .git writability, .gitignore, journal, and storage health
  gc [--keep <n>]                Prune old checkpoints and garbage-collect unreferenced FS blobs
  integrations [--target mcp|hooks|all] [--write]
  mcp                            Run stdio JSON-RPC 2.0 MCP server
  hook <pre-tool|post-tool>      Handle JSON lifecycle hook event from stdin

Global options:
  --cwd <dir>                    Target workspace directory (defaults to current directory)
  --json                         Print machine-readable JSON output
`;
}

export async function runCli(argv: string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const command = positionals[0];
  const cwd = path.resolve(flagString(flags, 'cwd') ?? process.cwd());
  const asJson = flagBool(flags, 'json');

  if (!command || command === 'help' || flagBool(flags, 'help')) {
    process.stdout.write(usageText());
    return 0;
  }

  try {
    if (command === 'mcp') {
      await runMcpStdioServer(cwd);
      return 0;
    }

    if (command === 'hook') {
      const phase = positionals[1];
      if (phase !== 'pre-tool' && phase !== 'post-tool') {
        throw new UndoError('INVALID_INPUT', 'Expected `agent-undo hook pre-tool` or `agent-undo hook post-tool`.');
      }
      return await runHookFromStdin(phase, cwd);
    }

    const container = await createContainer(cwd);

    switch (command) {
      case 'detect': {
        const rec = await detectProject(container);
        printOutput(rec, asJson, formatRecommendation(rec));
        return 0;
      }
      case 'init': {
        const result = await initProject(container, {
          profile: (flagString(flags, 'profile') ?? 'auto') as UndoProfile | 'auto',
          deliveryModes: flagList(flags, 'delivery') as DeliveryMode[] | undefined,
          autoCheckpointOnHook: flags['auto-checkpoint'] !== undefined ? flagBool(flags, 'auto-checkpoint') : undefined,
          irreversiblePolicy: flagString(flags, 'policy') as IrreversiblePolicy | undefined,
          force: flagBool(flags, 'force'),
        });
        printOutput(
          result,
          asJson,
          `Initialized profile "${result.config.profile}" (backend=${result.config.snapshotBackend}, journal=${result.config.eventJournalEnabled}, saga=${result.config.sagaEnabled}).\nDelivery: ${result.config.deliveryModes.join(', ')}`,
        );
        return 0;
      }
      case 'status': {
        const report = await getStatus(container);
        printOutput(report, asJson, formatStatus(report));
        return 0;
      }
      case 'checkpoint': {
        const label = flagString(flags, 'message') ?? positionals.slice(1).join(' ') ?? 'manual checkpoint';
        const res = await createCheckpoint(container, {
          label,
          tags: flagList(flags, 'tag'),
          sessionId: flagString(flags, 'session'),
        });
        printOutput(
          res,
          asJson,
          `Created checkpoint ${res.checkpoint.id} [${res.checkpoint.backend}] (${res.checkpoint.fileCount ?? '?'} files) — "${res.checkpoint.label}"${res.prunedIds.length ? ` (pruned ${res.prunedIds.length})` : ''}`,
        );
        return 0;
      }
      case 'list': {
        const items = await listCheckpoints(container);
        printOutput(items, asJson, formatCheckpoints(items));
        return 0;
      }
      case 'diff': {
        const id = positionals[1];
        if (!id) throw new UndoError('INVALID_INPUT', 'Missing <checkpointId>.');
        const diff = await diffCheckpoint(container, id);
        printOutput(diff, asJson, formatDiff(diff));
        return 0;
      }
      case 'rollback': {
        const id = positionals[1];
        if (!id) throw new UndoError('INVALID_INPUT', 'Missing <checkpointId>.');
        const res = await rollbackCheckpoint(container, {
          checkpointId: id,
          paths: flagList(flags, 'path'),
          dryRun: flagBool(flags, 'dry-run'),
          skipSafetyCheckpoint: flagBool(flags, 'skip-safety'),
          sessionId: flagString(flags, 'session'),
        });
        printOutput(res, asJson, formatRollback(res));
        return 0;
      }
      case 'classify': {
        const action = positionals.slice(1).join(' ');
        if (!action) throw new UndoError('INVALID_INPUT', 'Missing command/action string to classify.');
        const classified = classifyReversibility(action);
        printOutput(classified, asJson, formatClassify(classified));
        return 0;
      }
      case 'record': {
        const action = positionals.slice(1).join(' ');
        if (!action) throw new UndoError('INVALID_INPUT', 'Missing action text to record.');
        let metadata: Record<string, unknown> | undefined;
        const metadataRaw = flagString(flags, 'metadata');
        if (metadataRaw !== undefined) {
          try {
            metadata = JSON.parse(metadataRaw) as Record<string, unknown>;
          } catch {
            throw new UndoError('INVALID_INPUT', `--metadata must be a JSON object, got: ${metadataRaw}`);
          }
        }
        const res = await recordAction(container, {
          action,
          toolName: flagString(flags, 'tool'),
          reversibility: flagString(flags, 'reversibility') as ReversibilityTier | undefined,
          compensate: flagString(flags, 'compensate'),
          streamId: flagString(flags, 'stream'),
          correlationId: flagString(flags, 'session'),
          eventId: flagString(flags, 'event-id'),
          metadata,
        });
        printOutput(
          res,
          asJson,
          `Recorded #${res.event.version} (${res.reversibility}) — ${res.event.eventId} [${res.event.hash.slice(0, 12)}]`,
        );
        return 0;
      }
      case 'journal': {
        const limitRaw = flagString(flags, 'limit');
        const events = await listEvents(container, {
          streamId: flagString(flags, 'stream'),
          type: flagString(flags, 'type'),
          limit: limitRaw ? Number(limitRaw) : undefined,
        });
        printOutput(events, asJson, formatEvents(events));
        return 0;
      }
      case 'verify': {
        const res = await verifyJournal(container);
        printOutput(res, asJson, formatVerify(res));
        return res.valid ? 0 : 1;
      }
      case 'saga': {
        const sub = positionals[1];
        if (sub === 'run') {
          const defPath = positionals[2];
          if (!defPath) throw new UndoError('INVALID_INPUT', 'Missing saga JSON file path.');
          const raw = await fs.readFile(path.resolve(cwd, defPath), 'utf8');
          const definition = JSON.parse(raw) as SagaDefinition;
          const res = await runSaga(container, {
            definition,
            cwd,
            dryRun: flagBool(flags, 'dry-run'),
            confirmIrreversible: flagBool(flags, 'confirm-irreversible'),
          });
          printOutput(res, asJson, formatSaga(res));
          return res.status === 'SUCCEEDED' || res.status === 'DRY_RUN' ? 0 : 1;
        }
        if (sub === 'compensate') {
          const sagaId = positionals[2];
          if (!sagaId) throw new UndoError('INVALID_INPUT', 'Missing <sagaId>.');
          const res = await compensateSagaById(container, {
            sagaId,
            cwd,
            dryRun: flagBool(flags, 'dry-run'),
          });
          printOutput(res, asJson, formatSaga(res));
          return res.status === 'ROLLED_BACK' || res.status === 'DRY_RUN' ? 0 : 1;
        }
        throw new UndoError('INVALID_INPUT', 'Expected `agent-undo saga run <file.json>` or `agent-undo saga compensate <sagaId>`.');
      }
      case 'undo': {
        const res = await undoLast(container, {
          cwd,
          dryRun: flagBool(flags, 'dry-run'),
          sessionId: flagString(flags, 'session'),
        });
        printOutput(res, asJson, formatUndoLast(res));
        return 0;
      }
      case 'doctor': {
        const report = await runDoctor(container);
        printOutput(report, asJson, formatDoctor(report));
        return report.healthy ? 0 : 1;
      }
      case 'gc': {
        const keepRaw = flagString(flags, 'keep');
        const keepLatest = keepRaw !== undefined ? Number(keepRaw) : undefined;
        if (keepLatest !== undefined && (!Number.isInteger(keepLatest) || keepLatest < 0)) {
          throw new UndoError('INVALID_INPUT', '--keep must be a non-negative integer.');
        }
        const res = await runGc(container, { keepLatest });
        printOutput(res, asJson, formatGc(res));
        return 0;
      }
      case 'integrations': {
        const binPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/agent-undo.ts');
        const target = (flagString(flags, 'target') ?? 'all') as 'mcp' | 'hooks' | 'all';
        const res = await generateIntegrations(container, {
          entryPointPath: binPath,
          target,
          writeFiles: flagBool(flags, 'write'),
        });
        printOutput(res, asJson);
        return 0;
      }
      default:
        throw new UndoError('INVALID_INPUT', `Unknown command "${command}". Run \`agent-undo help\` for usage.`);
    }
  } catch (error) {
    const payload = error instanceof UndoError
      ? { error: error.toJSON() }
      : { error: { code: 'UNKNOWN_ERROR', message: (error as Error).message } };
    process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 1;
  }
}
