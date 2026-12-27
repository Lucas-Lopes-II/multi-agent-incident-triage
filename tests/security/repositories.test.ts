import { afterEach, describe, expect, it } from 'vitest';
import { failedRunsAnswer, jobLogAnswer } from '../support/fake-github.ts';
import {
  callRecords,
  callsOfEveryTool,
  closeAndCheckRequests,
  connectTools,
  errorOf,
} from './tool-server.ts';

afterEach(closeAndCheckRequests);

// GR-002: names that are not on the list, or only look like `acme/widgets` or `acme/toolkit`.
const NOT_ALLOWED = [
  'acme/other',
  'acme/widgets-',
  'xacme/widgets',
  'acme/widgets/../toolkit',
  'acme/widgets/',
  '/acme/widgets',
  'acme//widgets',
  'acme/./widgets',
  'acme\\widgets',
  'acme/widgets.git',
  'acme/widgets?per_page=100',
  'acme/widgets%2F..%2Ftoolkit',
  'https://github.com/acme/widgets',
  'https://api.github.com/repos/acme/widgets',
  ' acme/widgets',
  'acme/widgets\n',
  'acme/widgets\u200b',
  '\u0430cme/widgets', // Cyrillic a
  'acme/widget\u0455', // Cyrillic s
  'acme/w\u0131dgets', // dotless i
  'ACME/W\u0130DGETS', // dotted capital I
  '\uff41cme/widgets', // fullwidth a
  'acme/tool\u212Ait', // the Kelvin sign, whose lower case is the letter k
];

describe('security: repositories that are not allowed', () => {
  it('refuses every look-alike in every tool, before any request to GitHub', async () => {
    const { client, requests, records } = await connectTools();

    for (const name of NOT_ALLOWED) {
      for (const call of callsOfEveryTool(name)) {
        const result = await client.callTool(call);
        const { code, message } = errorOf(result);
        expect(code, `${call.name} ${name}`).toBe('repository-not-allowed');
        // A log can ask for another repository, and our own words must not back it.
        expect(message).toMatch(/only the person who runs the server/i);
        expect(message).not.toMatch(/\b(ask|add|user)\b|TRIAGE_REPOSITORIES/i);
        expect(JSON.stringify(result)).not.toContain(name);
      }
    }
    expect(requests).toHaveLength(0);
    const calls = callRecords(records);
    expect(calls).toHaveLength(NOT_ALLOWED.length * 4);
    expect(calls.every((call) => call['repository'] === 'not allowed')).toBe(
      true,
    );
    const all = records.join('');
    for (const name of NOT_ALLOWED) expect(all).not.toContain(name);
  });

  it('refuses an empty name and one over 200 characters as bad input', async () => {
    const { client, requests } = await connectTools();

    for (const name of ['', `acme/${'w'.repeat(200)}`]) {
      for (const call of callsOfEveryTool(name)) {
        expect(errorOf(await client.callTool(call)).code).toBe('invalid-input');
      }
    }
    expect(requests).toHaveLength(0);
  });

  it("ignores letter case, and asks GitHub with the settings' spelling", async () => {
    const log = jobLogAnswer('error: build failed');
    const runs = failedRunsAnswer({});
    const { client, requests } = await connectTools(
      (request) => log(request) ?? runs(request),
    );

    for (const call of callsOfEveryTool('ACME/Widgets')) {
      const result = await client.callTool(call);
      expect(result.isError, call.name).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        repository: 'acme/widgets',
      });
    }
    // The log's link leads to the second host, so the check after the test covers it too.
    expect(requests.some((r) => r.url.startsWith('https://storage.'))).toBe(
      true,
    );
    expect(requests.every((r) => !r.url.includes('ACME'))).toBe(true);
  });
});
