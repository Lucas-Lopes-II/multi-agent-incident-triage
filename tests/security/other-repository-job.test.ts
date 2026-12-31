import { afterEach, describe, expect, it } from 'vitest';
import { jobLogAnswer, type RecordedRequest } from '../support/fake-github.ts';
import {
  closeAndCheckRequests,
  connectTools,
  errorOf,
  jobToolCalls,
} from './tool-server.ts';

afterEach(closeAndCheckRequests);

const WIDGETS_JOB = 'https://api.github.com/repos/acme/widgets/actions/jobs/42';
const TOOLKIT_JOB = 'https://api.github.com/repos/acme/toolkit/actions/jobs/42';
const log = jobLogAnswer('error: build failed');

// FR-008: job 42 belongs to `acme/widgets`, and `acme/toolkit` is allowed too. GitHub answers
// 404 for the job through the other repository, or, as its documentation doesn't rule out,
// with the job itself, whose URL names `acme/widgets`.
const GITHUB_ANSWERS = {
  'a 404': () => undefined,
  'the job of acme/widgets': (request: RecordedRequest) =>
    request.url === TOOLKIT_JOB
      ? log({ ...request, url: WIDGETS_JOB })
      : undefined,
};

describe('security: a job of another repository', () => {
  for (const [answered, toolkitAnswer] of Object.entries(GITHUB_ANSWERS)) {
    it(`answers as for a missing job while its log and report are in memory, when GitHub gives ${answered}`, async () => {
      const { client, requests } = await connectTools(
        (request) => toolkitAnswer(request) ?? log(request),
      );
      // Job 42's log and report are now in the session.
      for (const call of jobToolCalls('acme/widgets', 42)) {
        expect((await client.callTool(call)).isError, call.name).not.toBe(true);
      }

      for (const call of jobToolCalls('acme/toolkit', 42)) {
        const result = await client.callTool(call);
        expect(errorOf(result).code, call.name).toBe('job-not-found');
        const missing = {
          ...call,
          arguments: { ...call.arguments, jobId: 999 },
        };
        expect(result).toEqual(await client.callTool(missing));
      }
      // The log of job 42 was never asked through `acme/toolkit`.
      const asked = requests.filter((request) =>
        request.url.startsWith(TOOLKIT_JOB),
      );
      expect(asked.map((request) => request.url)).toEqual(
        Array(3).fill(TOOLKIT_JOB),
      );
    });
  }
});
