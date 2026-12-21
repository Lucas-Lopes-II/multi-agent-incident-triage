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

/** Where the fake GitHub writes down each request, so a test can say what was sent. */
async function requestsFile(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'triage-')), 'requests.jsonl');
}

async function sentRequests(file: string) {
  const text = await readFile(file, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map(
      (line) =>
        JSON.parse(line) as {
          method: string;
          url: string;
          authorization: string | null;
        },
    );
}

describe('the MCP server command: settings that are wrong', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['a space', 'sk-ant- abc'],
    ['a line break', 'sk-ant-abc\ndef'],
    ['an ellipsis', 'sk-ant-abc\u2026'],
  ])('stops for a model key with %s, without repeating it', async (_n, key) => {
    const run = await runUntilStop({ ...goodEnv(), ANTHROPIC_API_KEY: key });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('ANTHROPIC_API_KEY');
    expect(run.stderr).not.toContain('abc');
    expect(run.stdout).toBe('');
  });

  it.each([
    ['a line break', 'ghp_abc\ndef'],
    ['a tab', 'ghp_abc\tdef'],
    ['a letter outside ASCII', 'ghp_abc\u00e9'],
  ])('stops for a token with %s', async (_n, token) => {
    const run = await runUntilStop({
      ...goodEnv(),
      TRIAGE_GITHUB_TOKEN: token,
    });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('TRIAGE_GITHUB_TOKEN');
    expect(run.stderr).not.toContain('abc');
  });

  it.each(['silent', 'trace', 'fatal'])(
    'refuses LOG_LEVEL=%s, which the logging library knows',
    async (level) => {
      const run = await runUntilStop({ ...goodEnv(), LOG_LEVEL: level });

      expect(run.status).toBe(1);
      expect(run.stderr).toContain('LOG_LEVEL');
    },
  );

  it.each(['TRIAGE_GITHUB_TOKEN', 'ANTHROPIC_API_KEY'])(
    'names %s when it is not set at all',
    async (name) => {
      const env = goodEnv();
      delete env[name];

      const run = await runUntilStop(env);

      expect(run.status).toBe(1);
      expect(run.stderr).toContain(name);
    },
  );

  it('never repeats the model key', async () => {
    const key = `sk-ant-${'k'.repeat(30)}`;

    const run = await runUntilStop({
      ...goodEnv(),
      ANTHROPIC_API_KEY: key,
      TRIAGE_REPOSITORIES: 'not a repository',
    });

    expect(run.status).toBe(1);
    expect(run.stderr + run.stdout).not.toContain(key);
  });

  it('sends no request to GitHub when a setting is wrong', async () => {
    const file = await requestsFile();

    const run = await runUntilStop({
      ...goodEnv(),
      FAKE_GITHUB_REQUESTS: file,
      LOG_LEVEL: 'INFO',
    });

    expect(run.status).toBe(1);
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
    vi.stubEnv('TRIAGE_GITHUB_TOKEN', fakeSecrets.githubToken());
    vi.stubEnv('TRIAGE_REPOSITORIES', 'acme/widgets');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-from-the-runner');
    vi.stubEnv('LOG_LEVEL', 'debug');
    const env = goodEnv();
    delete env['TRIAGE_GITHUB_TOKEN'];

    const run = await runUntilStop(env);

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('TRIAGE_GITHUB_TOKEN');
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
    expect(JSON.stringify(await sentRequests(file))).not.toContain(stray);
  });

  it('offers nothing to a client when it stops at startup', async () => {
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: nodeArgs,
      env: { ...goodEnv(), FAKE_GITHUB: 'writable' },
      stderr: 'pipe',
    });

    await expect(client.connect(transport)).rejects.toThrow();
    await client.close();
  });

  it('serves a log with the token only to the GitHub API, and only with GET', async () => {
    const file = await requestsFile();
    const token = fakeSecrets.githubToken();
    const client = new Client(
      { name: 'test-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: nodeArgs,
        env: {
          ...goodEnv(),
          TRIAGE_GITHUB_TOKEN: token,
          FAKE_GITHUB: 'log',
          FAKE_GITHUB_REQUESTS: file,
        },
        stderr: 'pipe',
      }),
    );
    try {
      const result = await client.callTool({
        name: 'read_job_log',
        arguments: { repository: 'acme/widgets', jobId: 42 },
      });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }

    const requests = await sentRequests(file);
    expect(requests.length).toBeGreaterThan(1);
    for (const request of requests) {
      expect(request.method).toBe('GET');
      const toApi = request.url.startsWith('https://api.github.com/');
      expect(request.authorization !== null).toBe(toApi);
    }
    expect(
      requests.some((r) => r.url.startsWith('https://storage.example.test/')),
    ).toBe(true);
  });
});
