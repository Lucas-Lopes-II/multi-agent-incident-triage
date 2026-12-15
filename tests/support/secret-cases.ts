import { fakeSecrets } from './fake-secrets.ts';

// Eval cases hold `{{secret:<name>}}` placeholders instead of secrets (see variants.ts). This
// swaps each one for a fresh fake value, the way the leak test needs them.

const values: Record<string, () => string> = {
  'github-token': fakeSecrets.githubToken,
  'github-fine-grained-token': fakeSecrets.githubFineGrainedToken,
  'aws-access-key': fakeSecrets.awsAccessKey,
  'aws-secret-key': fakeSecrets.awsSecretKey,
  'google-api-key': fakeSecrets.googleApiKey,
  jwt: fakeSecrets.jwt,
  password: fakeSecrets.password,
  email: fakeSecrets.email,
};

const PLACEHOLDER = /\{\{secret:([a-z-]+)\}\}/g;

export type ExpandedLog = {
  log: string;
  /** What must never come out: the values, and the body lines of a private key. */
  secrets: string[];
};

export function expandSecrets(log: string): ExpandedLog {
  const secrets: string[] = [];
  const expanded = log
    .split('\n')
    .map((line) => {
      // A key takes several lines, and each one needs the line's prefix, like a log line.
      const prefix = line.slice(0, line.indexOf('{{'));
      return line.replace(PLACEHOLDER, (_, name: string) => {
        if (name === 'private-key') {
          const [begin = '', ...rest] = fakeSecrets.privateKeyLines();
          secrets.push(...rest.slice(0, -1));
          return [begin, ...rest].join(`\n${prefix}`);
        }
        const make = values[name];
        if (make === undefined) {
          throw new Error(`Unknown secret placeholder: ${name}`);
        }
        const value = make();
        secrets.push(value);
        return value;
      });
    })
    .join('\n');
  return { log: expanded, secrets };
}
