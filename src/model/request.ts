import { readFile } from 'node:fs/promises';
import type { SelectedContext } from '../context/select.ts';
import type { ModelRequest } from './client.ts';

/** The prompt in use. Changing the prompt means a new file, a new version and a new eval run. */
export const PROMPT_VERSION = 'explain-log.v1';

export function loadPrompt(): Promise<string> {
  return readFile(
    new URL(`../../prompts/${PROMPT_VERSION}.md`, import.meta.url),
    'utf8',
  );
}

/** Puts the log inside `<log>` tags, after a note that says which lines the model sees. */
export function buildRequest(
  prompt: string,
  context: SelectedContext,
): ModelRequest {
  if (context.linesSeen.length === 0) {
    throw new Error(
      'There are no log lines to send, so the model was not called.',
    );
  }

  return {
    system: prompt,
    user: [
      describeLinesSeen(context),
      '',
      '<log>',
      escapeLogTags(context.text),
      '</log>',
      '',
      'Explain the result of this job.',
    ].join('\n'),
  };
}

// The model can't tell on its own that a log starts in the middle, and the cause may be in
// the lines it doesn't see (FR-008, FR-011).
function describeLinesSeen({ linesSeen, totalLines }: SelectedContext): string {
  const ranges = linesSeen
    .map(({ from, to }) => `${String(from)} to ${String(to)}`)
    .join(' and ');
  const seen = linesSeen.reduce(
    (count, { from, to }) => count + to - from + 1,
    0,
  );

  return seen === totalLines
    ? `You see the whole log: lines ${ranges}.`
    : `You see lines ${ranges} of ${String(totalLines)}. The other lines did not fit.`;
}

// A log line that looks like one of our tags could end the log early and pose as instructions
// (GR-005). Only the text sent changes: evidence is quoted from the redacted log itself.
function escapeLogTags(text: string): string {
  return text.replace(/<(\/?log\b)/gi, '&lt;$1');
}
