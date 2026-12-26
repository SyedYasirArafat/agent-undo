import type {
  CheckpointRecord,
  DoctorReport,
  FileDiff,
  GcResult,
  JournalVerifyResult,
  ProfileRecommendation,
  ReversibilityClassification,
  RollbackResult,
  SagaResult,
  UndoEvent,
} from '../domain/types.ts';
import type { StatusReport } from '../use-cases/inspect-status.ts';
import type { UndoLastResult } from '../use-cases/undo-last.ts';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatRecommendation(rec: ProfileRecommendation): string {
  const lines = [
    `Recommended profile: ${rec.recommendedProfile} (confidence: ${rec.confidence})`,
    `Delivery modes:      ${rec.recommendedDeliveryModes.join(', ')}`,
    `Snapshot backend:    ${rec.suggestedConfig.snapshotBackend}`,
    `Event journal:       ${rec.suggestedConfig.eventJournalEnabled ? 'enabled' : 'disabled'}`,
    `Saga compensator:    ${rec.suggestedConfig.sagaEnabled ? 'enabled' : 'disabled'}`,
    `Irreversible policy: ${rec.suggestedConfig.irreversiblePolicy}`,
    '',
    'Why:',
    ...rec.rationale.map((r) => `  - ${r}`),
    '',
    'Alternatives:',
    ...rec.alternatives.map((a) => `  - ${a.profile}: ${a.whenToChoose}`),
  ];
  return lines.join('\n');
}

export function formatStatus(report: StatusReport): string {
  if (!report.initialized || !report.config) {
    return 'Not initialized. Run `agent-undo detect` then `agent-undo init --profile auto`.';
  }
  const c = report.config;
  const lines = [
    `Profile:       ${c.profile} (backend=${c.snapshotBackend}, journal=${c.eventJournalEnabled}, saga=${c.sagaEnabled})`,
    `Delivery:      ${c.deliveryModes.join(', ')} (autoCheckpointOnHook=${c.autoCheckpointOnHook})`,
    `Policy:        irreversible=${c.irreversiblePolicy}, retention=${c.retentionLimit}`,
    `Checkpoints:   ${report.checkpointCount}${report.latestCheckpoint ? ` (latest: ${report.latestCheckpoint.id} — "${report.latestCheckpoint.label}")` : ''}`,
    `Event journal: ${c.eventJournalEnabled ? `${report.journalEvents} event(s), valid=${report.journalValid}` : 'disabled'}`,
  ];
  return lines.join('\n');
}

export function formatCheckpoints(items: CheckpointRecord[]): string {
  if (items.length === 0) return 'No checkpoints found.';
  return items
    .map((c) => `${c.id}  [${c.backend}/${c.kind}]  ${c.createdAt}  (${c.fileCount ?? '?'} files)  ${c.label}`)
    .join('\n');
}

export function formatDiff(diff: FileDiff): string {
  const total = diff.added.length + diff.modified.length + diff.deleted.length;
  if (total === 0) return 'Working tree matches checkpoint (no changes).';
  const lines: string[] = [];
  for (const p of diff.added) lines.push(`  + ${p} (added)`);
  for (const p of diff.modified) lines.push(`  ~ ${p} (modified)`);
  for (const p of diff.deleted) lines.push(`  - ${p} (deleted)`);
  return `Diff summary: ${diff.added.length} added, ${diff.modified.length} modified, ${diff.deleted.length} deleted\n${lines.join('\n')}`;
}

export function formatRollback(res: RollbackResult): string {
  const header = res.dryRun
    ? `[DRY RUN] Rollback preview for ${res.checkpointId}`
    : `Rolled back to ${res.checkpointId}${res.safetyCheckpointId ? ` (safety backup: ${res.safetyCheckpointId})` : ''}`;
  const details = res.dryRun
    ? formatDiff(res.diff)
    : `Restored: ${res.restoredPaths.length} file(s), Removed: ${res.removedPaths.length} file(s)`;
  return `${header}\n${details}`;
}

export function formatClassify(res: ReversibilityClassification): string {
  const lines = [
    `Tier: ${res.tier.toUpperCase()}`,
    ...res.reasons.map((r) => `  - ${r}`),
  ];
  if (res.suggestedCompensation) {
    lines.push(`Suggested compensation: ${res.suggestedCompensation}`);
  }
  return lines.join('\n');
}

export function formatVerify(res: JournalVerifyResult): string {
  if (res.valid) {
    return `VALID — ${res.totalEvents} event(s), head hash: ${res.headHash}`;
  }
  return [
    `INVALID — ${res.errors.length} error(s) in ${res.totalEvents} event(s):`,
    ...res.errors.map((e) => `  line ${e.line}: ${e.reason}`),
  ].join('\n');
}

export function formatEvents(events: UndoEvent[]): string {
  if (events.length === 0) return 'No journal events.';
  return events
    .map((e) => `#${e.version}  ${e.timestamp}  ${e.type}  [${e.streamId}]  ${e.hash.slice(0, 12)}`)
    .join('\n');
}

export function formatSaga(res: SagaResult): string {
  const lines = [
    `Saga "${res.name}" (${res.sagaId}): ${res.status}`,
    ...(res.preSagaCheckpointId ? [`Pre-saga checkpoint: ${res.preSagaCheckpointId}`] : []),
    ...res.steps.map((s) => `  - ${s.name} [${s.reversibility}]: ${s.status} (${s.durationMs}ms)`),
  ];
  if (res.warnings.length > 0) {
    lines.push('Warnings:', ...res.warnings.map((w) => `  ! ${w}`));
  }
  if (res.manualRemediation.length > 0) {
    lines.push('Manual remediation required:', ...res.manualRemediation.map((m) => `  * ${m}`));
  }
  return lines.join('\n');
}

export function formatUndoLast(res: UndoLastResult): string {
  return res.mode === 'checkpoint' ? formatRollback(res.rollback) : formatSaga(res.saga);
}

export function formatDoctor(report: DoctorReport): string {
  const lines = [
    `agent-undo doctor: ${report.healthy ? 'HEALTHY' : 'ISSUES FOUND'}`,
    '',
    ...report.checks.flatMap((c) => {
      const icon = c.status === 'ok' ? '[OK]' : c.status === 'warn' ? '[WARN]' : '[FAIL]';
      const out = [`  ${icon} ${c.name}: ${c.message}`];
      if (c.suggestion) out.push(`         -> ${c.suggestion}`);
      return out;
    }),
  ];
  if (report.metrics.blobCount !== undefined) {
    lines.push('', `Storage: ${report.metrics.blobCount} blob(s), ${formatBytes(report.metrics.blobBytes ?? 0)}`);
  }
  return lines.join('\n');
}

export function formatGc(res: GcResult): string {
  return `GC complete: pruned ${res.prunedCheckpoints.length} checkpoint(s), removed ${res.removedBlobs} orphan blob(s), reclaimed ${formatBytes(res.reclaimedBytes)}.`;
}
