import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeSecrets } from '../tests/support/fake-secrets.ts';
import { runCli } from '../tests/support/run-cli.ts';
import { Report } from './report/schema.ts';

// The full command runs in its own process. For the runs that call the model, a local stub
// stands in for the Anthropic API (through ANTHROPIC_BASE_URL), so nothing leaves the machine.

const answer = {
  status: 'failure found',
  summary: 'The install failed because a package does not exist.',
  confidence: 'high',
  category: 'dependency error',
  failedStep: 'Run npm ci',
  cause: 'The registry has no package with that name.',
  evidenceLines: [2],
  nextSteps: [
    { action: 'Fix the package name.', reason: 'It looks like a typo.' },
  ],
};

const message = {
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  content: [{ type: 'text', text: JSON.stringify(answer) }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  stop_details: null,
  usage: { input_tokens: 1_500, output_tokens: 400 },
};

/** What the stub API answers to every request. */
let reply: { status: number; body: unknown } = { status: 200, body: message };

const api: Server = createServer((request, response) => {
  request.resume().on('end', () => {
    response.writeHead(reply.status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(reply.body));
  });
});

function apiEnv(): Record<string, string> {
  const { port } = api.address() as AddressInfo;
  return {
    ANTHROPIC_API_KEY: 'test-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(port)}`,
  };
}

let failedLog: string;
let missingLog: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(join(tmpdir(), 'explain-log-'));
  failedLog = join(dir, 'failed.log');
  missingLog = join(dir, 'missing.log');
  await writeFile(
    failedLog,
    '##[group]Run npm ci\nnpm ERR! code E404\n##[error]Process completed with exit code 1.\n',
  );
});

afterAll(async () => {
  await new Promise((resolve) => api.close(resolve));
});

describe('the explain-log command', () => {
  it('FR-010: prints the report on stdout and exits with 0', async () => {
    reply = { status: 200, body: message };

    const { status, stdout, stderr } = await runCli([failedLog], apiEnv());

    expect(status).toBe(0);
    expect(Report.parse(JSON.parse(stdout))).toMatchObject({
      status: 'failure found',
      evidence: [{ line: 2, text: 'npm ERR! code E404' }],
    });
    // Logs go to stderr, one JSON object per line.
    const events = stderr
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { event: string }).event);
    expect(events.at(-1)).toBe('run.finished');
  });

  it('FR-005: quotes an evidence line whole, timestamp included, even with 20,000 characters', async () => {
    reply = { status: 200, body: message };
    const line = `2026-12-23T10:15:42.1234567Z ${'x'.repeat(20_000)}`;
    const longLog = failedLog.replace(/failed\.log$/, 'long.log');
    await writeFile(longLog, `##[group]Run npm ci\n${line}\n`);

    const { status, stdout } = await runCli([longLog], apiEnv());

    expect(status).toBe(0);
    expect(Report.parse(JSON.parse(stdout))).toMatchObject({
      evidence: [{ line: 2, text: line }],
    });
  });

  it('FR-010: exits with 1 and prints nothing on stdout when no report is made', async () => {
    reply = {
      status: 401,
      body: {
        type: 'error',
        error: { type: 'authentication_error', message: 'invalid x-api-key' },
      },
    };

    const { status, stdout, stderr } = await runCli([failedLog], apiEnv());

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('Check ANTHROPIC_API_KEY.');
  });

  it('FR-002: exits with 1 and says what to fix when the file does not exist', async () => {
    const { status, stdout, stderr } = await runCli([missingLog], apiEnv());

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(`No file at ${missingLog}.`);
  });

  it.each([[[]], [['--preview']]])(
    'FR-002: exits with 1 when hiding the secrets makes the log over 100 MB: %j',
    async (flags) => {
      const file = failedLog.replace(/failed\.log$/, 'short-lines.log');
      const [begin = ''] = fakeSecrets.privateKeyLines();
      await writeFile(file, `${begin}\n${'x\n'.repeat(4_700_000)}`);

      const { status, stdout, stderr } = await runCli(
        [file, ...flags],
        apiEnv(),
      );

      expect(status).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain(
        'Error: Hiding the secrets of this log made it larger than 100 MB, so it was not used. ' +
          'Cut the log to the part with the failure and try again.\n',
      );
      expect(stderr).not.toContain('model.call');
    },
    30_000,
  );

  it('stops before any work when ANTHROPIC_API_KEY is not set, and names the setting', async () => {
    const { status, stdout, stderr } = await runCli([failedLog]);

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('ANTHROPIC_API_KEY is not set.');
    expect(stderr).not.toContain('run.started');
  });

  it('stops before any work when ANTHROPIC_API_KEY has a character no key has, without showing it', async () => {
    const { status, stdout, stderr } = await runCli(['does-not-exist.log'], {
      ANTHROPIC_API_KEY: 'sk-test…key',
      LOG_LEVEL: 'debug',
    });

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('ANTHROPIC_API_KEY');
    expect(stderr).toContain('Copy the key again');
    expect(stderr).not.toContain('sk-test');
  });

  it('stops before any work when LOG_LEVEL is not a level, and names the setting', async () => {
    const { status, stderr } = await runCli([failedLog, '--preview'], {
      LOG_LEVEL: 'loud',
    });

    expect(status).toBe(1);
    expect(stderr).toContain('LOG_LEVEL must be one of');
  });

  it.each([[[]], [['a.log', 'b.log']], [['--verbose', 'a.log']]])(
    'shows how to use it when the arguments are wrong: %j',
    async (args) => {
      const { status, stdout, stderr } = await runCli(args);

      expect(status).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain('Usage: node src/cli.ts <log file> [--preview]');
    },
  );

  it('FR-010: stops quietly with 1 when the reader closes early, as in "--preview | head"', async () => {
    const long = join(
      await mkdtemp(join(tmpdir(), 'explain-log-')),
      'long.log',
    );
    // Much more than a pipe holds, so the command is still writing when the reader leaves.
    await writeFile(long, `${'x'.repeat(100)}\n`.repeat(5_000));
    const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
    // A real shell pipe: the ones Node opens for a child process hold the whole preview.
    const script =
      '{ "$0" "$1" "$2" --preview; echo "status $?" >&2; } | head -c 1';
    const child = spawn('sh', ['-c', script, process.execPath, cli, long]);
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    await new Promise((resolve) => child.on('close', resolve));

    expect(stderr).not.toMatch(/EPIPE|\n\s+at /);
    expect(stderr).toContain('status 1');
  });

  it('shows a stack trace only at debug level', async () => {
    const quiet = await runCli([missingLog, '--preview']);
    const verbose = await runCli([missingLog, '--preview'], {
      LOG_LEVEL: 'debug',
    });

    expect(quiet.stderr).not.toMatch(/\n\s+at /);
    expect(verbose.stderr).toMatch(/\n\s+at /);
  });
});
