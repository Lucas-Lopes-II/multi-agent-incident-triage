import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The hook that tells the maintainer when an agent's window gets expensive.
const HOOK = join(
  import.meta.dirname,
  '..',
  '.claude',
  'hooks',
  'context-watch.js',
);

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

type Answer = {
  tokens: number;
  at?: string;
  isSidechain?: boolean;
  shortCache?: boolean;
};

const answer = ({
  tokens,
  at = minutesAgo(0),
  isSidechain = false,
  shortCache = false,
}: Answer) => ({
  type: 'assistant',
  isSidechain,
  timestamp: at,
  message: {
    usage: {
      input_tokens: 20,
      cache_creation_input_tokens: 1000,
      cache_read_input_tokens: tokens - 1520,
      output_tokens: 500,
      cache_creation: {
        ephemeral_5m_input_tokens: shortCache ? 1000 : 0,
        ephemeral_1h_input_tokens: shortCache ? 0 : 1000,
      },
    },
  },
});

describe('context-watch hook', () => {
  let dir = '';
  let transcript = '';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'context-watch-'));
    transcript = join(dir, 'session.jsonl');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const save = (...entries: object[]) =>
    writeFile(transcript, entries.map((e) => JSON.stringify(e)).join('\n'));

  /** Runs the hook for one event and returns its warning. It fails if the hook could block. */
  function run(event: string, fields: object = {}) {
    const result = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        session_id: 'session-1',
        transcript_path: transcript,
        hook_event_name: event,
        ...fields,
      }),
      encoding: 'utf8',
      // The hook keeps its state in the system's temporary folder.
      env: { ...process.env, TMPDIR: dir, TEMP: dir, CONTEXT_WATCH_STEP: '' },
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    if (result.stdout === '') return undefined;
    const output = JSON.parse(result.stdout) as { systemMessage: string };
    expect(Object.keys(output)).toEqual(['systemMessage']);
    return output.systemMessage;
  }

  describe('when an answer ends', () => {
    it('is silent in a small window', async () => {
      await save(answer({ tokens: 99_000 }));
      expect(run('Stop')).toBeUndefined();
    });

    it('warns once per step', async () => {
      await save(answer({ tokens: 120_000 }));
      expect(run('Stop')).toContain('about 120k tokens');
      await save(answer({ tokens: 180_000 }));
      expect(run('Stop')).toBeUndefined();
      await save(answer({ tokens: 210_000 }));
      expect(run('Stop')).toContain('about 210k tokens');
    });

    it('starts again after a compaction', async () => {
      await save(answer({ tokens: 120_000 }));
      run('Stop');
      await save(answer({ tokens: 220_000 }), {
        type: 'system',
        subtype: 'compact_boundary',
      });
      expect(run('Stop')).toBeUndefined();
      await save(answer({ tokens: 20_000 }));
      expect(run('Stop')).toBeUndefined();
      await save(answer({ tokens: 110_000 }));
      expect(run('Stop')).toContain('about 110k tokens');
    });

    it('ignores subagents and empty answers', async () => {
      await save(
        answer({ tokens: 120_000 }),
        answer({ tokens: 400_000, isSidechain: true }),
        { type: 'assistant', message: { usage: { input_tokens: 0 } } },
      );
      expect(run('Stop')).toContain('about 120k tokens');
    });

    it('names the pause that the cache survives', async () => {
      await save(answer({ tokens: 120_000 }));
      expect(run('Stop')).toContain('more than an hour');
      await save(answer({ tokens: 220_000, shortCache: true }));
      expect(run('Stop')).toContain('more than five minutes');
    });

    it('reads only the end of a long transcript', async () => {
      const long = { type: 'user', text: 'x'.repeat(5 * 1024 * 1024) };
      await save(long, answer({ tokens: 120_000 }));
      expect(run('Stop')).toContain('about 120k tokens');
    });
  });

  describe('when a message arrives', () => {
    it('warns once when the cache has expired', async () => {
      await save(answer({ tokens: 140_000, at: minutesAgo(61) }));
      const prompt = { prompt: 'go on' };
      expect(run('UserPromptSubmit', prompt)).toContain('about 140k tokens');
      expect(run('UserPromptSubmit', prompt)).toBeUndefined();
    });

    it.each([
      ['the cache is warm', { tokens: 140_000, at: minutesAgo(59) }, 'go on'],
      ['the window is small', { tokens: 40_000, at: minutesAgo(600) }, 'go on'],
      [
        'the message is the handoff',
        { tokens: 140_000, at: minutesAgo(600) },
        '/handoff',
      ],
    ])('is silent when %s', async (_name, last, prompt) => {
      await save(answer(last));
      expect(run('UserPromptSubmit', { prompt })).toBeUndefined();
    });

    it('knows the five-minute cache', async () => {
      await save(
        answer({ tokens: 140_000, at: minutesAgo(6), shortCache: true }),
      );
      expect(run('UserPromptSubmit', { prompt: 'go on' })).toBeDefined();
    });
  });

  describe('when a session is resumed', () => {
    const cold = { context_tokens: 182_340, prompt_cache_likely_expired: true };

    it('warns before the first message', () => {
      expect(run('SessionStart', cold)).toContain('about 182k tokens');
    });

    it.each([
      ['the cache is warm', { ...cold, prompt_cache_likely_expired: false }],
      ['the window is small', { ...cold, context_tokens: 12_000 }],
      ['an older version sends no size', {}],
    ])('is silent when %s', (_name, fields) => {
      expect(run('SessionStart', fields)).toBeUndefined();
    });
  });

  describe('never breaks a session', () => {
    it.each([
      ['a transcript in another format', '{"kind":"answer"}\nnot json'],
      ['an empty transcript', ''],
    ])('is silent with %s', async (_name, text) => {
      await writeFile(transcript, text);
      expect(run('Stop')).toBeUndefined();
    });

    it('is silent without a transcript', () => {
      expect(run('Stop')).toBeUndefined();
    });

    it('says once that it cannot read the session', async () => {
      const other = JSON.stringify({ kind: 'answer', size: 120_000 });
      await writeFile(transcript, `${other}\n`.repeat(4000));
      expect(run('UserPromptSubmit', { prompt: 'go on' })).toBeUndefined();
      expect(run('Stop')).toContain("can't read this session");
      expect(run('Stop')).toBeUndefined();
    });

    it('says that the path of the transcript is gone', () => {
      expect(run('Stop', { transcript_path: undefined })).toContain(
        "can't read this session",
      );
    });

    it('is silent with input that is not JSON', () => {
      const result = spawnSync(process.execPath, [HOOK], {
        input: 'not json',
        encoding: 'utf8',
      });
      expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' });
    });
  });
});
