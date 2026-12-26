import path from 'node:path';
import type { ConfigStorePort } from '../domain/ports.ts';

export interface GenerateIntegrationsInput {
  entryPointPath: string;
  target: 'mcp' | 'hooks' | 'all';
  writeFiles?: boolean;
}

export interface GeneratedIntegrations {
  mcpConfigJson: string;
  hooksConfigJson: string;
  writtenPaths: string[];
}

export async function generateIntegrations(
  deps: { configStore: ConfigStorePort },
  input: GenerateIntegrationsInput,
): Promise<GeneratedIntegrations> {
  const resolvedEntry = path.resolve(input.entryPointPath);

  const mcpConfig = {
    mcpServers: {
      'agent-undo': {
        command: 'node',
        args: [resolvedEntry, 'mcp'],
      },
    },
  };

  const hooksConfig = {
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `node ${JSON.stringify(resolvedEntry)} hook pre-tool`,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `node ${JSON.stringify(resolvedEntry)} hook post-tool`,
            },
          ],
        },
      ],
    },
  };

  const mcpConfigJson = `${JSON.stringify(mcpConfig, null, 2)}\n`;
  const hooksConfigJson = `${JSON.stringify(hooksConfig, null, 2)}\n`;
  const writtenPaths: string[] = [];

  if (input.writeFiles) {
    if (input.target === 'mcp' || input.target === 'all') {
      writtenPaths.push(await deps.configStore.writeIntegrationFile('.agent-undo/integrations/mcp_config.json', mcpConfigJson));
    }
    if (input.target === 'hooks' || input.target === 'all') {
      writtenPaths.push(await deps.configStore.writeIntegrationFile('.agent-undo/integrations/hooks.json', hooksConfigJson));
    }
  }

  return { mcpConfigJson, hooksConfigJson, writtenPaths };
}
