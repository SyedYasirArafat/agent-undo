import crypto from 'node:crypto';
import type { ClockPort } from '../domain/ports.ts';

export class SystemClock implements ClockPort {
  nowIso(): string {
    return new Date().toISOString();
  }

  nowMs(): number {
    return Date.now();
  }

  generateId(prefix: string): string {
    const stamp = new Date().toISOString().replaceAll(/[-:.]/g, '').replace('T', '-').slice(0, 15);
    const rand = crypto.randomBytes(4).toString('hex');
    return `${prefix}-${stamp}-${rand}`;
  }
}
