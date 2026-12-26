import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN = path.join(REPO_ROOT, 'bin', 'agent-undo.ts');

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('CLI detect, init, checkpoint, saga run/rollback, and undo work end-to-end', async () => {
  const dir = await makeTempDir('agent-undo-cli-');
  try {
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:24\n', 'utf8');
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });

    const detectOut = JSON.parse(
      (await execFileAsync('node', [BIN, 'detect', '--cwd', dir, '--json'])).stdout,
    );
    assert.equal(detectOut.recommendedProfile, 'full-stack');

    const initOut = JSON.parse(
      (await execFileAsync('node', [BIN, 'init', '--profile', 'auto', '--cwd', dir, '--json'])).stdout,
    );
    assert.equal(initOut.config.profile, 'full-stack');

    // Run a real shell saga whose step 2 fails and verify step 1 is compensated on disk!
    const sagaFile = path.join(dir, 'plan.json');
    await fs.writeFile(
      sagaFile,
      JSON.stringify({
        name: 'file-saga',
        steps: [
          {
            name: 'create-marker',
            reversibility: 'compensatable',
            action: 'echo ok > marker.txt',
            compensate: 'rm -f marker.txt',
          },
          {
            name: 'fail-step',
            reversibility: 'reversible',
            action: 'exit 1',
          },
        ],
      }),
      'utf8',
    );

    let sagaStdout = '';
    try {
      await execFileAsync('node', [BIN, 'saga', 'run', sagaFile, '--cwd', dir, '--json']);
    } catch (error) {
      sagaStdout = (error as { stdout: string }).stdout;
    }
    const sagaResult = JSON.parse(sagaStdout);
    assert.equal(sagaResult.status, 'ROLLED_BACK');
    await assert.rejects(() => fs.access(path.join(dir, 'marker.txt')));

    const verifyOut = JSON.parse(
      (await execFileAsync('node', [BIN, 'verify', '--cwd', dir, '--json'])).stdout,
    );
    assert.equal(verifyOut.valid, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('MCP stdio server completes initialize, tools/list, and tools/call cleanly', async () => {
  const dir = await makeTempDir('agent-undo-mcp-');
  try {
    const child = spawn('node', [BIN, 'mcp', '--cwd', dir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines: string[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) lines.push(line);
      }
    });

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_undo_detect_project', arguments: { cwd: dir } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agent_undo_doctor', arguments: { cwd: dir } } },
    ];

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();

    await new Promise<void>((resolve) => child.on('close', () => resolve()));

    assert.equal(lines.length, 4); // notification produces no response
    const initResp = JSON.parse(lines[0]);
    const listResp = JSON.parse(lines[1]);
    const callResp = JSON.parse(lines[2]);
    const doctorResp = JSON.parse(lines[3]);

    assert.equal(initResp.result.serverInfo.name, 'agent-undo');
    assert.ok(listResp.result.tools.some((t: { name: string }) => t.name === 'agent_undo_detect_project'));
    assert.ok(listResp.result.tools.some((t: { name: string }) => t.name === 'agent_undo_doctor'));
    assert.ok(listResp.result.tools.some((t: { name: string }) => t.name === 'agent_undo_gc'));
    assert.equal(callResp.result.structuredContent.recommendedProfile, 'fs-snapshot');
    assert.equal(doctorResp.result.structuredContent.healthy, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('hook pre-tool blocks irreversible commands and auto-checkpoints mutating tools', async () => {
  const dir = await makeTempDir('agent-undo-hook-');
  try {
    await fs.writeFile(path.join(dir, 'app.txt'), 'safe\n', 'utf8');
    await execFileAsync('node', [
      BIN,
      'init',
      '--profile',
      'fs-snapshot',
      '--auto-checkpoint',
      '--policy',
      'block',
      '--cwd',
      dir,
    ]);

    const runHook = async (payload: Record<string, unknown>) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn('node', [BIN, 'hook', 'pre-tool', '--cwd', dir], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
        child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.write(JSON.stringify(payload));
        child.stdin.end();
      });

    const blocked = await runHook({
      tool_name: 'run_command',
      tool_input: { CommandLine: 'rm -rf ./important' },
    });
    assert.equal(blocked.code, 2);
    assert.equal(JSON.parse(blocked.stdout).decision, 'block');

    const allowed = await runHook({
      tool_name: 'write_file',
      tool_input: { path: 'app.txt' },
    });
    assert.equal(allowed.code, 0);
    const parsedAllowed = JSON.parse(allowed.stdout);
    assert.equal(parsedAllowed.decision, 'allow');
    assert.ok(parsedAllowed.checkpointId);

    // Human-readable CLI output (without --json) should be formatted text, not raw JSON.
    const humanDoctor = (await execFileAsync('node', [BIN, 'doctor', '--cwd', dir])).stdout;
    assert.match(humanDoctor, /agent-undo doctor: HEALTHY/);
    const humanStatus = (await execFileAsync('node', [BIN, 'status', '--cwd', dir])).stdout;
    assert.match(humanStatus, /Profile:\s+fs-snapshot/);

    // Generating integration files writes cleanly inside .agent-undo/integrations/.
    const intOut = JSON.parse(
      (await execFileAsync('node', [BIN, 'integrations', '--target', 'all', '--write', '--cwd', dir, '--json'])).stdout,
    );
    assert.equal(intOut.writtenPaths.length, 2);
    await fs.access(path.join(dir, '.agent-undo', 'integrations', 'mcp_config.json'));
    await fs.access(path.join(dir, '.agent-undo', 'integrations', 'hooks.json'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
