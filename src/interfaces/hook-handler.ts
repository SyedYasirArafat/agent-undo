import { createContainer } from '../container.ts';
import { classifyReversibility, isMutatingToolName } from '../domain/policies.ts';
import type { ReversibilityTier } from '../domain/types.ts';
import { createCheckpoint } from '../use-cases/create-checkpoint.ts';
import { recordAction } from '../use-cases/record-action.ts';

export interface HookPayload {
  tool_name?: string;
  toolName?: string;
  tool_input?: Record<string, unknown>;
  toolInput?: Record<string, unknown>;
  session_id?: string;
  sessionId?: string;
  cwd?: string;
  command?: string;
  exit_code?: number;
  error?: string;
}

export interface HookDecision {
  decision: 'allow' | 'warn' | 'block';
  reason?: string;
  reversibility: ReversibilityTier;
  checkpointId?: string;
  eventId?: string;
}

function extractCommandText(payload: HookPayload): string {
  if (payload.command) return payload.command;
  const input = payload.tool_input ?? payload.toolInput ?? {};
  for (const key of ['CommandLine', 'command', 'cmd', 'script', 'action']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val;
    }
  }
  return '';
}

export async function handleHookEvent(
  phase: 'pre-tool' | 'post-tool',
  payload: HookPayload,
  defaultCwd: string,
): Promise<HookDecision> {
  const cwd = payload.cwd ?? defaultCwd;
  const container = await createContainer(cwd);
  const config = await container.configStore.read();

  const toolName = payload.tool_name ?? payload.toolName ?? 'unknown_tool';
  const commandText = extractCommandText(payload);
  const sessionId = payload.session_id ?? payload.sessionId;
  const classification = classifyReversibility(commandText || toolName);

  if (!config) {
    return {
      decision: 'allow',
      reversibility: classification.tier,
      reason: 'agent-undo is not initialized in this workspace; hook passed through.',
    };
  }

  if (phase === 'pre-tool') {
    let decision: HookDecision['decision'] = 'allow';
    let reason: string | undefined;

    if (classification.tier === 'irreversible') {
      if (config.irreversiblePolicy === 'block') {
        decision = 'block';
        reason = `Blocked irreversible action: ${classification.reasons.join(' ')}`;
      } else if (config.irreversiblePolicy === 'warn') {
        decision = 'warn';
        reason = `Warning — irreversible action detected: ${classification.reasons.join(' ')}`;
      }
    }

    let checkpointId: string | undefined;
    if (
      decision !== 'block' &&
      config.autoCheckpointOnHook &&
      container.snapshotPort &&
      config.snapshotBackend !== 'none' &&
      isMutatingToolName(toolName)
    ) {
      const label = commandText
        ? `pre-tool ${toolName}: ${commandText.slice(0, 80)}`
        : `pre-tool ${toolName}`;
      const created = await createCheckpoint(container, {
        label,
        kind: 'auto-hook',
        sessionId,
        tags: ['auto-hook', toolName],
      });
      checkpointId = created.checkpoint.id;
    }

    let eventId: string | undefined;
    if (config.eventJournalEnabled) {
      const rec = await recordAction(container, {
        action: commandText || `invoke ${toolName}`,
        toolName,
        reversibility: classification.tier,
        correlationId: sessionId,
        metadata: { phase: 'pre-tool', decision, checkpointId },
      });
      eventId = rec.event.eventId;
    }

    return {
      decision,
      reason,
      reversibility: classification.tier,
      ...(checkpointId ? { checkpointId } : {}),
      ...(eventId ? { eventId } : {}),
    };
  }

  // post-tool
  let eventId: string | undefined;
  if (config.eventJournalEnabled) {
    const rec = await recordAction(container, {
      action: commandText || `completed ${toolName}`,
      toolName,
      reversibility: classification.tier,
      correlationId: sessionId,
      metadata: {
        phase: 'post-tool',
        ...(payload.exit_code !== undefined ? { exitCode: payload.exit_code } : {}),
        ...(payload.error ? { error: payload.error } : {}),
      },
    });
    eventId = rec.event.eventId;
  }

  return {
    decision: 'allow',
    reversibility: classification.tier,
    ...(eventId ? { eventId } : {}),
  };
}

export async function runHookFromStdin(
  phase: 'pre-tool' | 'post-tool',
  defaultCwd: string,
): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  const payload = raw ? (JSON.parse(raw) as HookPayload) : {};
  const result = await handleHookEvent(phase, payload, defaultCwd);

  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.decision === 'block') {
    process.stderr.write(`${result.reason ?? 'Blocked by agent-undo irreversible policy.'}\n`);
    return 2;
  }
  return 0;
}
