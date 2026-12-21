import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fakeSecrets } from './support/fake-secrets.ts';

// The real process, over stdio, against the fake GitHub (plan: "Tests"). Each test builds its
// own environment, so a real token or key in the shell or in .env never reaches it.

const serverPath = fileURLToPath(
  new URL('../src/mcp-server.ts', import.meta.url),
);
const preloadPath = fileURLToPath(
  new URL('./support/fake-github-preload.ts', import.meta.url),
);
const nodeArgs = ['--import', preloadPath, serverPath];

function goodEnv(): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '',
    TRIAGE_GITHUB_TOKEN: fakeSecrets.githubToken(),
    TRIAGE_REPOSITORIES: 'acme/widgets',
    ANTHROPIC_API_KEY: `sk-ant-${'x'.repeat(30)}`,
  };
}

type Stopped = { status: number | null; stdout: string; stderr: string };

/** Starts the server and waits until it stops by itself, or closes its input after 1 second. */
function runUntilStop(env: Record<string, string>): Promise<Stopped> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    const timer = setTimeout(() => child.stdin.end(), 1000);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

async function listTools(protocol: 'current' | 'older') {
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    protocol === 'current'
      ? { versionNegotiation: { mode: { pin: '2026-07-28' } } }
      : {},
  );
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: nodeArgs,
      env: goodEnv(),
      stderr: 'pipe',
    }),
  );
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
}

describe('the MCP server command: serving', () => {
  it.each(['current', 'older'] as const)(
    'offers its tools with the %s protocol',
    async (protocol) => {
      expect(await listTools(protocol)).toEqual([
        'read_job_log',
        'search_job_log',
      ]);
    },
  );

  it('writes only the protocol to stdout, and opens no port', async () => {
    const child = spawn(process.execPath, nodeArgs, { env: goodEnv() });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'raw', version: '1' },
        },
      })}\n`,
    );
    const closed = new Promise<number | null>((resolve) =>
      child.on('close', resolve),
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    child.stdin.end();

    expect(await closed).toBe(0);
    const lines = stdout.split('\n').filter((line) => line !== '');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
    }
    expect(stderr).not.toContain('A port was opened');
  });
});

describe('the MCP server command: stopping at startup', () => {
  const secret = fakeSecrets.githubToken();
  const cases: [string, Record<string, string>, string][] = [
    ['a missing token', { TRIAGE_GITHUB_TOKEN: '' }, 'TRIAGE_GITHUB_TOKEN'],
    [
      'a token with a space',
      { TRIAGE_GITHUB_TOKEN: `${secret} x` },
      'TRIAGE_GITHUB_TOKEN',
    ],
    [
      'a bad repository list',
      { TRIAGE_REPOSITORIES: 'not a repository' },
      'TRIAGE_REPOSITORIES',
    ],
    [
      'an empty repository list',
      { TRIAGE_REPOSITORIES: '' },
      'TRIAGE_REPOSITORIES',
    ],
    ['a missing model key', { ANTHROPIC_API_KEY: '' }, 'ANTHROPIC_API_KEY'],
    ['LOG_LEVEL in capitals', { LOG_LEVEL: 'INFO' }, 'LOG_LEVEL'],
    ['an empty LOG_LEVEL', { LOG_LEVEL: '' }, 'LOG_LEVEL'],
    [
      'a token that GitHub refuses',
      { FAKE_GITHUB: 'unauthorized' },
      'TRIAGE_GITHUB_TOKEN',
    ],
    [
      'a token that can write',
      { FAKE_GITHUB: 'writable' },
      'TRIAGE_GITHUB_TOKEN',
    ],
    [
      'a GitHub that cannot be reached',
      { FAKE_GITHUB: 'unreachable' },
      'GitHub',
    ],
  ];

  it.each(cases)(
    'stops before offering a tool with %s',
    async (_name, change, expected) => {
      const env = { ...goodEnv(), ...change };
      const run = await runUntilStop(env);

      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain(expected);
      expect(run.stderr).not.toContain(env['TRIAGE_GITHUB_TOKEN'] || '\0');
    },
  );

  it('stops when a setting is not set at all', async () => {
    const env = goodEnv();
    delete env['TRIAGE_REPOSITORIES'];

    const run = await runUntilStop(env);

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('TRIAGE_REPOSITORIES');
  });
});
