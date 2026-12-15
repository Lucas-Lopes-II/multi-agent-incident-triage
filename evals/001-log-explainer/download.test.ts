import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downloadCases } from './download.ts';

const zooJob = {
  id: 1,
  name: 'node-cart',
  workflow_name: 'Failure zoo (expected to fail)',
  conclusion: 'failure',
};
const passingJob = {
  ...zooJob,
  id: 2,
  name: 'go-ledger',
  conclusion: 'success',
};

/** Stands in for GitHub: run 7 has these jobs, and each job's log says which job it is. */
function fakeGitHub(jobs: object[]) {
  const requests: string[] = [];
  const get = (path: string) => {
    requests.push(path);
    const body = path.startsWith('runs/7/jobs')
      ? JSON.stringify({ jobs })
      : `\uFEFFlog from ${path}\r\n`;
    return Promise.resolve(Buffer.from(body));
  };
  return { get, requests };
}

describe('downloadCases', () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'download-cases-'));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  const read = (file: string) => readFile(join(folder, file), 'utf8');
  const readLabel = async (file: string) =>
    JSON.parse(await read(file)) as unknown;

  it('saves the log of every job exactly as GitHub sent it', async () => {
    const { get } = fakeGitHub([zooJob, passingJob]);

    const result = await downloadCases('7', folder, get);

    expect(result).toEqual({ saved: ['node-cart', 'go-ledger'], kept: [] });
    expect(await read('node-cart.log')).toBe('\uFEFFlog from jobs/1/logs\r\n');
    expect(await read('go-ledger.log')).toBe('\uFEFFlog from jobs/2/logs\r\n');
  });

  it('gives a failed job a label with the blanks to fill in', async () => {
    await downloadCases('7', folder, fakeGitHub([zooJob]).get);

    expect(await readLabel('node-cart.json')).toEqual({
      status: 'failure found',
      category: null,
      causeLines: [],
      explanation: null,
      tags: [],
    });
  });

  it('gives a job that passed a label with no failure fields', async () => {
    await downloadCases('7', folder, fakeGitHub([passingJob]).get);

    expect(await readLabel('go-ledger.json')).toEqual({
      status: 'no failure found',
      tags: [],
    });
  });

  it('never touches a case that already has a label', async () => {
    await writeFile(join(folder, 'node-cart.log'), 'the labeled log');
    await writeFile(join(folder, 'node-cart.json'), '"filled in by hand"');
    const { get, requests } = fakeGitHub([zooJob, passingJob]);

    const result = await downloadCases('7', folder, get);

    expect(result).toEqual({ saved: ['go-ledger'], kept: ['node-cart'] });
    expect(await read('node-cart.log')).toBe('the labeled log');
    expect(await readLabel('node-cart.json')).toBe('filled in by hand');
    expect(requests).not.toContain('jobs/1/logs');
  });

  it.each([
    ['belongs to another workflow', { workflow_name: 'Deploy' }],
    ['has not finished', { conclusion: null }],
    ['was cancelled', { conclusion: 'cancelled' }],
    ['has a name that is not a plain file name', { name: '../../src/cli' }],
  ])('saves nothing when a job %s', async (_case, change) => {
    const { get } = fakeGitHub([passingJob, { ...zooJob, ...change }]);

    await expect(downloadCases('7', folder, get)).rejects.toThrow(/run 7/i);
    expect(await readdir(folder)).toEqual([]);
  });
});
