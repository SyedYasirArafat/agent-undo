import { buildConfigFromProfile, PROFILE_SPECS, recommendProfile } from '../domain/policies.ts';
import type { ClockPort, ConfigStorePort, EventStorePort } from '../domain/ports.ts';
import type {
  AgentUndoConfig,
  DeliveryMode,
  IrreversiblePolicy,
  ProfileRecommendation,
  UndoProfile,
} from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

export interface InitProjectInput {
  profile?: UndoProfile | 'auto';
  deliveryModes?: DeliveryMode[];
  autoCheckpointOnHook?: boolean;
  irreversiblePolicy?: IrreversiblePolicy;
  retentionLimit?: number;
  ignorePatterns?: string[];
  force?: boolean;
}

export interface InitProjectResult {
  config: AgentUndoConfig;
  recommendation: ProfileRecommendation;
  created: boolean;
}

export interface InitProjectDeps {
  configStore: ConfigStorePort;
  eventStore: EventStorePort;
  clock: ClockPort;
}

export async function initProject(
  deps: InitProjectDeps,
  input: InitProjectInput = {},
): Promise<InitProjectResult> {
  const signals = await deps.configStore.scanSignals();
  const recommendation = recommendProfile(signals);
  const existing = await deps.configStore.read();

  if (existing && !input.force) {
    throw new UndoError(
      'CONFLICT',
      `Project is already initialized with profile "${existing.profile}".`,
      { suggestion: 'Pass --force to overwrite .agent-undo/config.json with a new profile.' },
    );
  }

  let selectedProfile: UndoProfile;
  if (!input.profile || input.profile === 'auto') {
    selectedProfile = recommendation.recommendedProfile;
  } else {
    if (!(input.profile in PROFILE_SPECS)) {
      throw new UndoError(
        'INVALID_INPUT',
        `Unknown profile "${input.profile}". Valid profiles: ${Object.keys(PROFILE_SPECS).join(', ')}, auto.`,
      );
    }
    selectedProfile = input.profile;
  }

  const base = buildConfigFromProfile(selectedProfile, {
    isGitRepo: signals.isGitRepo,
    isGitWritable: signals.isGitWritable,
    deliveryModes: input.deliveryModes ?? recommendation.recommendedDeliveryModes,
    autoCheckpointOnHook: input.autoCheckpointOnHook ?? recommendation.suggestedConfig.autoCheckpointOnHook,
    irreversiblePolicy: input.irreversiblePolicy ?? recommendation.suggestedConfig.irreversiblePolicy,
    retentionLimit: input.retentionLimit,
    ignorePatterns: input.ignorePatterns,
  });

  const now = deps.clock.nowIso();
  const config: AgentUndoConfig = {
    ...base,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  await deps.configStore.write(config);

  if (config.eventJournalEnabled) {
    await deps.eventStore.append({
      eventId: deps.clock.generateId('evt'),
      streamId: 'project:config',
      type: existing ? 'project.reconfigured' : 'project.initialized',
      payload: {
        profile: config.profile,
        snapshotBackend: config.snapshotBackend,
        eventJournalEnabled: config.eventJournalEnabled,
        sagaEnabled: config.sagaEnabled,
        deliveryModes: config.deliveryModes,
        recommendedProfile: recommendation.recommendedProfile,
      },
    });
  }

  return {
    config,
    recommendation,
    created: !existing,
  };
}
