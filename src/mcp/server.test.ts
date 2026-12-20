import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { connectClient } from '../../tests/support/mcp-client.ts';
import { createServer } from './server.ts';
import type { Gate, Tool } from './gate.ts';

describe('createServer', () => {
  it('refuses to offer a tool that has no description (FR-003)', () => {
    const tool: Tool = {
      name: 'tool_without_description',
      inputSchema: z.strictObject({ repository: z.string() }),
      resultSchema: z.object({}),
      run: () => Promise.resolve({}),
    };
    const gate: Gate = { call: () => Promise.reject(new Error('unused')) };
    expect(() => createServer(gate, [tool])).toThrow(
      /tool_without_description.*no description/,
    );
  });

  it('reports the version of package.json to the client', async () => {
    const { version } = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    const gate: Gate = { call: () => Promise.reject(new Error('unused')) };
    const { client, close } = await connectClient(gate, []);
    try {
      expect(client.getServerVersion()?.version).toBe(version);
    } finally {
      await close();
    }
  });
});
