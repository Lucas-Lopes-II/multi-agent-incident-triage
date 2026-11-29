import { readFile, stat } from 'node:fs/promises';

export const MAX_LOG_BYTES = 50 * 1024 * 1024;

export type LogInputProblem =
  'not-found' | 'not-a-file' | 'too-large' | 'empty' | 'not-text';

export class LogInputError extends Error {
  readonly problem: LogInputProblem;

  constructor(problem: LogInputProblem, message: string) {
    super(message);
    this.name = 'LogInputError';
    this.problem = problem;
  }
}

/** Reads one log file and returns its text, or throws a LogInputError that says what to fix. */
export async function readLog(path: string): Promise<string> {
  const info = await stat(path).catch((error: unknown) => {
    throw isFileMissing(error)
      ? new LogInputError(
          'not-found',
          `No file at ${path}. Check the path and try again.`,
        )
      : error;
  });

  if (!info.isFile()) {
    throw new LogInputError(
      'not-a-file',
      `${path} is not a file. Pass the path of one log file.`,
    );
  }

  // Checked before reading, so an oversized file is never loaded into memory.
  if (info.size > MAX_LOG_BYTES) {
    throw new LogInputError(
      'too-large',
      `${path} is ${toMegabytes(info.size)} MB, and the limit is 50 MB. ` +
        'Pass the log of a single job, or keep only its last 50 MB.',
    );
  }

  return decodeLog(await readFile(path));
}

/** Turns the bytes of a log into text, rejecting files that are empty or are not UTF-8 text. */
export function decodeLog(bytes: Uint8Array): string {
  // NUL is valid UTF-8, so the decoder alone would accept binary files.
  if (bytes.includes(0)) {
    throw new LogInputError(
      'not-text',
      'The file contains binary data, so it is not a text log.',
    );
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new LogInputError(
      'not-text',
      'The file is not UTF-8 text, so it is not a CI log.',
    );
  }

  if (text.trim() === '') {
    throw new LogInputError(
      'empty',
      'The file is empty, so there is nothing to explain.',
    );
  }

  return text;
}

function isFileMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function toMegabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}
