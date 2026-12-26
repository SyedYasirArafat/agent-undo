import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertSafeRelativePath, DEFAULT_IGNORE_PATTERNS, isIgnoredPath } from '../domain/policies.ts';
import type { ConfigStorePort } from '../domain/ports.ts';
import type { AgentUndoConfig, ProjectSignals } from '../domain/types.ts';
import { UndoError } from '../domain/types.ts';

const execFileAsync = promisify(execFile);

const DB_PATTERNS = [
  /(^|\/)migrations?(\/|$)/i,
  /(^|\/)prisma(\/|$)/i,
  /(^|\/)drizzle(\/|$)/i,
  /alembic\.ini$/i,
  /flyway/i,
  /knexfile\./i,
  /typeorm/i,
  /\.sql$/i,
  /\.db$|\.sqlite/i,
];

const INFRA_PATTERNS = [
  /\.tf$/i,
  /dockerfile/i,
  /docker-compose/i,
  /compose\.ya?ml$/i,
  /(^|\/)k8s(\/|$)/i,
  /(^|\/)kubernetes(\/|$)/i,
  /(^|\/)helm(\/|$)/i,
  /pulumi/i,
  /serverless\.ya?ml$/i,
  /terraform/i,
];

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc', '.pdf']);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.rb', '.php', '.cs', '.c', '.cpp']);
const EXTERNAL_SDK_DEPS = [
  'stripe',
  '@aws-sdk/',
  'aws-sdk',
  '@google-cloud/',
  'twilio',
  'sendgrid',
  '@octokit/',
  'prisma',
  'drizzle-orm',
  'typeorm',
  'sequelize',
  'mongoose',
  'pg',
  'mysql2',
  'ioredis',
  'redis',
  '@kubernetes/',
  'openai',
  '@anthropic-ai/sdk',
];

const COMPLIANCE_KEYWORDS = ['hipaa', 'soc2', 'soc 2', 'gdpr', 'pci', 'audit log', 'audit-trail', 'compliance'];

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function runGitQuick(rootDir: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: rootDir, maxBuffer: 2 * 1024 * 1024 });
    return stdout.trim();
  } catch {
    return null;
  }
}

export class FsConfigStore implements ConfigStorePort {
  readonly rootDir: string;
  readonly configPath: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.configPath = path.join(this.rootDir, '.agent-undo', 'config.json');
  }

  async exists(): Promise<boolean> {
    return pathExists(this.configPath);
  }

  async read(): Promise<AgentUndoConfig | null> {
    if (!(await this.exists())) {
      return null;
    }
    const raw = await fs.readFile(this.configPath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new UndoError('CORRUPT_JOURNAL', `Failed to parse ${this.configPath}: ${(error as Error).message}`);
    }
    return parsed as AgentUndoConfig;
  }

  async write(config: AgentUndoConfig): Promise<void> {
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    await fs.writeFile(this.configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  }

  async writeIntegrationFile(relativePath: string, content: string): Promise<string> {
    const safeRel = assertSafeRelativePath(this.rootDir, relativePath, { allowAgentUndoDir: true });
    const target = path.join(this.rootDir, safeRel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
    return target;
  }

  async scanSignals(): Promise<ProjectSignals> {
    const gitTop = await runGitQuick(this.rootDir, ['rev-parse', '--is-inside-work-tree']);
    const isGitRepo = gitTop === 'true';
    const isGitWritable = isGitRepo ? await this.probeGitWritable() : false;
    const hasCommits = isGitRepo ? (await runGitQuick(this.rootDir, ['rev-parse', '--verify', 'HEAD'])) !== null : false;
    const statusOut = isGitRepo ? await runGitQuick(this.rootDir, ['status', '--porcelain']) : null;
    const isDirtyGit = Boolean(statusOut && statusOut.length > 0);
    const hasGitignoreForAgentUndo = await this.checkGitignore();

    const sampled: string[] = [];
    const maxSample = 400;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 4 || sampled.length >= maxSample) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (sampled.length >= maxSample) break;
        const abs = path.join(dir, entry.name);
        const rel = path.relative(this.rootDir, abs).replaceAll('\\', '/');
        if (isIgnoredPath(rel, DEFAULT_IGNORE_PATTERNS)) continue;
        if (entry.isDirectory()) {
          await walk(abs, depth + 1);
        } else if (entry.isFile()) {
          sampled.push(rel);
        }
      }
    };
    await walk(this.rootDir, 0);

    const hasPackageJson = await pathExists(path.join(this.rootDir, 'package.json'));
    const hasMcpConfig =
      (await pathExists(path.join(this.rootDir, '.mcp.json'))) ||
      (await pathExists(path.join(this.rootDir, 'mcp_config.json'))) ||
      (await pathExists(path.join(this.rootDir, '.agents', 'mcp_config.json')));
    const hasHooksOrAgentsDir =
      (await pathExists(path.join(this.rootDir, '.agents'))) ||
      (await pathExists(path.join(this.rootDir, '.claude'))) ||
      (await pathExists(path.join(this.rootDir, '.cursor')));

    const detectedFiles: string[] = [];
    let hasMigrationsOrDb = false;
    let hasInfraOrDeploy = false;
    let docCount = 0;
    let codeCount = 0;

    for (const rel of sampled) {
      const ext = path.extname(rel).toLowerCase();
      if (DOC_EXTENSIONS.has(ext)) docCount += 1;
      if (CODE_EXTENSIONS.has(ext)) codeCount += 1;

      if (DB_PATTERNS.some((p) => p.test(rel))) {
        hasMigrationsOrDb = true;
        if (detectedFiles.length < 25) detectedFiles.push(rel);
      }
      if (INFRA_PATTERNS.some((p) => p.test(rel))) {
        hasInfraOrDeploy = true;
        if (detectedFiles.length < 25) detectedFiles.push(rel);
      }
    }

    let hasApiOrExternalSdk = false;
    if (hasPackageJson) {
      try {
        const pkg = JSON.parse(await fs.readFile(path.join(this.rootDir, 'package.json'), 'utf8')) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        const depNames = [
          ...Object.keys(pkg.dependencies ?? {}),
          ...Object.keys(pkg.devDependencies ?? {}),
        ];
        hasApiOrExternalSdk = depNames.some((dep) =>
          EXTERNAL_SDK_DEPS.some((sdk) => dep === sdk || dep.startsWith(sdk)),
        );
      } catch {
        // Ignore malformed package.json during signal scan
      }
    }

    let hasComplianceKeywords = false;
    for (const docName of ['README.md', 'SECURITY.md', 'COMPLIANCE.md']) {
      const docPath = path.join(this.rootDir, docName);
      if (await pathExists(docPath)) {
        try {
          const text = (await fs.readFile(docPath, 'utf8')).slice(0, 16_384).toLowerCase();
          if (COMPLIANCE_KEYWORDS.some((kw) => text.includes(kw))) {
            hasComplianceKeywords = true;
            break;
          }
        } catch {
          // Ignore unreadable docs
        }
      }
    }

    const hasDocsOnly = docCount > 0 && codeCount === 0;

    return {
      rootDir: this.rootDir,
      isGitRepo,
      isGitWritable,
      hasCommits,
      isDirtyGit,
      hasPackageJson,
      hasMigrationsOrDb,
      hasInfraOrDeploy,
      hasApiOrExternalSdk,
      hasMcpConfig,
      hasHooksOrAgentsDir,
      hasDocsOnly,
      hasComplianceKeywords,
      hasGitignoreForAgentUndo,
      detectedFiles,
      totalSampledFiles: sampled.length,
    };
  }

  private async probeGitWritable(): Promise<boolean> {
    const gitDirRaw = await runGitQuick(this.rootDir, ['rev-parse', '--absolute-git-dir']);
    if (!gitDirRaw) return false;
    const probePath = path.join(gitDirRaw, 'objects', `.agent-undo-probe-${process.pid}-${Date.now()}`);
    try {
      await fs.writeFile(probePath, '', 'utf8');
      await fs.unlink(probePath);
      return true;
    } catch {
      return false;
    }
  }

  private async checkGitignore(): Promise<boolean> {
    try {
      const text = await fs.readFile(path.join(this.rootDir, '.gitignore'), 'utf8');
      return text.split('\n').some((line) => {
        const trimmed = line.trim();
        return trimmed === '.agent-undo' || trimmed === '.agent-undo/' || trimmed === '/.agent-undo' || trimmed === '/.agent-undo/';
      });
    } catch {
      return false;
    }
  }
}
