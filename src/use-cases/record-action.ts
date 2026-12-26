import { classifyReversibility } from '../domain/policies.ts';
import type { ClockPort, ConfigStorePort, EventStorePort } from '../domain/ports.ts';
import type { ReversibilityTier, UndoEvent } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

export interface RecordActionInput {
  action: string;
  toolName?: string;
  reversibility?: ReversibilityTier;
  compensate?: string;
  streamId?: string;
  correlationId?: string;
  eventId?: string;
  expectedVersion?: number;
  metadata?: Record<string, unknown>;
}

export interface RecordActionDeps {
  configStore: ConfigStorePort;
  eventStore: EventStorePort;
  clock: ClockPort;
}

export async function recordAction(
  deps: RecordActionDeps,
  input: RecordActionInput,
): Promise<{ event: UndoEvent; reversibility: ReversibilityTier; reasons: string[] }> {
  const config = await deps.configStore.read();
  if (!config) {
    throw new UndoError('NOT_INITIALIZED', 'agent-undo is not initialized in this workspace.', {
      suggestion: 'Run `agent-undo init` first.',
    });
  }
  if (!config.eventJournalEnabled) {
    throw new UndoError(
      'BACKEND_DISABLED',
      `Event journal is disabled for active profile "${config.profile}".`,
      { suggestion: 'Re-initialize with event-journal, saga-compensator, or full-stack.' },
    );
  }

  const classified = classifyReversibility(input.action);
  const tier = input.reversibility ?? classified.tier;

  const event = await deps.eventStore.append({
    eventId: input.eventId ?? deps.clock.generateId('evt'),
    streamId: input.streamId ?? `session:${input.correlationId ?? 'default'}`,
    type: 'action.recorded',
    correlationId: input.correlationId,
    expectedVersion: input.expectedVersion,
    payload: {
      action: input.action,
      ...(input.toolName ? { toolName: input.toolName } : {}),
      reversibility: tier,
      reasons: classified.reasons,
      ...(input.compensate ? { compensate: input.compensate } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    },
  });

  return {
    event,
    reversibility: tier,
    reasons: classified.reasons,
  };
}
