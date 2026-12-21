import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

/** Starts the server and waits until it stops by itself, or closes its input after 1 second. It first sends `messages`, one per line. */
function runUntilStop(
  env: Record<string, string>,
  messages: readonly object[] = [],
): Promise<Stopped> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    for (const message of messages) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }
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
    const rpc = (id: number, method: string, params: object) => ({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });
    const run = await runUntilStop(goodEnv(), [
      rpc(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'raw', version: '1' },
      }),
      rpc(2, 'tools/list', {}),
      rpc(3, 'tools/call', {
        name: 'read_job_log',
        arguments: { repository: 'other/repo', jobId: 1 },
      }),
    ]);

    expect(run.status).toBe(0);
    const lines = run.stdout.split('\n').filter((line) => line !== '');
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
    }
    expect(run.stderr).not.toContain('A port was opened');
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
    ...[
      ['a space', 'sk-ant- abc'],
      ['a line break', 'sk-ant-abc\ndef'],
      ['an ellipsis', 'sk-ant-abc\u2026'],
    ].map(([what, key]): [string, Record<string, string>, string] => [
      `a model key with ${what ?? ''}`,
      { ANTHROPIC_API_KEY: key ?? '' },
      'ANTHROPIC_API_KEY',
    ]),
    ...[
      ['a line break', 'ghp_abc\ndef'],
      ['a tab', 'ghp_abc\tdef'],
      ['a letter outside ASCII', 'ghp_abc\u00e9'],
    ].map(([what, token]): [string, Record<string, string>, string] => [
      `a token with ${what ?? ''}`,
      { TRIAGE_GITHUB_TOKEN: token ?? '' },
      'TRIAGE_GITHUB_TOKEN',
    ]),
    ...['silent', 'trace', 'fatal'].map(
      (level): [string, Record<string, string>, string] => [
        `LOG_LEVEL=${level}, which the logging library knows`,
        { LOG_LEVEL: level },
        'LOG_LEVEL',
      ],
    ),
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
      for (const name of ['TRIAGE_GITHUB_TOKEN', 'ANTHROPIC_API_KEY']) {
        expect(run.stderr).not.toContain(env[name] || '\0');
      }
      expect(run.stderr).not.toContain('abc');
    },
  );

  it('offers no tool while it checks a token that can write', async () => {
    const run = await runUntilStop({ ...goodEnv(), FAKE_GITHUB: 'writable' }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    ]);

    expect(run.status).toBe(1);
    expect(run.stdout).not.toContain('read_job_log');
  });

  it('stops when a setting is not set at all', async () => {
    const env = goodEnv();
    delete env['TRIAGE_REPOSITORIES'];

    const run = await runUntilStop(env);

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('TRIAGE_REPOSITORIES');
  });
});

/** Where the fake GitHub writes down each request, so a test can say what was sent. */
async function requestsFile(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'triage-')), 'requests.jsonl');
}

type Sent = { method: string; url: string; authorization: string | null };

async function sentRequests(file: string): Promise<Sent[]> {
  const text = await readFile(file, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Sent);
}

describe('the MCP server command: settings that are wrong', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['TRIAGE_GITHUB_TOKEN', 'ANTHROPIC_API_KEY'])(
    'names %s when it is not set at all',
    async (name) => {
      const env = goodEnv();
      Reflect.deleteProperty(env, name);

      const run = await runUntilStop(env);

      expect(run.status).toBe(1);
      expect(run.stderr).toContain(name);
    },
  );

  it('sends no request to GitHub when a setting is wrong', async () => {
    const file = await requestsFile();

    const env: Record<string, string> = {
      ...goodEnv(),
      FAKE_GITHUB_REQUESTS: file,
      LOG_LEVEL: 'INFO',
    };
    const run = await runUntilStop(env);

    expect(run.status).toBe(1);
    expect(run.stderr + run.stdout).not.toContain(
      env['ANTHROPIC_API_KEY'] ?? '',
    );
    expect(await sentRequests(file)).toEqual([]);
  });

  it('sends one GET /rate_limit before it stops for a token that can write', async () => {
    const file = await requestsFile();

    const run = await runUntilStop({
      ...goodEnv(),
      FAKE_GITHUB_REQUESTS: file,
      FAKE_GITHUB: 'writable',
    });

    expect(run.status).toBe(1);
    expect(await sentRequests(file)).toMatchObject([
      { method: 'GET', url: 'https://api.github.com/rate_limit' },
    ]);
  });

  it('never gives the server the environment of the test runner', async () => {
    // goodEnv() never sets LOG_LEVEL. A runner value that reached the server would stop it.
    vi.stubEnv('LOG_LEVEL', 'INFO');

    const run = await runUntilStop(goodEnv());

    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain('LOG_LEVEL');
  });

  it('uses only TRIAGE_GITHUB_TOKEN, never GITHUB_TOKEN', async () => {
    const file = await requestsFile();
    const stray = fakeSecrets.githubToken();
    const own = fakeSecrets.githubToken();

    await runUntilStop({
      ...goodEnv(),
      GITHUB_TOKEN: stray,
      TRIAGE_GITHUB_TOKEN: own,
      FAKE_GITHUB_REQUESTS: file,
    });

    const [request] = await sentRequests(file);
    expect(request?.authorization).toBe(`Bearer ${own}`);
  });
});
