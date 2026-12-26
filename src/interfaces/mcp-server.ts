import readline from 'node:readline';
import { createContainer } from '../container.ts';
import { classifyReversibility } from '../domain/policies.ts';
import type { DeliveryMode, IrreversiblePolicy, ReversibilityTier, SagaDefinition, UndoProfile } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';
import { createCheckpoint } from '../use-cases/create-checkpoint.ts';
import { detectProject } from '../use-cases/detect-project.ts';
import { runDoctor } from '../use-cases/doctor.ts';
import { initProject } from '../use-cases/init-project.ts';
import { diffCheckpoint, getStatus, listCheckpoints, listEvents, verifyJournal } from '../use-cases/inspect-status.ts';
import { recordAction } from '../use-cases/record-action.ts';
import { rollbackCheckpoint } from '../use-cases/rollback-checkpoint.ts';
import { runGc } from '../use-cases/run-gc.ts';
import { runSaga } from '../use-cases/run-saga.ts';
import { undoLast } from '../use-cases/undo-last.ts';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export const MCP_TOOLS: ToolDefinition[] = [
  {
    name: 'agent_undo_detect_project',
    description: 'Inspect the workspace and recommend the best agent-undo profile (git-snapshot, fs-snapshot, event-journal, saga-compensator, or full-stack) and delivery modes.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Workspace directory path (defaults to server cwd).' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'agent_undo_init',
    description: 'Initialize .agent-undo/config.json with either auto-detected profile or an explicit profile chosen by the AI model/user.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        profile: {
          type: 'string',
          enum: ['auto', 'git-snapshot', 'fs-snapshot', 'event-journal', 'saga-compensator', 'full-stack'],
        },
        deliveryModes: {
          type: 'array',
          items: { type: 'string', enum: ['skill-cli', 'mcp', 'hooks'] },
        },
        autoCheckpointOnHook: { type: 'boolean' },
        irreversiblePolicy: { type: 'string', enum: ['block', 'warn', 'allow'] },
        force: { type: 'boolean' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'agent_undo_status',
    description: 'Get current agent-undo configuration, checkpoint counts, latest checkpoint, and journal integrity status.',
    inputSchema: {
      type: 'object',
      properties: { cwd: { type: 'string' } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'agent_undo_checkpoint_create',
    description: 'Create a non-destructive checkpoint snapshot before editing files or running risky operations.',
    inputSchema: {
      type: 'object',
      required: ['label'],
      properties: {
        cwd: { type: 'string' },
        label: { type: 'string', description: 'Short description of what is about to happen.' },
        sessionId: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'agent_undo_checkpoint_list',
    description: 'List saved checkpoints in chronological order.',
    inputSchema: {
      type: 'object',
      properties: { cwd: { type: 'string' } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'agent_undo_checkpoint_diff',
    description: 'Preview files added, modified, or deleted since a checkpoint without modifying the working tree.',
    inputSchema: {
      type: 'object',
      required: ['checkpointId'],
      properties: {
        cwd: { type: 'string' },
        checkpointId: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'agent_undo_checkpoint_rollback',
    description: 'Rollback full working tree or selective paths to a checkpoint. Automatically saves a safety checkpoint first unless dryRun is true.',
    inputSchema: {
      type: 'object',
      required: ['checkpointId'],
      properties: {
        cwd: { type: 'string' },
        checkpointId: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        dryRun: { type: 'boolean' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'agent_undo_classify',
    description: 'Classify a command or action as reversible, compensatable, or irreversible with reasons.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: { action: { type: 'string' } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'agent_undo_action_record',
    description: 'Append an action record to the SHA-256 hash-chained event journal.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        cwd: { type: 'string' },
        action: { type: 'string' },
        toolName: { type: 'string' },
        reversibility: { type: 'string', enum: ['reversible', 'compensatable', 'irreversible'] },
        compensate: { type: 'string' },
        correlationId: { type: 'string' },
        eventId: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'agent_undo_saga_run',
    description: 'Execute ordered steps with automatic reverse-order compensating actions on failure and irreversibility gating.',
    inputSchema: {
      type: 'object',
      required: ['definition'],
      properties: {
        cwd: { type: 'string' },
        dryRun: { type: 'boolean' },
        confirmIrreversible: { type: 'boolean' },
        definition: {
          type: 'object',
          required: ['name', 'steps'],
          properties: {
            name: { type: 'string' },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name', 'reversibility', 'action'],
                properties: {
                  name: { type: 'string' },
                  reversibility: { type: 'string', enum: ['reversible', 'compensatable', 'irreversible'] },
                  action: { type: 'string' },
                  compensate: { type: 'string' },
                  timeoutMs: { type: 'number' },
                  maxRetries: { type: 'number' },
                  retryBackoffMs: { type: 'number' },
                },
              },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'agent_undo_undo_last',
    description: 'Undo the latest non-safety checkpoint, or compensate the latest completed saga if snapshots are disabled.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        dryRun: { type: 'boolean' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'agent_undo_journal_verify',
    description: 'Verify the integrity of the SHA-256 hash-chained event journal and detect tampering.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        includeEvents: { type: 'boolean' },
        limit: { type: 'number' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'agent_undo_doctor',
    description: 'Run health checks on Node runtime, .git writability, .gitignore coverage, checkpoint count, storage size, and event journal integrity.',
    inputSchema: {
      type: 'object',
      properties: { cwd: { type: 'string' } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'agent_undo_gc',
    description: 'Prune checkpoints older than keepLatest and garbage-collect unreferenced content-addressed FS blobs.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        keepLatest: { type: 'number' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  defaultCwd: string,
): Promise<unknown> {
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : defaultCwd;
  const container = await createContainer(cwd);

  switch (name) {
    case 'agent_undo_detect_project':
      return detectProject(container);
    case 'agent_undo_init':
      return initProject(container, {
        profile: args.profile as UndoProfile | 'auto' | undefined,
        deliveryModes: args.deliveryModes as DeliveryMode[] | undefined,
        autoCheckpointOnHook: args.autoCheckpointOnHook as boolean | undefined,
        irreversiblePolicy: args.irreversiblePolicy as IrreversiblePolicy | undefined,
        force: Boolean(args.force),
      });
    case 'agent_undo_status':
      return getStatus(container);
    case 'agent_undo_checkpoint_create':
      return createCheckpoint(container, {
        label: String(args.label ?? 'mcp checkpoint'),
        sessionId: args.sessionId as string | undefined,
        tags: args.tags as string[] | undefined,
      });
    case 'agent_undo_checkpoint_list':
      return listCheckpoints(container);
    case 'agent_undo_checkpoint_diff':
      return diffCheckpoint(container, String(args.checkpointId));
    case 'agent_undo_checkpoint_rollback':
      return rollbackCheckpoint(container, {
        checkpointId: String(args.checkpointId),
        paths: args.paths as string[] | undefined,
        dryRun: Boolean(args.dryRun),
      });
    case 'agent_undo_classify':
      return classifyReversibility(String(args.action ?? ''));
    case 'agent_undo_action_record':
      return recordAction(container, {
        action: String(args.action ?? ''),
        toolName: args.toolName as string | undefined,
        reversibility: args.reversibility as ReversibilityTier | undefined,
        compensate: args.compensate as string | undefined,
        correlationId: args.correlationId as string | undefined,
        eventId: args.eventId as string | undefined,
      });
    case 'agent_undo_saga_run':
      return runSaga(container, {
        definition: args.definition as SagaDefinition,
        cwd,
        dryRun: Boolean(args.dryRun),
        confirmIrreversible: Boolean(args.confirmIrreversible),
      });
    case 'agent_undo_undo_last':
      return undoLast(container, { cwd, dryRun: Boolean(args.dryRun) });
    case 'agent_undo_journal_verify': {
      const verification = await verifyJournal(container);
      if (args.includeEvents) {
        const events = await listEvents(container, { limit: (args.limit as number | undefined) ?? 50 });
        return { verification, events };
      }
      return verification;
    }
    case 'agent_undo_doctor':
      return runDoctor(container);
    case 'agent_undo_gc':
      return runGc(container, {
        keepLatest: args.keepLatest as number | undefined,
      });
    default:
      throw new UndoError('INVALID_INPUT', `Unknown MCP tool: "${name}".`);
  }
}

export async function handleMcpRequest(
  request: JsonRpcRequest,
  defaultCwd: string,
): Promise<JsonRpcResponse | null> {
  // Notifications have no id and expect no response.
  if (request.id === undefined || request.id === null) {
    return null;
  }

  try {
    switch (request.method) {
      case 'initialize': {
        const clientVersion = typeof request.params?.protocolVersion === 'string'
          ? request.params.protocolVersion
          : '2025-03-26';
        return {
          jsonrpc: '2.0',
          id: request.id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'agent-undo', version: '1.0.0' },
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id: request.id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id: request.id, result: { tools: MCP_TOOLS } };
      case 'tools/call': {
        const toolName = String(request.params?.name ?? '');
        const toolArgs = (request.params?.arguments ?? {}) as Record<string, unknown>;
        try {
          const data = await executeMcpTool(toolName, toolArgs, defaultCwd);
          return {
            jsonrpc: '2.0',
            id: request.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              structuredContent: typeof data === 'object' && data !== null && !Array.isArray(data)
                ? data
                : { result: data },
            },
          };
        } catch (error) {
          const formatted = error instanceof UndoError ? error.toJSON() : { message: (error as Error).message };
          return {
            jsonrpc: '2.0',
            id: request.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(formatted, null, 2) }],
            },
          };
        }
      }
      default:
        return {
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32601, message: `Method not found: ${request.method}` },
        };
    }
  } catch (error) {
    return {
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32603, message: (error as Error).message },
    };
  }
}

export async function runMcpStdioServer(defaultCwd: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON.' },
      };
      process.stdout.write(`${JSON.stringify(errResp)}\n`);
      continue;
    }
    const response = await handleMcpRequest(parsed, defaultCwd);
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  }
}
