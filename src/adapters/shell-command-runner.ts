import { spawn } from 'node:child_process';
import type { CommandRunnerPort } from '../domain/ports.ts';
import type { CommandResult } from '../domain/types.ts';

export class ShellCommandRunner implements CommandRunnerPort {
  async run(
    command: string,
    options: { cwd: string; timeoutMs?: number; env?: Record<string, string | undefined> },
  ): Promise<CommandResult> {
    const start = Date.now();
    const timeoutMs = options.timeoutMs ?? 30_000;

    return new Promise<CommandResult>((resolve) => {
      const child = spawn(command, {
        cwd: options.cwd,
        shell: true,
        env: { ...process.env, ...options.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 1_500).unref();
      }, timeoutMs);
      timer.unref();

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          exitCode: 127,
          stdout,
          stderr: stderr ? `${stderr}\n${err.message}` : err.message,
          timedOut,
          durationMs: Date.now() - start,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          stdout,
          stderr: timedOut ? `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim() : stderr,
          timedOut,
          durationMs: Date.now() - start,
        });
      });
    });
  }
}
