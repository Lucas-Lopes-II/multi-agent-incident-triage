import { describe, expect, it } from 'vitest';
import { createRecordDestination } from './record-destination.ts';

const LINE = '{"event":"tool.call.finished"}\n';

function systemError(code: string): Error {
  return Object.assign(new Error(`${code}: write failed`), { code });
}

describe('createRecordDestination', () => {
  it.each([
    ['a full disk', 'ENOSPC'],
    ['a broken disk', 'EIO'],
    ['a reader that is gone', 'EPIPE'],
  ])('throws when a write fails because of %s', (_name, code) => {
    const destination = createRecordDestination({
      writeSync: () => {
        throw systemError(code);
      },
    });

    expect(() => {
      destination.write(LINE);
    }).toThrow(expect.objectContaining({ code }));
  });

  it('waits while the pipe is full, and then writes the whole line', () => {
    const written: string[] = [];
    let fullFor = 2;
    let pauses = 0;
    const destination = createRecordDestination({
      writeSync: (fd, buffer, offset, length) => {
        expect(fd).toBe(2);
        if (fullFor-- > 0) throw systemError('EAGAIN');
        // A pipe with little room left takes only part of the line.
        const taken = Math.min(length, 5);
        written.push(
          Buffer.from(buffer.subarray(offset, offset + taken)).toString(),
        );
        return taken;
      },
      pause: () => {
        pauses += 1;
      },
    });

    destination.write(LINE);

    expect(written.join('')).toBe(LINE);
    expect(pauses).toBe(2);
  });
});
