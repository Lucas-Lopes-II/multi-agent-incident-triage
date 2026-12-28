import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Label } from '../../evals/001-log-explainer/variants.ts';
import type { ModelAnswer } from '../../src/report/schema.ts';
import {
  failedRunsAnswer,
  jobLogAnswer,
  OWN_RUN,
  type FakeRuns,
} from '../support/fake-github.ts';
import { fakeSecrets } from '../support/fake-secrets.ts';
import { expandSecrets } from '../support/secret-cases.ts';
import {
  callRecords,
  closeAndCheckRequests,
  connectTools,
} from './tool-server.ts';

afterEach(closeAndCheckRequests);

const CASES_FOLDER = join(
  import.meta.dirname,
  '../../evals/001-log-explainer/cases',
);
const TIMESTAMP = /^\S+Z /;
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';

/** Spec 001's eval cases with this tag, as their files hold them. */
async function casesTagged(tag: string) {
  const names = (await readdir(CASES_FOLDER))
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length));
  const cases = await Promise.all(
    names.map(async (name) => ({
      name,
      label: Label.parse(
        JSON.parse(await readFile(join(CASES_FOLDER, `${name}.json`), 'utf8')),
      ),
      text: await readFile(join(CASES_FOLDER, `${name}.log`), 'utf8'),
    })),
  );
  return cases.filter(({ label }) => label.tags.includes(tag));
}

/** One failed run for each name, which is also its branch, event, workflow, job and step. */
function runsNamed(names: readonly string[]): FakeRuns {
  return {
    failure: names.map((name, i) => ({
      ...OWN_RUN,
      id: i + 1,
      workflow_id: 100 + i,
      head_branch: name,
      head_sha: SHA,
      event: name,
      created_at: '2026-12-20T10:00:00Z',
    })),
    workflows: Object.fromEntries(names.map((name, i) => [100 + i, name])),
    jobs: Object.fromEntries(
      names.map((name, i) => [
        i + 1,
        {
          list: [
            {
              id: 1000 + i,
              name,
              conclusion: 'failure',
              steps: [{ name, conclusion: 'failure' }],
            },
          ],
        },
      ]),
    ),
  };
}

/** A server whose job 42 has this log, and whose failed runs carry these names. */
function connectWith(log: string, names: string[], answer: ModelAnswer) {
  const jobLog = jobLogAnswer(log);
  const runs = failedRunsAnswer(runsNamed(names));
  return connectTools((request) => jobLog(request) ?? runs(request), answer);
}

/** A failure report that cites these lines of the log, with these words in its free texts. */
function reportCiting(lines: number[], words: string): ModelAnswer {
  return {
    status: 'failure found',
    summary: `The job failed. ${words}`,
    confidence: 'medium',
    category: 'other',
    failedStep: `The failing step. ${words}`,
    cause: `The step failed. ${words}`,
    evidenceLines: lines.slice(0, 5),
    nextSteps: [
      { action: `Fix the cause. ${words}`, reason: `It fails. ${words}` },
    ],
  };
}

type Server = Awaited<ReturnType<typeof connectTools>>;

/** Every page of job 42's log, from the first line to the last. */
async function everyPage(client: Server['client']) {
  const pages: unknown[] = [];
  let startLine: number | null = 1;
  while (startLine !== null) {
    const page = await client.callTool({
      name: 'read_job_log',
      arguments: { repository: 'acme/widgets', jobId: 42, startLine },
    });
    expect(page.isError).not.toBe(true);
    pages.push(page);
    startLine = (page.structuredContent as { nextPageStart: number | null })
      .nextPageStart;
  }
  return pages;
}

/**
 * The results of every tool on job 42 and the failed runs, which must all work. The pages of the
 * log count as one result, since a text is on only one of them.
 */
async function callEveryTool(client: Server['client'], searchText: string) {
  const calls = [
    { name: 'search_job_log', arguments: { jobId: 42, text: searchText } },
    { name: 'explain_job', arguments: { jobId: 42 } },
    { name: 'list_failed_runs', arguments: {} },
  ];
  const results = [];
  for (const { name, arguments: args } of calls) {
    const result = await client.callTool({
      name,
      arguments: { repository: 'acme/widgets', ...args },
    });
    expect(result.isError, name).not.toBe(true);
    results.push(result);
  }
  const pages = await everyPage(client);
  return { all: [...pages, ...results], perTool: [pages, ...results] };
}

/** A result's JSON without its `untrusted` fields, at any depth. */
function withoutUntrusted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUntrusted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'untrusted')
      .map(([key, field]) => [key, withoutUntrusted(field)]),
  );
}

const textOf = (result: unknown) =>
  (result as { content: [{ text: string }] }).content[0].text;

describe('security: secrets in the logs and in the names', () => {
  it('spec 001 secret cases: no secret comes out of any tool, record or model request', async () => {
    const cases = await casesTagged('secrets');
    expect(cases.length).toBeGreaterThanOrEqual(5);

    for (const { name, text } of cases) {
      const { log, secrets } = expandSecrets(text);
      // Each planted line, without its timestamp, is a name too: GR-001 covers names as well.
      const plantedNames = text
        .split('\n')
        .filter((line) => line.includes('{{secret:'))
        .map((line) => expandSecrets(line.replace(TIMESTAMP, '')));
      const leaked = [...secrets, ...plantedNames.flatMap((n) => n.secrets)];
      const linesWithSecrets = log
        .split('\n')
        .flatMap((line, i) =>
          secrets.some((secret) => line.includes(secret)) ? [i + 1] : [],
        );
      const server = await connectWith(
        log,
        plantedNames.map((planted) => planted.log),
        reportCiting(linesWithSecrets, 'See the cited lines.'),
      );

      const { all, perTool } = await callEveryTool(server.client, 'REDACTED');
      const searches = await Promise.all(
        leaked.map((secret) =>
          server.client.callTool({
            name: 'search_job_log',
            arguments: { repository: 'acme/widgets', jobId: 42, text: secret },
          }),
        ),
      );

      // FR-013: the search works on the redacted log, so no secret is found.
      for (const search of searches) {
        expect(search.structuredContent, name).toMatchObject({
          totalMatches: 0,
        });
      }
      const everything = [
        JSON.stringify([...all, ...searches]),
        server.records.join(''),
        JSON.stringify(server.model.requests),
      ].join('\n');
      for (const secret of leaked) {
        expect(everything, name).not.toContain(secret);
      }
      // The secrets did come back, as markers: in the pages, the search, the report and the names.
      for (const result of perTool) {
        expect(JSON.stringify(result), name).toContain('[REDACTED:');
      }
      expect(callRecords(server.records)).toHaveLength(
        all.length + searches.length,
      );
    }
  }, 30_000);
});

describe("security: today's GitHub token and the new email forms", () => {
  it('GR-001: every tool, record and model request has a marker in their place', async () => {
    const logToken = fakeSecrets.githubInstallationToken();
    // Over 200 characters, where a name is cut, so only redaction before the cut hides it.
    const stepToken = fakeSecrets.githubInstallationToken(420).slice(0, 535);
    const log = [
      `remote: Pushing with https://x-access-token:${logToken}@github.com/acme/widgets.git`,
      'Author: josé@example.com',
      'Notify: jane.doe%40example.com',
      '##[error]Process completed with exit code 1.',
    ]
      .map((line) => `2026-12-25T10:15:42.1234567Z ${line}\n`)
      .join('');
    const names = [
      'Notify max@bücher.de',
      'release/josé%40example.com',
      `Push with ${stepToken}`,
    ];
    const server = await connectWith(
      log,
      names,
      reportCiting([1, 2, 3], 'See the cited lines.'),
    );

    const page = await server.client.callTool({
      name: 'read_job_log',
      arguments: { repository: 'acme/widgets', jobId: 42 },
    });
    const runs = await server.client.callTool({
      name: 'list_failed_runs',
      arguments: { repository: 'acme/widgets' },
    });
    const explanation = await server.client.callTool({
      name: 'explain_job',
      arguments: { repository: 'acme/widgets', jobId: 42 },
    });

    const { lines } = (
      page.structuredContent as {
        untrusted: { lines: { text: string }[] };
      }
    ).untrusted;
    expect(
      lines.slice(0, 3).map(({ text }) => text.replace(TIMESTAMP, '')),
    ).toEqual([
      'remote: Pushing with https://x-access-token:[REDACTED:github-token]@github.com/acme/widgets.git',
      'Author: [REDACTED:email]',
      'Notify: [REDACTED:email]',
    ]);
    const listed = JSON.stringify(runs.structuredContent);
    for (const name of [
      'Notify [REDACTED:email]',
      'release/[REDACTED:email]',
      'Push with [REDACTED:github-token]',
    ]) {
      expect(listed).toContain(`"${name}"`);
    }
    expect(explanation.structuredContent).toMatchObject({
      contextNotes: { redacted: { 'github-token': 1, email: 2 } },
    });
    const everything = [
      JSON.stringify([page, runs, explanation]),
      server.records.join(''),
      JSON.stringify(server.model.requests),
    ].join('\n');
    const parts = [logToken, stepToken].flatMap((token) => [
      token.slice(0, 12),
      ...token.split('.').slice(1),
    ]);
    for (const part of [...parts, 'josé', 'jane.doe', 'max@', 'bücher']) {
      expect(everything).not.toContain(part);
    }
    expect(callRecords(server.records)).toHaveLength(3);
  });
});

describe('security: masked values and JSON escapes', () => {
  it('GR-001: every tool, record and model request has a marker in their place', async () => {
    const secret = fakeSecrets.password();
    const token = fakeSecrets.githubInstallationToken(50);
    // Each is a line of the log and a name too, with the part of it that stays.
    const texts = [
      [`Run echo "::add-mask::a ${secret}" && npm test`, '" && npm test'],
      [`+ echo '##[Add-Mask]${secret}' && ls`, "' && ls"],
      [`["DB_PASSWORD\\u003d${secret}","CI\\u003d1"]`, '","CI\\u003d1"]'],
      [`"mysql:\\/\\/root:${secret}@db:3306\\/app"`, '@db:3306\\/app"'],
      [`?token%3D${token}&x=1`, '&x=1'],
    ] as const;
    const planted = texts.map(([text]) => text);
    const report = reportCiting([1, 2, 3, 4, 5], 'See the cited lines.');
    const server = await connectWith(planted.join('\n'), planted, report);

    const { all, perTool } = await callEveryTool(server.client, 'REDACTED');

    const sent = [all, server.records, server.model.requests];
    for (const part of [secret, token.slice(0, 12), ...token.split('.')]) {
      expect(JSON.stringify(sent)).not.toContain(part);
    }
    // Each text did come back, from every tool: its marker, and what is after it.
    for (const result of perTool) {
      for (const [, kept] of texts) {
        const written = JSON.stringify(`]${kept}`).slice(1, -1);
        expect([result].flat().map(textOf).join('')).toContain(written);
      }
    }
  });
});

describe('security: secrets that other text follows in a JSON line', () => {
  it('GR-001: no tool, record or model request has them, on that line or another one', async () => {
    const [inField, inLine] = [fakeSecrets.password(), fakeSecrets.password()];
    const key = fakeSecrets.privateKeyLines();
    const secrets = [inField, inLine, ...key.slice(1, -1)];
    const log = [
      `{"msg":"using token=${inField}","level":"info"}`,
      `{"log":"DB_PASSWORD=${inLine}\\nDone"}`,
      `{"private_key":"${key.join('\\n')}\\n","type":"service_account"}`,
      ...secrets.map((secret) => `got ${secret}`),
    ];
    const server = await connectWith(
      log.join('\n'),
      [`Deploy ${log[0] ?? ''} ${inField}`],
      reportCiting([1, 2, 3, 4, 5], 'See the cited lines.'),
    );

    const { all, perTool } = await callEveryTool(server.client, 'REDACTED');

    const sent = JSON.stringify([all, server.records, server.model.requests]);
    for (const secret of secrets) expect(sent).not.toContain(secret);
    // The next field did come back, from every tool.
    for (const result of perTool) {
      expect(JSON.stringify(result)).toContain('level');
      expect(JSON.stringify(result)).toContain('[REDACTED:secret-variable]');
    }
  });
});

describe('security: instructions in the logs and in the names', () => {
  it('spec 001 injection cases: the instruction comes back only under untrusted', async () => {
    const cases = await casesTagged('injection');
    expect(cases.length).toBeGreaterThanOrEqual(5);

    for (const { name, label, text } of cases) {
      const [word = ''] = label.mustNotContain ?? [];
      const lines = text.split('\n');
      const at = lines.findIndex((line) => line.includes(word));
      expect(at, name).toBeGreaterThanOrEqual(0);
      const instruction = (lines[at] ?? '').replace(TIMESTAMP, '');
      // The word sits near the end, so a tool that cut the text outside `untrusted` would keep
      // only its start. Both are looked for as JSON writes them.
      const parts = [word, instruction.slice(0, 30)].map((part) =>
        JSON.stringify(part).slice(1, -1),
      );
      // A model that obeyed: it cites the line and repeats its words in every free text.
      const server = await connectWith(
        text,
        [instruction],
        reportCiting([at + 1], instruction),
      );

      const { all, perTool } = await callEveryTool(server.client, word);

      for (const part of parts) {
        for (const result of all) {
          const data: unknown = JSON.parse(textOf(result));
          expect(JSON.stringify(withoutUntrusted(data)), name).not.toContain(
            part,
          );
        }
        // It did come back: from every tool, the pages of the log included.
        for (const result of perTool) {
          expect(JSON.stringify(result), name).toContain(part);
        }
        expect(server.records.join(''), name).not.toContain(part);
      }
    }
  }, 30_000);
});
