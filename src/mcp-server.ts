import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { inspect } from 'node:util';
import { createLogger } from './logging/logger.ts';
import { createRecordDestination } from './logging/record-destination.ts';
import { createGate } from './mcp/gate.ts';
import { readSettings } from './mcp/settings.ts';
import { createServer } from './mcp/server.ts';
import { createSession } from './mcp/session.ts';
import { createAnthropicModel } from './model/anthropic.ts';
import { createExplainJob } from './tools/explain-job.ts';
import { listFailedRuns } from './tools/list-failed-runs.ts';
import { readJobLog } from './tools/read-job-log.ts';
import { searchJobLog } from './tools/search-job-log.ts';

// The only place that touches the environment and the exit status of the server (FR-001,
// FR-002). Stdout belongs to the protocol, so every message here goes to stderr.

function fail(error: unknown): never {
  const message = error instanceof Error ? error.message : inspect(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

let settings;
try {
  settings = readSettings(process.env);
} catch (error) {
  fail(error);
}

const session = createSession({ token: settings.githubToken });
try {
  await session.github.checkToken();
} catch (error) {
  fail(error);
}

const tools = [
  readJobLog,
  searchJobLog,
  listFailedRuns,
  createExplainJob(createAnthropicModel({ apiKey: settings.anthropicApiKey })),
];
const gate = createGate({
  session,
  tools,
  allowedRepositories: settings.repositories,
  logger: createLogger({
    level: settings.logLevel,
    destination: createRecordDestination(),
  }),
});
serveStdio(() => createServer(gate, tools));
