import path from 'node:path';
import type {
  AgentUndoConfig,
  DeliveryMode,
  ProfileRecommendation,
  ProjectSignals,
  ReversibilityClassification,
  ReversibilityTier,
  SnapshotBackend,
  UndoProfile,
} from './types.ts';
import { UndoError } from './types.ts';

export const DEFAULT_IGNORE_PATTERNS = [
  '.agent-undo',
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'target',
];

export const PROFILE_SPECS: Record<
  UndoProfile,
  {
    description: string;
    snapshotBackend: SnapshotBackend;
    eventJournalEnabled: boolean;
    sagaEnabled: boolean;
    whenToChoose: string;
  }
> = {
  'git-snapshot': {
    description: 'Non-destructive git ref checkpoints (refs/agent-undo/*) without touching HEAD or staging index.',
    snapshotBackend: 'git',
    eventJournalEnabled: false,
    sagaEnabled: false,
    whenToChoose: 'Standard git code repo where edits are local files and low overhead matters most.',
  },
  'fs-snapshot': {
    description: 'Content-addressed SHA-256 file snapshots for non-git workspaces.',
    snapshotBackend: 'fs',
    eventJournalEnabled: false,
    sagaEnabled: false,
    whenToChoose: 'Workspace has no git repo (scratch folder, docs, standalone scripts).',
  },
  'event-journal': {
    description: 'Append-only, SHA-256 hash-chained JSONL action ledger with tamper verification.',
    snapshotBackend: 'none',
    eventJournalEnabled: true,
    sagaEnabled: false,
    whenToChoose: 'Audit-first, compliance, or read-mostly analysis workflows needing immutable action logs.',
  },
  'saga-compensator': {
    description: 'Ordered step orchestrator with reverse-order compensating actions and irreversibility gates.',
    snapshotBackend: 'none',
    eventJournalEnabled: true,
    sagaEnabled: true,
    whenToChoose: 'Infra, database migrations, deployments, or API workflows with external side effects.',
  },
  'full-stack': {
    description: 'All three systems enabled: working-tree snapshots + hash-chained event journal + saga compensator.',
    snapshotBackend: 'git',
    eventJournalEnabled: true,
    sagaEnabled: true,
    whenToChoose: 'Production repos mixing code edits, migrations, infra, or multi-agent tooling.',
  },
};

const IRREVERSIBLE_RULES: Array<{ pattern: RegExp; reason: string; hint?: string }> = [
  { pattern: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b/i, reason: 'Recursive force delete (rm -rf) bypasses trash/recovery.' },
  { pattern: /\bgit\s+push\s+.*(--force|--force-with-lease|\s-f\b)/i, reason: 'Force push rewrites remote git history.' },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: 'Hard reset discards uncommitted working tree and index changes.' },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/i, reason: 'git clean -f permanently deletes untracked files.' },
  { pattern: /\bdrop\s+(table|database|schema|index)\b/i, reason: 'SQL DROP permanently removes database objects/data.' },
  { pattern: /\btruncate\s+table\b/i, reason: 'SQL TRUNCATE removes all rows without standard row-level rollback.' },
  { pattern: /\bterraform\s+destroy\b/i, reason: 'terraform destroy tears down live infrastructure.' },
  { pattern: /\bkubectl\s+delete\b/i, reason: 'kubectl delete removes live cluster resources.' },
  { pattern: /\bhelm\s+uninstall\b/i, reason: 'helm uninstall removes deployed releases.' },
  { pattern: /\bdocker\s+(system|volume|image)\s+prune\b/i, reason: 'Docker prune permanently removes containers, images, or volumes.' },
  { pattern: /\bnpm\s+publish\b/i, reason: 'Publishing a package to a registry is effectively irreversible.' },
  { pattern: /\bcurl\b.*(-X|--request)\s+DELETE\b/i, reason: 'HTTP DELETE against external API may permanently delete remote state.' },
  { pattern: /\b(mkfs|dd\s+if=|shred\s+)\b/i, reason: 'Low-level disk/wipe command destroys data irreversibly.' },
  { pattern: /\bsendmail\b|\bmail\s+-s\b/i, reason: 'Sending external email/messages cannot be unsent.' },
];

const COMPENSATABLE_RULES: Array<{ pattern: RegExp; reason: string; hint: string }> = [
  { pattern: /\bmigrate\b|\bprisma\s+migrate\b|\balembic\s+upgrade\b|\bflyway\b/i, reason: 'Database migration may have a down/rollback migration.', hint: 'Provide the matching down/rollback migration command.' },
  { pattern: /\bnpm\s+install\b|\bpnpm\s+add\b|\byarn\s+add\b|\bpip\s+install\b/i, reason: 'Package installation modifies lockfiles and dependencies.', hint: 'Restore package manifest/lockfile or run matching uninstall.' },
  { pattern: /\bgit\s+commit\b/i, reason: 'Local commit can be reverted or soft-reset.', hint: 'Use git revert <sha> (or git reset --soft HEAD~1 if unpushed).' },
  { pattern: /\bgit\s+checkout\s+-b\b|\bgit\s+branch\b/i, reason: 'Branch creation can be undone by deleting the branch.', hint: 'Switch back and delete the temporary branch.' },
  { pattern: /\bdocker\s+(compose\s+up|run|start)\b/i, reason: 'Started container can be stopped/removed.', hint: 'Use docker stop/rm or docker compose down.' },
  { pattern: /\bcurl\b.*(-X|--request)\s+(POST|PUT|PATCH)\b/i, reason: 'Remote mutation may support an inverse API call.', hint: 'Register an explicit compensating API call (DELETE or restore previous payload).' },
  { pattern: /\bmkdir\b/i, reason: 'Directory creation can be compensated by rmdir.', hint: 'rmdir <dir> if empty.' },
  { pattern: /\bcp\b|\bmv\b/i, reason: 'Copy/move can be undone with checkpoint restore or inverse move.', hint: 'Create a checkpoint before running or register inverse mv/rm.' },
];

const MUTATING_TOOL_PATTERNS = [
  /write/i,
  /edit/i,
  /patch/i,
  /replace/i,
  /delete/i,
  /remove/i,
  /create/i,
  /bash/i,
  /shell/i,
  /command/i,
  /exec/i,
  /terminal/i,
  /run_/i,
];

export function classifyReversibility(commandOrAction: string): ReversibilityClassification {
  const input = commandOrAction.trim();
  if (!input) {
    return { tier: 'reversible', reasons: ['Empty action has no side effects.'] };
  }

  const irreversibleReasons: string[] = [];
  for (const rule of IRREVERSIBLE_RULES) {
    if (rule.pattern.test(input)) {
      irreversibleReasons.push(rule.reason);
    }
  }
  if (irreversibleReasons.length > 0) {
    return {
      tier: 'irreversible',
      reasons: irreversibleReasons,
    };
  }

  const compensatableReasons: string[] = [];
  let suggestedCompensation: string | undefined;
  for (const rule of COMPENSATABLE_RULES) {
    if (rule.pattern.test(input)) {
      compensatableReasons.push(rule.reason);
      if (!suggestedCompensation) {
        suggestedCompensation = rule.hint;
      }
    }
  }
  if (compensatableReasons.length > 0) {
    return {
      tier: 'compensatable',
      reasons: compensatableReasons,
      suggestedCompensation,
    };
  }

  return {
    tier: 'reversible',
    reasons: ['No known irreversible or external side-effect pattern detected; covered by working-tree snapshot.'],
  };
}

export function isMutatingToolName(toolName: string): boolean {
  return MUTATING_TOOL_PATTERNS.some((pattern) => pattern.test(toolName));
}

export function resolveSnapshotBackend(
  profile: UndoProfile,
  isGitRepo: boolean,
  isGitWritable = true,
): SnapshotBackend {
  const spec = PROFILE_SPECS[profile];
  if (spec.snapshotBackend === 'none') {
    return 'none';
  }
  if (profile === 'full-stack') {
    return isGitRepo && isGitWritable ? 'git' : 'fs';
  }
  if (profile === 'git-snapshot' && (!isGitRepo || !isGitWritable)) {
    return 'fs';
  }
  return spec.snapshotBackend;
}

export function buildConfigFromProfile(
  profile: UndoProfile,
  options: {
    isGitRepo: boolean;
    isGitWritable?: boolean;
    deliveryModes?: DeliveryMode[];
    autoCheckpointOnHook?: boolean;
    irreversiblePolicy?: AgentUndoConfig['irreversiblePolicy'];
    retentionLimit?: number;
    ignorePatterns?: string[];
  },
): Omit<AgentUndoConfig, 'createdAt' | 'updatedAt'> {
  const spec = PROFILE_SPECS[profile];
  const snapshotBackend = resolveSnapshotBackend(profile, options.isGitRepo, options.isGitWritable ?? true);
  return {
    schemaVersion: 1,
    profile,
    snapshotBackend,
    eventJournalEnabled: spec.eventJournalEnabled,
    sagaEnabled: spec.sagaEnabled,
    deliveryModes: options.deliveryModes && options.deliveryModes.length > 0
      ? [...new Set(options.deliveryModes)]
      : ['skill-cli'],
    autoCheckpointOnHook: options.autoCheckpointOnHook ?? false,
    irreversiblePolicy: options.irreversiblePolicy ?? 'block',
    retentionLimit: options.retentionLimit ?? 50,
    ignorePatterns: options.ignorePatterns && options.ignorePatterns.length > 0
      ? [...new Set(options.ignorePatterns)]
      : [...DEFAULT_IGNORE_PATTERNS],
  };
}

export function recommendProfile(signals: ProjectSignals): ProfileRecommendation {
  const rationale: string[] = [];
  let recommendedProfile: UndoProfile;
  let confidence: ProfileRecommendation['confidence'] = 'medium';

  const hasSideEffects = signals.hasMigrationsOrDb || signals.hasInfraOrDeploy || signals.hasApiOrExternalSdk;

  if (signals.isGitRepo && (hasSideEffects || signals.hasComplianceKeywords)) {
    recommendedProfile = 'full-stack';
    confidence = 'high';
    rationale.push('Workspace is a git repository with external side-effect or audit signals.');
    if (signals.hasMigrationsOrDb) rationale.push('Detected database/migration artifacts requiring saga compensation.');
    if (signals.hasInfraOrDeploy) rationale.push('Detected infrastructure/deploy files (e.g. Docker/Terraform/K8s/CI).');
    if (signals.hasApiOrExternalSdk) rationale.push('Detected external API/SDK integration patterns.');
    if (signals.hasComplianceKeywords) rationale.push('Detected audit/compliance signals favoring a hash-chained event journal.');
  } else if (!signals.isGitRepo && hasSideEffects) {
    recommendedProfile = 'saga-compensator';
    confidence = 'medium';
    rationale.push('Workspace is not a git repo, but contains DB/infra/API side-effect signals.');
    rationale.push('Saga compensator + event journal protects multi-step side effects; consider initializing git or upgrading to full-stack (with fs snapshots).');
  } else if (signals.hasComplianceKeywords && signals.hasDocsOnly) {
    recommendedProfile = 'event-journal';
    confidence = 'medium';
    rationale.push('Workspace looks audit/documentation-focused with low code-churn signals.');
  } else if (signals.isGitRepo) {
    recommendedProfile = 'git-snapshot';
    confidence = 'high';
    rationale.push('Workspace is a git repository without heavy DB/infra/external side-effect signals.');
    rationale.push('Non-destructive git ref checkpoints protect tracked and untracked files without altering HEAD or staging.');
  } else {
    recommendedProfile = 'fs-snapshot';
    confidence = 'high';
    rationale.push('Workspace is not a git repository; content-addressed FS snapshots work immediately with zero git setup.');
  }

  const deliveryModes: DeliveryMode[] = ['skill-cli'];
  if (signals.hasMcpConfig) {
    deliveryModes.push('mcp');
    rationale.push('Detected MCP configuration in workspace — MCP tool server mode recommended.');
  }
  if (signals.hasHooksOrAgentsDir || hasSideEffects) {
    deliveryModes.push('hooks');
    rationale.push('Recommended lifecycle hooks for automatic pre-tool safety checks and optional checkpoints.');
  }

  const alternatives = (Object.keys(PROFILE_SPECS) as UndoProfile[])
    .filter((p) => p !== recommendedProfile)
    .map((profile) => ({
      profile,
      whenToChoose: PROFILE_SPECS[profile].whenToChoose,
    }));

  const suggestedConfig = buildConfigFromProfile(recommendedProfile, {
    isGitRepo: signals.isGitRepo,
    isGitWritable: signals.isGitWritable,
    deliveryModes,
    autoCheckpointOnHook: deliveryModes.includes('hooks') && (recommendedProfile === 'git-snapshot' || recommendedProfile === 'fs-snapshot' || recommendedProfile === 'full-stack'),
    irreversiblePolicy: hasSideEffects ? 'block' : 'warn',
  });

  if (signals.isGitRepo && !signals.isGitWritable && (recommendedProfile === 'git-snapshot' || recommendedProfile === 'full-stack')) {
    rationale.push('.git/objects appears read-only in this environment — using fs content-addressed blob snapshots as a safe fallback.');
  }

  return {
    recommendedProfile,
    recommendedDeliveryModes: deliveryModes,
    confidence,
    summary: `Recommended "${recommendedProfile}" (${suggestedConfig.snapshotBackend} snapshots, journal=${suggestedConfig.eventJournalEnabled}, saga=${suggestedConfig.sagaEnabled}) via [${deliveryModes.join(', ')}].`,
    rationale,
    alternatives,
    signals,
    suggestedConfig,
  };
}

export function assertSafeRelativePath(
  rootDir: string,
  candidatePath: string,
  options?: { allowAgentUndoDir?: boolean },
): string {
  if (!candidatePath || candidatePath.includes('\0')) {
    throw new UndoError('INVALID_INPUT', `Invalid path: "${candidatePath}"`);
  }
  if (path.isAbsolute(candidatePath)) {
    throw new UndoError('PATH_TRAVERSAL', `Absolute paths are not allowed: "${candidatePath}"`, {
      suggestion: 'Pass a path relative to the workspace root.',
    });
  }
  const normalized = path.posix.normalize(candidatePath.replaceAll('\\', '/')).replace(/^\.\//, '');
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new UndoError('PATH_TRAVERSAL', `Path escapes workspace root: "${candidatePath}"`);
  }
  const topSegment = normalized.split('/')[0];
  if (topSegment === '.git' || (topSegment === '.agent-undo' && !options?.allowAgentUndoDir)) {
    throw new UndoError('PATH_TRAVERSAL', `Refusing to modify protected directory: "${candidatePath}"`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, normalized);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new UndoError('PATH_TRAVERSAL', `Resolved path escapes workspace root: "${candidatePath}"`);
  }
  return normalized;
}

export function isIgnoredPath(relPath: string, ignorePatterns: string[]): boolean {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  const segments = normalized.split('/');
  for (const pattern of ignorePatterns) {
    const clean = pattern.replace(/\/+$/, '');
    if (!clean) continue;
    if (normalized === clean || normalized.startsWith(clean + '/')) return true;
    if (segments.includes(clean)) return true;
  }
  return false;
}

export function highestReversibilityRisk(tiers: ReversibilityTier[]): ReversibilityTier {
  if (tiers.includes('irreversible')) return 'irreversible';
  if (tiers.includes('compensatable')) return 'compensatable';
  return 'reversible';
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
  return `{${entries.join(',')}}`;
}
