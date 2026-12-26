import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../domain/policies.ts';
import type { ClockPort, EventStorePort } from '../domain/ports.ts';
import type { AppendEventInput, JournalVerifyResult, UndoEvent } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

function computeHash(eventWithoutHash: Omit<UndoEvent, 'hash'>): string {
  return crypto.createHash('sha256').update(canonicalJson(eventWithoutHash)).digest('hex');
}

export class JsonlEventStore implements EventStorePort {
  readonly filePath: string;
  private readonly clock: ClockPort;

  constructor(rootDir: string, clock: ClockPort) {
    this.filePath = path.join(path.resolve(rootDir), '.agent-undo', 'journal', 'events.jsonl');
    this.clock = clock;
  }

  private async readAllRaw(): Promise<string[]> {
    try {
      const content = await fs.readFile(this.filePath, 'utf8');
      if (!content.trim()) return [];
      return content.split('\n').filter((line) => line.trim().length > 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  private async readAllEvents(): Promise<UndoEvent[]> {
    const lines = await this.readAllRaw();
    const events: UndoEvent[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      try {
        events.push(JSON.parse(lines[i]) as UndoEvent);
      } catch (error) {
        throw new UndoError(
          'CORRUPT_JOURNAL',
          `Corrupt JSON at line ${i + 1} of event journal: ${(error as Error).message}`,
          { suggestion: 'Inspect .agent-undo/journal/events.jsonl and run `agent-undo verify`.' },
        );
      }
    }
    return events;
  }

  async latestVersion(): Promise<number> {
    const events = await this.readAllEvents();
    return events.length === 0 ? 0 : events[events.length - 1].version;
  }

  async append(input: AppendEventInput): Promise<UndoEvent> {
    if (!input.eventId || !input.streamId || !input.type) {
      throw new UndoError('INVALID_INPUT', 'eventId, streamId, and type are required to append an event.');
    }

    const existing = await this.readAllEvents();
    const duplicate = existing.find((e) => e.eventId === input.eventId);
    if (duplicate) {
      return duplicate;
    }

    const currentVersion = existing.length === 0 ? 0 : existing[existing.length - 1].version;
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw new UndoError(
        'CONFLICT',
        `Optimistic concurrency conflict: expected version ${input.expectedVersion}, actual ${currentVersion}.`,
        { suggestion: 'Reload latest journal state and retry with the current version.' },
      );
    }

    const prevHash = existing.length === 0 ? 'GENESIS' : existing[existing.length - 1].hash;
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
    const event: UndoEvent = {
      ...base,
      hash: computeHash(base),
    };

    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.appendFile(this.filePath, `${canonicalJson(event)}\n`, 'utf8');
    return event;
  }

  async list(options?: { streamId?: string; type?: string; limit?: number }): Promise<UndoEvent[]> {
    let events = await this.readAllEvents();
    if (options?.streamId) {
      events = events.filter((e) => e.streamId === options.streamId);
    }
    if (options?.type) {
      events = events.filter((e) => e.type === options.type);
    }
    if (options?.limit && options.limit > 0) {
      events = events.slice(-options.limit);
    }
    return events;
  }

  async verify(): Promise<JournalVerifyResult> {
    const lines = await this.readAllRaw();
    const errors: JournalVerifyResult['errors'] = [];
    let expectedPrevHash = 'GENESIS';
    let expectedVersion = 1;

    for (let i = 0; i < lines.length; i += 1) {
      let parsed: UndoEvent;
      try {
        parsed = JSON.parse(lines[i]) as UndoEvent;
      } catch (error) {
        errors.push({ line: i + 1, reason: `Invalid JSON: ${(error as Error).message}` });
        continue;
      }

      if (parsed.version !== expectedVersion) {
        errors.push({
          line: i + 1,
          version: parsed.version,
          reason: `Expected version ${expectedVersion}, got ${parsed.version}.`,
        });
      }
      if (parsed.prevHash !== expectedPrevHash) {
        errors.push({
          line: i + 1,
          version: parsed.version,
          reason: `Broken hash link: expected prevHash ${expectedPrevHash}, got ${parsed.prevHash}.`,
        });
      }

      const { hash, ...rest } = parsed;
      const actualHash = computeHash(rest);
      if (hash !== actualHash) {
        errors.push({
          line: i + 1,
          version: parsed.version,
          reason: `Hash mismatch: stored ${hash}, computed ${actualHash}.`,
        });
      }

      expectedPrevHash = hash;
      expectedVersion = (typeof parsed.version === 'number' ? parsed.version : expectedVersion) + 1;
    }

    return {
      valid: errors.length === 0,
      totalEvents: lines.length,
      headHash: expectedPrevHash,
      errors,
    };
  }
}
