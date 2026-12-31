import { execFileSync, spawn } from 'node:child_process';
import console from 'node:console';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

// The hooks read a format that belongs to Claude Code, and a new version can change it. The unit tests
// use an input that we wrote, so they would still pass. This check runs the real Claude Code with
// our real settings, against a fake API on this computer: it costs nothing and needs no key.
// Run it after an update: node .claude/hooks/check-contract.js

const FIELDS = {
  PreToolUse: ['session_id', 'cwd', 'tool_input.command'],
  UserPromptSubmit: ['session_id', 'transcript_path', 'prompt'],
  Stop: ['session_id', 'transcript_path'],
  SessionStart: ['session_id', 'context_tokens', 'prompt_cache_likely_expired'],
};
// Big enough for context-watch to warn.
const USAGE = {
  input_tokens: 10,
  cache_read_input_tokens: 150_000,
  cache_creation_input_tokens: 0,
  output_tokens: 10,
};

const root = mkdtempSync(join(tmpdir(), 'hooks-'));
const project = join(root, 'project');
const inputs = join(root, 'inputs.jsonl');
const requests = [];

/** One answer of the model, in the pieces that the API streams. */
function answer(response, block, delta, stopReason) {
  const send = (type, data) =>
    response.write(
      `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
    );
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', {
    message: {
      id: `msg_${requests.length}`,
      type: 'message',
      role: 'assistant',
      model: 'fake',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: USAGE,
    },
  });
  send('content_block_start', { index: 0, content_block: block });
  send('content_block_delta', { index: 0, delta });
  send('content_block_stop', { index: 0 });
  send('message_delta', {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: USAGE,
  });
  send('message_stop', {});
  response.end();
}

// The fake model asks for a command that the guard must block, and then ends its answer.
const server = createServer((request, response) => {
  let body = '';
  request.on('data', (piece) => (body += piece));
  request.on('end', () => {
    if (!/^\/v1\/messages(?:\?|$)/.test(request.url)) {
      response.writeHead(404).end('{}');
      return;
    }
    requests.push(body);
    if (body.includes('tool_result') || !body.includes('"name":"Bash"')) {
      const text = { type: 'text', text: '' };
      answer(response, text, { type: 'text_delta', text: 'ok' }, 'end_turn');
      return;
    }
    const call = { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} };
    const input = JSON.stringify({ command: 'gh pr merge 1' });
    const delta = { type: 'input_json_delta', partial_json: input };
    answer(response, call, delta, 'tool_use');
  });
});

function runClaude(...args) {
  return new Promise((resolve) => {
    const child = spawn(
      'claude',
      [
        ...['-p', 'hi', '--output-format', 'stream-json', '--verbose'],
        ...['--include-hook-events', ...args],
      ],
      {
        cwd: project,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
          ANTHROPIC_API_KEY: 'sk-ant-fake',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
      },
    );
    let output = '';
    child.stdout.on('data', (piece) => (output += piece));
    child.stderr.on('data', (piece) => (output += piece));
    child.on('error', (error) => resolve(String(error)));
    child.on('close', () => resolve(output));
  });
}

const problems = [];
let version = 'an unknown version';
try {
  // A copy of the project with the real hooks, and one more that writes down what each one gets.
  cpSync('.claude', join(project, '.claude'), { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'feature/x', project]);
  const settingsFile = join(project, '.claude', 'settings.json');
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  for (const event of Object.keys(FIELDS)) {
    settings.hooks[event].push({
      hooks: [{ type: 'command', command: `(cat; echo) >> "${inputs}"` }],
    });
  }
  writeFileSync(settingsFile, JSON.stringify(settings));

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const output = await runClaude();
  const session = /"session_id":"([^"]+)"/.exec(output)?.[1];
  version = /"claude_code_version":"([^"]+)"/.exec(output)?.[1] ?? version;
  if (session === undefined) {
    problems.push(`Claude Code did not run: ${output.slice(0, 300)}`);
  } else {
    await runClaude('--resume', session);
  }

  const seen = existsSync(inputs)
    ? readFileSync(inputs, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    : [];
  for (const [event, fields] of Object.entries(FIELDS)) {
    // Only a resumed session has the size of the window and the state of its cache.
    const input = seen.find(
      (one) => one.hook_event_name === event && one.source !== 'startup',
    );
    if (input === undefined) problems.push(`No hook ran for ${event}`);
    for (const path of input === undefined ? [] : fields) {
      const value = path.split('.').reduce((one, key) => one?.[key], input);
      if (value === undefined) problems.push(`${event} has no ${path}`);
    }
  }
  if (!requests.some((body) => body.includes('Blocked by .claude/hooks/'))) {
    problems.push('guard-bash.js did not block a merge');
  }
  if (!output.includes('This window has about 150k tokens')) {
    problems.push('context-watch.js did not warn');
  }
  rmSync(join(tmpdir(), `context-watch-${session}.json`), { force: true });
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(problems.join('\n') || `OK: the hooks work with ${version}`);
process.exitCode = problems.length > 0 ? 1 : 0;
