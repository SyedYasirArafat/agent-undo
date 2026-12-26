import { classifyReversibility } from '../domain/policies.ts';
import type {
  ClockPort,
  CommandRunnerPort,
  ConfigStorePort,
  EventStorePort,
  SnapshotPort,
} from '../domain/ports.ts';
import type { SagaDefinition, SagaResult, SagaStepDefinition, SagaStepOutcome } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

export interface RunSagaInput {
  definition: SagaDefinition;
  cwd: string;
  dryRun?: boolean;
  confirmIrreversible?: boolean;
  createPreCheckpoint?: boolean;
}

export interface RunSagaDeps {
  configStore: ConfigStorePort;
  snapshotPort: SnapshotPort | null;
  eventStore: EventStorePort;
  commandRunner: CommandRunnerPort;
  clock: ClockPort;
}

function validateSagaDefinition(definition: SagaDefinition): void {
  if (!definition.name || !Array.isArray(definition.steps) || definition.steps.length === 0) {
    throw new UndoError('INVALID_INPUT', 'Saga definition requires a name and at least one step.');
  }
  const seenNames = new Set<string>();
  for (const step of definition.steps) {
    if (!step.name || !step.action) {
      throw new UndoError('INVALID_INPUT', 'Each saga step requires a non-empty name and action.');
    }
    if (seenNames.has(step.name)) {
      throw new UndoError('INVALID_INPUT', `Duplicate saga step name: "${step.name}".`);
    }
    seenNames.add(step.name);
    if (step.maxRetries !== undefined && step.maxRetries < 0) {
      throw new UndoError('INVALID_INPUT', `Step "${step.name}" has a negative maxRetries.`);
    }
    if (step.retryBackoffMs !== undefined && step.retryBackoffMs < 0) {
      throw new UndoError('INVALID_INPUT', `Step "${step.name}" has a negative retryBackoffMs.`);
    }
  }
}

async function runCommandWithRetries(
  commandRunner: CommandRunnerPort,
  command: string,
  options: { cwd: string; timeoutMs?: number; env?: Record<string, string | undefined> },
  maxRetries: number,
  retryBackoffMs: number,
): Promise<CommandResult> {
  let lastResult: CommandResult;
  let attempt = 0;
  while (true) {
    attempt += 1;
    lastResult = await commandRunner.run(command, options);
    if (lastResult.exitCode === 0 && !lastResult.timedOut) {
      return lastResult;
    }
    if (attempt > maxRetries) {
      return lastResult;
    }
    await new Promise((resolve) => setTimeout(resolve, retryBackoffMs * attempt));
  }
}

export async function runSaga(deps: RunSagaDeps, input: RunSagaInput): Promise<SagaResult> {
  const config = await deps.configStore.read();
  if (!config) {
    throw new UndoError('NOT_INITIALIZED', 'agent-undo is not initialized in this workspace.', {
      suggestion: 'Run `agent-undo init` first.',
    });
  }
  if (!config.sagaEnabled) {
    throw new UndoError(
      'BACKEND_DISABLED',
      `Saga compensator is disabled for active profile "${config.profile}".`,
      { suggestion: 'Re-initialize with saga-compensator or full-stack to run sagas.' },
    );
  }

  validateSagaDefinition(input.definition);
  const sagaId = input.definition.id ?? deps.clock.generateId('saga');
  const warnings: string[] = [];
  const irreversibleSteps: string[] = [];

  for (const step of input.definition.steps) {
    const autoClassified = classifyReversibility(step.action);
    const effectiveTier =
      step.reversibility === 'irreversible' || autoClassified.tier === 'irreversible'
        ? 'irreversible'
        : step.reversibility;

    if (effectiveTier === 'irreversible') {
      irreversibleSteps.push(step.name);
      warnings.push(`Step "${step.name}" is classified as irreversible.`);
    } else if (effectiveTier === 'compensatable' && !step.compensate) {
      warnings.push(
        `Step "${step.name}" is compensatable but has no compensate command; manual recovery will be needed on rollback.`,
      );
    }
  }

  if (input.dryRun) {
    return {
      sagaId,
      name: input.definition.name,
      status: 'DRY_RUN',
      steps: input.definition.steps.map((step) => ({
        name: step.name,
        reversibility: step.reversibility,
        status: 'PENDING',
        durationMs: 0,
      })),
      manualRemediation: [],
      warnings,
    };
  }

  if (irreversibleSteps.length > 0 && !input.confirmIrreversible) {
    throw new UndoError(
      'IRREVERSIBLE_BLOCKED',
      `Saga "${input.definition.name}" contains irreversible step(s): ${irreversibleSteps.join(', ')}.`,
      {
        suggestion: 'Re-run with --confirm-irreversible (or dryRun: true to preview the plan first).',
        details: { irreversibleSteps, warnings },
      },
    );
  }

  let preSagaCheckpointId: string | undefined;
  if (input.createPreCheckpoint !== false && deps.snapshotPort && config.snapshotBackend !== 'none') {
    const chkId = deps.clock.generateId('chk-saga');
    const chk = await deps.snapshotPort.create({
      id: chkId,
      label: `pre-saga: ${input.definition.name} (${sagaId})`,
      kind: 'pre-saga',
      sessionId: input.definition.correlationId ?? sagaId,
      tags: ['pre-saga', `saga:${sagaId}`],
      ignorePatterns: config.ignorePatterns,
    });
    preSagaCheckpointId = chk.id;
  }

  if (config.eventJournalEnabled) {
    await deps.eventStore.append({
      eventId: `${sagaId}:started`,
      streamId: `saga:${sagaId}`,
      type: 'saga.started',
      correlationId: input.definition.correlationId ?? sagaId,
      payload: {
        sagaId,
        name: input.definition.name,
        preSagaCheckpointId,
        steps: input.definition.steps,
      },
    });
  }

  const outcomes: SagaStepOutcome[] = input.definition.steps.map((s) => ({
    name: s.name,
    reversibility: s.reversibility,
    status: 'PENDING',
    durationMs: 0,
  }));

  const completed: Array<{ index: number; step: SagaStepDefinition }> = [];
  let failedIndex = -1;

  for (let i = 0; i < input.definition.steps.length; i += 1) {
    const step = input.definition.steps[i];
    outcomes[i].status = 'RUNNING';
    const res = await runCommandWithRetries(
      deps.commandRunner,
      step.action,
      {
        cwd: input.cwd,
        timeoutMs: step.timeoutMs,
        env: {
          AGENT_UNDO_SAGA_ID: sagaId,
          AGENT_UNDO_STEP_NAME: step.name,
          AGENT_UNDO_IDEMPOTENCY_KEY: step.idempotencyKey ?? `${sagaId}:${step.name}`,
          AGENT_UNDO_RETRY_ATTEMPT: String(1),
        },
      },
      step.maxRetries ?? 0,
      step.retryBackoffMs ?? 0,
    );

    outcomes[i].exitCode = res.exitCode;
    outcomes[i].stdout = res.stdout;
    outcomes[i].stderr = res.stderr;
    outcomes[i].durationMs = res.durationMs;

    if (res.exitCode === 0 && !res.timedOut) {
      outcomes[i].status = 'SUCCEEDED';
      completed.push({ index: i, step });
      if (config.eventJournalEnabled) {
        await deps.eventStore.append({
          eventId: `${sagaId}:step:${step.name}:succeeded`,
          streamId: `saga:${sagaId}`,
          type: 'saga.step_succeeded',
          correlationId: input.definition.correlationId ?? sagaId,
          payload: { sagaId, stepName: step.name, index: i, exitCode: res.exitCode, durationMs: res.durationMs },
        });
      }
    } else {
      outcomes[i].status = 'FAILED';
      failedIndex = i;
      if (config.eventJournalEnabled) {
        await deps.eventStore.append({
          eventId: `${sagaId}:step:${step.name}:failed`,
          streamId: `saga:${sagaId}`,
          type: 'saga.step_failed',
          correlationId: input.definition.correlationId ?? sagaId,
          payload: {
            sagaId,
            stepName: step.name,
            index: i,
            exitCode: res.exitCode,
            timedOut: res.timedOut,
            stderr: res.stderr.slice(0, 2000),
          },
        });
      }
      break;
    }
  }

  if (failedIndex === -1) {
    if (config.eventJournalEnabled) {
      await deps.eventStore.append({
        eventId: `${sagaId}:completed`,
        streamId: `saga:${sagaId}`,
        type: 'saga.completed',
        correlationId: input.definition.correlationId ?? sagaId,
        payload: { sagaId, name: input.definition.name, preSagaCheckpointId },
      });
    }
    return {
      sagaId,
      name: input.definition.name,
      status: 'SUCCEEDED',
      preSagaCheckpointId,
      steps: outcomes,
      manualRemediation: [],
      warnings,
    };
  }

  for (let i = failedIndex + 1; i < outcomes.length; i += 1) {
    outcomes[i].status = 'SKIPPED';
  }

  const manualRemediation: string[] = [];
  let hasIncomplete = false;

  // Compensate strictly in reverse execution order.
  for (let i = completed.length - 1; i >= 0; i -= 1) {
    const { index, step } = completed[i];
    if (!step.compensate) {
      if (step.reversibility === 'reversible') {
        outcomes[index].status = 'COMPENSATED';
      } else {
        outcomes[index].status = 'COMPENSATION_FAILED';
        outcomes[index].compensationError = 'No compensation command configured for side-effect step.';
        manualRemediation.push(`Manually undo step "${step.name}" (original action: ${step.action}).`);
        hasIncomplete = true;
      }
      continue;
    }

    const compRes = await runCommandWithRetries(
      deps.commandRunner,
      step.compensate,
      {
        cwd: input.cwd,
        timeoutMs: step.timeoutMs,
        env: {
          AGENT_UNDO_SAGA_ID: sagaId,
          AGENT_UNDO_STEP_NAME: step.name,
          AGENT_UNDO_IDEMPOTENCY_KEY: `${step.idempotencyKey ?? `${sagaId}:${step.name}`}:compensate`,
          AGENT_UNDO_RETRY_ATTEMPT: String(1),
        },
      },
      step.maxRetries ?? 0,
      step.retryBackoffMs ?? 0,
    );
    outcomes[index].compensationExitCode = compRes.exitCode;

    if (compRes.exitCode === 0 && !compRes.timedOut) {
      outcomes[index].status = 'COMPENSATED';
      if (config.eventJournalEnabled) {
        await deps.eventStore.append({
          eventId: `${sagaId}:step:${step.name}:compensated`,
          streamId: `saga:${sagaId}`,
          type: 'saga.step_compensated',
          correlationId: input.definition.correlationId ?? sagaId,
          payload: { sagaId, stepName: step.name, index, exitCode: 0 },
        });
      }
    } else {
      outcomes[index].status = 'COMPENSATION_FAILED';
      outcomes[index].compensationError = compRes.stderr.trim() || `Exit code ${compRes.exitCode}`;
      manualRemediation.push(
        `Compensation failed for step "${step.name}". Run manually: ${step.compensate} (error: ${outcomes[index].compensationError})`,
      );
      hasIncomplete = true;
      if (config.eventJournalEnabled) {
        await deps.eventStore.append({
          eventId: `${sagaId}:step:${step.name}:compensation_failed`,
          streamId: `saga:${sagaId}`,
          type: 'saga.compensation_failed',
          correlationId: input.definition.correlationId ?? sagaId,
          payload: {
            sagaId,
            stepName: step.name,
            index,
            exitCode: compRes.exitCode,
            error: outcomes[index].compensationError,
          },
        });
      }
    }
  }

  const finalStatus = hasIncomplete ? 'COMPENSATION_INCOMPLETE' : 'ROLLED_BACK';
  if (config.eventJournalEnabled) {
    await deps.eventStore.append({
      eventId: `${sagaId}:finished`,
      streamId: `saga:${sagaId}`,
      type: finalStatus === 'ROLLED_BACK' ? 'saga.rolled_back' : 'saga.compensation_incomplete',
      correlationId: input.definition.correlationId ?? sagaId,
      payload: { sagaId, name: input.definition.name, manualRemediation },
    });
  }

  return {
    sagaId,
    name: input.definition.name,
    status: finalStatus,
    preSagaCheckpointId,
    steps: outcomes,
    manualRemediation,
    warnings,
  };
}

export async function compensateSagaById(
  deps: RunSagaDeps,
  input: { sagaId: string; cwd: string; dryRun?: boolean },
): Promise<SagaResult> {
  const config = await deps.configStore.read();
  if (!config) {
    throw new UndoError('NOT_INITIALIZED', 'agent-undo is not initialized in this workspace.');
  }
  if (!config.eventJournalEnabled || !config.sagaEnabled) {
    throw new UndoError('BACKEND_DISABLED', `Saga compensation requires saga-compensator or full-stack profile.`);
  }

  const events = await deps.eventStore.list({ streamId: `saga:${input.sagaId}` });
  const started = events.find((e) => e.type === 'saga.started');
  if (!started) {
    throw new UndoError('NOT_FOUND', `Saga "${input.sagaId}" not found in event journal.`);
  }
  const alreadyRolledBack = events.some((e) => e.type === 'saga.rolled_back');
  if (alreadyRolledBack) {
    throw new UndoError('CONFLICT', `Saga "${input.sagaId}" has already been rolled back.`);
  }

  const name = String(started.payload.name ?? input.sagaId);
  const steps = (started.payload.steps ?? []) as SagaStepDefinition[];
  const preSagaCheckpointId = started.payload.preSagaCheckpointId as string | undefined;
  const succeededNames = new Set(
    events.filter((e) => e.type === 'saga.step_succeeded').map((e) => String(e.payload.stepName)),
  );
  const alreadyCompensated = new Set(
    events.filter((e) => e.type === 'saga.step_compensated').map((e) => String(e.payload.stepName)),
  );

  const outcomes: SagaStepOutcome[] = steps.map((s) => ({
    name: s.name,
    reversibility: s.reversibility,
    status: alreadyCompensated.has(s.name) ? 'COMPENSATED' : succeededNames.has(s.name) ? 'SUCCEEDED' : 'SKIPPED',
    durationMs: 0,
  }));

  if (input.dryRun) {
    return {
      sagaId: input.sagaId,
      name,
      status: 'DRY_RUN',
      preSagaCheckpointId,
      steps: outcomes,
      manualRemediation: [],
      warnings: [],
    };
  }

  const manualRemediation: string[] = [];
  let hasIncomplete = false;

  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (!succeededNames.has(step.name) || alreadyCompensated.has(step.name)) {
      continue;
    }
    if (!step.compensate) {
      if (step.reversibility === 'reversible') {
        outcomes[i].status = 'COMPENSATED';
      } else {
        outcomes[i].status = 'COMPENSATION_FAILED';
        outcomes[i].compensationError = 'No compensation command configured.';
        manualRemediation.push(`Manually undo step "${step.name}" (original action: ${step.action}).`);
        hasIncomplete = true;
      }
      continue;
    }

    const res = await runCommandWithRetries(
      deps.commandRunner,
      step.compensate,
      {
        cwd: input.cwd,
        timeoutMs: step.timeoutMs,
        env: {
          AGENT_UNDO_SAGA_ID: input.sagaId,
          AGENT_UNDO_STEP_NAME: step.name,
          AGENT_UNDO_IDEMPOTENCY_KEY: `${step.idempotencyKey ?? `${input.sagaId}:${step.name}`}:manual-compensate`,
          AGENT_UNDO_RETRY_ATTEMPT: String(1),
        },
      },
      step.maxRetries ?? 0,
      step.retryBackoffMs ?? 0,
    );
    outcomes[i].compensationExitCode = res.exitCode;
    outcomes[i].durationMs = res.durationMs;

    if (res.exitCode === 0 && !res.timedOut) {
      outcomes[i].status = 'COMPENSATED';
      await deps.eventStore.append({
        eventId: `${input.sagaId}:manual:step:${step.name}:compensated`,
        streamId: `saga:${input.sagaId}`,
        type: 'saga.step_compensated',
        correlationId: input.sagaId,
        payload: { sagaId: input.sagaId, stepName: step.name, index: i, manual: true },
      });
    } else {
      outcomes[i].status = 'COMPENSATION_FAILED';
      outcomes[i].compensationError = res.stderr.trim() || `Exit code ${res.exitCode}`;
      manualRemediation.push(`Compensation failed for "${step.name}": ${step.compensate}`);
      hasIncomplete = true;
    }
  }

  const status = hasIncomplete ? 'COMPENSATION_INCOMPLETE' : 'ROLLED_BACK';
  await deps.eventStore.append({
    eventId: `${input.sagaId}:manual:finished`,
    streamId: `saga:${input.sagaId}`,
    type: status === 'ROLLED_BACK' ? 'saga.rolled_back' : 'saga.compensation_incomplete',
    correlationId: input.sagaId,
    payload: { sagaId: input.sagaId, name, manual: true, manualRemediation },
  });

  return {
    sagaId: input.sagaId,
    name,
    status,
    preSagaCheckpointId,
    steps: outcomes,
    manualRemediation,
    warnings: [],
  };
}
