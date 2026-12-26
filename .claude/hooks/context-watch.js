// Claude Code runs this when a session is resumed, when a message arrives and when an answer ends
// (see .claude/settings.json), with the event as JSON on stdin. It tells the maintainer when the
// window is getting expensive, and it never reaches the model's context.
// It only warns, it never blocks: the report of a background agent also arrives as a message.
// The transcript's format is internal to Claude Code and can change. This hook then says once that
// it can't read it, and never breaks the session. Claude Code also writes the file with a delay, so
// a warning can come one answer late.
// Plain JavaScript, because Claude Code may start it with an older Node than the project's.
import { Buffer } from 'node:buffer';
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

// One warning per step. Set CONTEXT_WATCH_STEP to change it, or to a low number to see a warning.
const STEP = Number(process.env.CONTEXT_WATCH_STEP) || 100_000;
// Below this size, paying for the window again is cheap enough to say nothing.
const WORTH_A_WARNING = STEP / 2;
const TAIL_BYTES = 4 * 1024 * 1024;
// A transcript of this size has an answer. If we don't find one, the format has changed.
const SURELY_HAS_AN_ANSWER = 100 * 1024;

const NEXT_STEP =
  'Run /handoff here, then open a new window and type the command it gives.';

/** The end of the file, because a long session's transcript has many megabytes. */
function readTail(path) {
  const file = openSync(path, 'r');
  try {
    const { size } = fstatSync(file);
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(file, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8');
  } finally {
    closeSync(file);
  }
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    // The first line of the tail can be cut in half.
    return undefined;
  }
}

/** Whether a session that just gave an answer has none that we understand. */
function cannotRead(path) {
  if (typeof path !== 'string') return true;
  const tail = readTail(path);
  return (
    tail.length > SURELY_HAS_AN_ANSWER &&
    !tail.split('\n').some((line) => parse(line)?.message?.usage)
  );
}

/** The size, the time and the cache lifetime of the main conversation's last answer. */
function lastAnswer(path) {
  for (const line of readTail(path).split('\n').reverse()) {
    const entry = parse(line);
    // Before a compaction, the sizes belong to a conversation that no longer exists.
    if (entry?.subtype === 'compact_boundary') return undefined;
    const usage = entry?.message?.usage;
    if (entry?.type !== 'assistant' || entry.isSidechain || !usage) continue;
    const tokens =
      (usage.input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.output_tokens ?? 0);
    if (tokens === 0) continue;
    // A subscription keeps the main conversation for an hour, and an API key for five minutes.
    const shortCache = usage.cache_creation?.ephemeral_5m_input_tokens > 0;
    return { tokens, at: entry.timestamp, cacheMinutes: shortCache ? 5 : 60 };
  }
  return undefined;
}

function stateFile(sessionId) {
  const id = String(sessionId).replace(/[^\w-]/g, '');
  return join(tmpdir(), `context-watch-${id}.json`);
}

function readState(sessionId) {
  try {
    return JSON.parse(readFileSync(stateFile(sessionId), 'utf8'));
  } catch {
    return {};
  }
}

const size = (tokens) => `about ${Math.round(tokens / 1000)}k tokens`;

/** Returns the warning for this event and what to remember, or undefined to stay silent. */
function warningFor(input, state) {
  if (input.hook_event_name === 'SessionStart') {
    const tokens = input.context_tokens;
    if (!input.prompt_cache_likely_expired || !(tokens >= WORTH_A_WARNING)) {
      return undefined;
    }
    return {
      state,
      message: `The cache of this window has expired: the next message pays for ${size(tokens)} again. If you don't need this conversation, open a new window. If you do: ${NEXT_STEP}`,
    };
  }

  if (
    input.hook_event_name === 'Stop' &&
    !state.blind &&
    cannotRead(input.transcript_path)
  ) {
    return {
      state: { ...state, blind: true },
      message:
        "The hook context-watch.js can't read this session, so it can't warn about its cost. Claude Code may have changed its format. Run: node .claude/hooks/check-contract.js",
    };
  }

  const answer = lastAnswer(input.transcript_path);
  if (answer === undefined) return undefined;

  if (input.hook_event_name === 'UserPromptSubmit') {
    const idleMinutes = (Date.now() - Date.parse(answer.at)) / 60_000;
    if (
      !(idleMinutes > answer.cacheMinutes) ||
      answer.tokens < WORTH_A_WARNING ||
      state.coldAnswer === answer.at ||
      String(input.prompt).startsWith('/handoff')
    ) {
      return undefined;
    }
    return {
      state: { ...state, coldAnswer: answer.at },
      message: `The cache had expired, so this message pays for ${size(answer.tokens)} again. To pay it only once: ${NEXT_STEP}`,
    };
  }

  const step = Math.floor(answer.tokens / STEP);
  const pause = answer.cacheMinutes === 60 ? 'an hour' : 'five minutes';
  return {
    state: { ...state, step },
    // After a compaction the step is smaller. It is remembered, so that the next one warns again.
    message:
      step > (state.step ?? 0)
        ? `This window has ${size(answer.tokens)}. Change windows at the end of this task, or before a pause of more than ${pause}. ${NEXT_STEP}`
        : undefined,
  };
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const warning = warningFor(input, readState(input.session_id));
  if (warning !== undefined) {
    writeFileSync(stateFile(input.session_id), JSON.stringify(warning.state));
    if (warning.message !== undefined) {
      process.stdout.write(JSON.stringify({ systemMessage: warning.message }));
    }
  }
} catch {
  // Silent on purpose: see the note at the top.
}
