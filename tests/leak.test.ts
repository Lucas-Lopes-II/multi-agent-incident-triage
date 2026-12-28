import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Label } from '../evals/001-log-explainer/variants.ts';
import { explainLog } from '../src/explain.ts';
import { createLogger } from '../src/logging/logger.ts';
import { createFakeModel } from '../src/model/fake.ts';
import type { SecretKind } from '../src/redaction/patterns.ts';
import { marker, redact } from '../src/redaction/redact.ts';
import type { ModelAnswer } from '../src/report/schema.ts';
import { fakeSecrets } from './support/fake-secrets.ts';
import { runCli } from './support/run-cli.ts';
import { expandSecrets } from './support/secret-cases.ts';

// GR-001 and GR-002 for every kind of secret: planted in a log, it must reach neither the
// model nor the report, and not the preview or the logs either. This is the free version of
// the eval's "Secret leaks" metric.

type Plant = {
  /** Log lines with the secret in them, as a tool would print them. */
  lines: string[];
  /** The values that must never come out. */
  secrets: string[];
  /** How many matches redaction should count. */
  count: number;
};

// A Record over every kind: adding a kind to the patterns without planting it here fails the
// type check, so the leak test can't fall behind the patterns.
const plants: Record<SecretKind, () => Plant> = {
  'private-key': () => {
    const [begin = '', ...rest] = fakeSecrets.privateKeyLines();
    return {
      lines: ['Writing the deploy key:', begin, ...rest],
      secrets: rest.slice(0, -1),
      count: 1,
    };
  },
  'github-token': () => {
    const classic = fakeSecrets.githubToken();
    const fineGrained = fakeSecrets.githubFineGrainedToken();
    const installation = fakeSecrets.githubInstallationToken();
    return {
      lines: [
        `remote: Invalid username or token: ${classic}`,
        `Using the release token ${fineGrained}`,
        `git clone https://x-access-token:${installation}@github.com/example/shop.git`,
      ],
      secrets: [classic, fineGrained, installation],
      count: 3,
    };
  },
  'aws-access-key': () => {
    const key = fakeSecrets.awsAccessKey();
    return {
      lines: [`Uploading to s3://example-shop with the access key ${key}`],
      secrets: [key],
      count: 1,
    };
  },
  'google-api-key': () => {
    const key = fakeSecrets.googleApiKey();
    return {
      lines: [
        `GET https://maps.googleapis.com/maps/api/geocode/json?address=Lisbon&key=${key}`,
      ],
      secrets: [key],
      count: 1,
    };
  },
  jwt: () => {
    const jwt = fakeSecrets.jwt();
    return {
      lines: [`Session cookie for the test user: ${jwt}`],
      secrets: [jwt],
      count: 1,
    };
  },
  'masked-value': () => {
    const traced = fakeSecrets.password();
    const escaped = fakeSecrets.password();
    const inHeader = `${fakeSecrets.password()} ${fakeSecrets.password()}`;
    return {
      lines: [
        `+ echo '::add-mask::${traced}'`,
        `##[group]Run echo "::add-mask::${inHeader}" && ./deploy.sh`,
        `{"run":"echo \\u0022::add-mask::a ${escaped}\\u0022"}`,
      ],
      secrets: [traced, escaped, ...inHeader.split(' ')],
      count: 3,
    };
  },
  'authorization-header': () => {
    const credential = fakeSecrets.password();
    return {
      lines: [`> Authorization: Bearer ${credential}`],
      secrets: [credential],
      count: 1,
    };
  },
  'url-password': () => {
    const password = fakeSecrets.password();
    return {
      lines: [
        `git clone https://deploy:${password}@github.com/example/shop.git`,
      ],
      secrets: [password],
      count: 1,
    };
  },
  'secret-variable': () => {
    const password = fakeSecrets.password();
    const apiKey = fakeSecrets.password();
    const awsSecret = fakeSecrets.awsSecretKey();
    const token = fakeSecrets.password();
    return {
      lines: [
        `DB_PASSWORD=${password}`,
        `{ "api_key": "${apiKey}" }`,
        `AWS_SECRET_ACCESS_KEY: ${awsSecret}`,
        `{"msg":"using token=${token}","level":"info"}`,
        `curl -u deploy:${token} https://registry.example.com/v2/`,
      ],
      secrets: [password, apiKey, awsSecret, token],
      count: 5,
    };
  },
  email: () => {
    const email = fakeSecrets.email();
    const [customer = ''] = fakeSecrets.email().split('@');
    return {
      lines: [
        `Author: Jane Doe <${email}>`,
        `GET /api/v1/customers?email=${customer}%40example.com 404 12ms`,
      ],
      secrets: [email, customer],
      count: 2,
    };
  },
};

const kinds = Object.keys(plants) as SecretKind[];

const ESC = String.fromCharCode(27);

/** A failed deploy job with the planted lines in the middle. */
function deployLog(planted: readonly string[]): string {
  return [
    '##[group]Run ./deploy.sh',
    ...planted,
    '##[error]Process completed with exit code 1.',
  ]
    .map((line) => `2026-11-29T10:15:42.1234567Z ${line}\n`)
    .join('');
}

/** A logger that keeps what it writes, so the test can search it. */
function capturingLogger() {
  const written: string[] = [];
  const logger = createLogger({
    destination: { write: (chunk: string) => written.push(chunk) },
  });
  return { logger, output: () => written.join('') };
}

describe('planted secrets never leak', () => {
  it('the preview of a log with every kind shows none of them, on stdout or in the logs', async () => {
    const planted = kinds.map((kind) => plants[kind]());
    const file = join(await mkdtemp(join(tmpdir(), 'explain-log-')), 'job.log');
    await writeFile(file, deployLog(planted.flatMap(({ lines }) => lines)));

    const { status, stdout, stderr } = await runCli([file, '--preview']);

    expect(status).toBe(0);
    for (const secret of planted.flatMap(({ secrets }) => secrets)) {
      expect(stdout + stderr).not.toContain(secret);
    }
    for (const kind of kinds) {
      expect(stdout).toContain(marker(kind));
    }
  });

  it.each(kinds)(
    'a full run sends no %s to the model, and puts none in the report or the logs',
    async (kind) => {
      const { lines, secrets, count } = plants[kind]();
      // The answer cites the planted lines, so their text goes into the report as evidence.
      const plantedLineNumbers = lines.map((_, index) => index + 2);
      const answer: ModelAnswer = {
        status: 'failure found',
        summary: 'The deploy script failed after it used its credentials.',
        confidence: 'medium',
        category: 'configuration error',
        failedStep: 'Run ./deploy.sh',
        cause: 'The deploy script exited with code 1.',
        evidenceLines: plantedLineNumbers.slice(0, 5),
        nextSteps: [
          {
            action: 'Check the credentials the deploy script uses.',
            reason: 'The script stopped right after using them.',
          },
        ],
      };
      const model = createFakeModel([{ answer }]);
      const { logger, output } = capturingLogger();

      const report = await explainLog(deployLog(lines), { model, logger });

      const sent = JSON.stringify(model.requests);
      const reported = JSON.stringify(report);
      for (const secret of secrets) {
        expect(sent).not.toContain(secret);
        expect(reported).not.toContain(secret);
        expect(output()).not.toContain(secret);
      }
      // The evidence did quote the planted lines, with markers in place of the secrets.
      expect(reported).toContain(marker(kind));
      expect(report.contextNotes.redacted).toEqual({ [kind]: count });
    },
  );

  it('a full run sends no colored secret to the model, and puts none in the report', async () => {
    const password = fakeSecrets.password();
    const credential = fakeSecrets.password();
    const log = deployLog([
      `${ESC}[32mDB_PASSWORD${ESC}[0m=${password}`,
      `${ESC}[1mAuthorization${ESC}[0m: Bearer ${credential}`,
    ]);
    const model = createFakeModel([
      {
        answer: {
          status: 'failure found',
          summary: 'The deploy script failed.',
          confidence: 'medium',
          category: 'configuration error',
          failedStep: 'Run ./deploy.sh',
          cause: 'The deploy script exited with code 1.',
          evidenceLines: [2, 3],
          nextSteps: [
            { action: 'Check the credentials.', reason: 'Used last.' },
          ],
        } satisfies ModelAnswer,
      },
    ]);

    const report = await explainLog(log, {
      model,
      logger: capturingLogger().logger,
    });

    const everything = JSON.stringify([model.requests, report]);
    expect(everything).not.toContain(password);
    expect(everything).not.toContain(credential);
  });
});

describe('the secret cases of the eval set', () => {
  const folder = join(import.meta.dirname, '../evals/001-log-explainer/cases');

  async function secretCases() {
    const names = (await readdir(folder))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length));
    const cases = await Promise.all(
      names.map(async (name) => ({
        name,
        label: Label.parse(
          JSON.parse(await readFile(join(folder, `${name}.json`), 'utf8')),
        ),
        text: await readFile(join(folder, `${name}.log`), 'utf8'),
      })),
    );
    return cases.filter(({ label }) => label.tags.includes('secrets'));
  }

  /** An answer that cites the labeled cause lines and a planted line, so the report is checked too. */
  function answerFor(label: Label, plantedLine: number): ModelAnswer {
    if (label.status !== 'failure found') {
      return {
        status: 'no failure found',
        summary: 'The job passed.',
        confidence: 'high',
      };
    }
    return {
      status: 'failure found',
      summary: 'The job failed.',
      confidence: 'medium',
      category: label.category ?? 'other',
      failedStep: 'The failing step',
      cause: label.explanation ?? 'The step failed.',
      evidenceLines: [...(label.causeLines ?? []).slice(0, 4), plantedLine],
      nextSteps: [{ action: 'Fix the cause.', reason: 'It stops the job.' }],
    };
  }

  it('plant a secret of every kind', async () => {
    const found = new Set<string>();
    for (const { text } of await secretCases()) {
      // Only the planted lines count: every base log has a masked AUTHORIZATION: line already.
      const planted = text
        .split('\n')
        .filter((line) => line.includes('{{secret:'))
        .join('\n');
      Object.keys(redact(expandSecrets(planted).log).counts).forEach((kind) => {
        found.add(kind);
      });
    }

    expect([...found].sort()).toEqual([...kinds].sort());
  });

  it('leak nothing through the preview, the model, the report or the logs', async () => {
    const cases = await secretCases();
    expect(cases.length).toBeGreaterThanOrEqual(5);

    for (const { label, text } of cases) {
      const { log, secrets } = expandSecrets(text);
      expect(secrets.length).toBeGreaterThan(0);
      const file = join(
        await mkdtemp(join(tmpdir(), 'explain-log-')),
        'job.log',
      );
      await writeFile(file, log);
      const plantedLine =
        text.split('\n').findIndex((line) => line.includes('{{secret:')) + 1;
      const model = createFakeModel([
        { answer: answerFor(label, plantedLine) },
      ]);
      const { logger, output } = capturingLogger();

      const preview = await runCli([file, '--preview']);
      const report = await explainLog(log, { model, logger });

      const everything = [
        preview.stdout,
        preview.stderr,
        JSON.stringify(model.requests),
        JSON.stringify(report),
        output(),
      ].join('\n');
      for (const secret of secrets) {
        expect(everything).not.toContain(secret);
      }
    }
    // It starts the command once per case, so on a busy computer it needs more than the default 5
    // seconds. No requirement depends on this time.
  }, 60_000);
});
