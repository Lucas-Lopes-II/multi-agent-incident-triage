/* eslint-disable @typescript-eslint/no-deprecated -- `Server` is marked deprecated for ordinary servers, but we own the dispatch so that the gate sees every call (plan: "The server"). */
import { Server, type ListToolsResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DESCRIPTIONS } from './descriptions.ts';
import type { Gate, Tool } from './gate.ts';

const SERVER_NAME = 'incident-triage-tools';
const SERVER_VERSION = '0.1.0';

/**
 * The protocol (plan: "The server"): list the tools and pass every call to the gate. It builds
 * the schema of `tools/list` from the same Zod object that the gate checks, and it has no
 * `catch` of its own, because the gate answers every failure with a fixed error.
 */
export function createServer(gate: Gate, tools: readonly Tool[]): Server {
  const listed = tools.map((tool) => {
    const description = DESCRIPTIONS[tool.name];
    if (description === undefined) {
      throw new Error(`The tool ${tool.name} has no description.`);
    }
    // Through JSON, so that only plain data is left, as the protocol sends it.
    const schema = JSON.parse(
      JSON.stringify(z.toJSONSchema(tool.inputSchema, { io: 'input' })),
    ) as ListToolsResult['tools'][number]['inputSchema'];
    return { name: tool.name, description, inputSchema: schema };
  });

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler('tools/list', () => ({ tools: listed }));
  server.setRequestHandler('tools/call', ({ params }) =>
    gate.call(params.name, params.arguments),
  );
  return server;
}
