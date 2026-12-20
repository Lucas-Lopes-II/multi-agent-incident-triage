import { z } from 'zod';
import { describe, expect, it } from 'vitest';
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
});
