import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createServer } from '../../src/mcp/server.ts';
import type { Gate, Tool } from '../../src/mcp/gate.ts';

/**
 * A real MCP client over the real server, in the same process and with no port (skill
 * `mcp-server`). The gate is made outside the factory, because the factory runs for every request.
 */
export async function connectClient(gate: Gate, tools: readonly Tool[]) {
  const handler = createMcpHandler(() => createServer(gate, tools));
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }),
  );
  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
    },
  };
}
