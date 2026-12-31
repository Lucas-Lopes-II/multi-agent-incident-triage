import { writeSync as systemWriteSync } from 'node:fs';
import type { DestinationStream } from 'pino';

export type RecordDestinationOptions = {
  /** Tests replace the system call, to fail as a full disk or a full pipe does. */
  writeSync?: (
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
  ) => number;
  /** How long to wait before a full pipe is tried again. Tests replace it. */
  pause?: () => void;
};

const STDERR = 2;
// The answer of a pipe that is full, when its end is in non-blocking mode.
const PIPE_FULL = 'EAGAIN';

function pauseBriefly(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}

function codeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

/**
 * Where the server writes its records: stderr, and a write that fails throws, so the gate fails
 * the call (plan: "A record that can't be written fails the call"). Pino's own destination stops
 * writing in silence when the reader is gone. A full pipe is the one failure that waits, with no
 * time limit, until the client reads (plan: "A full stderr makes the server wait").
 */
export function createRecordDestination(
  options: RecordDestinationOptions = {},
): DestinationStream {
  const writeSync = options.writeSync ?? systemWriteSync;
  const pause = options.pause ?? pauseBriefly;
  return {
    write(line: string) {
      const bytes = Buffer.from(line, 'utf8');
      let written = 0;
      while (written < bytes.length) {
        try {
          written += writeSync(STDERR, bytes, written, bytes.length - written);
        } catch (error) {
          if (codeOf(error) !== PIPE_FULL) throw error;
          pause();
        }
      }
    },
  };
}
