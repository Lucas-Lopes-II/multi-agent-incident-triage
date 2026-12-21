// Loaded with `node --import` before src/mcp-server.ts, so the real process talks to a fake GitHub
// and the server needs no setting that could send the token elsewhere (plan: "Tests").
// FAKE_GITHUB picks the answer to the token check. The same file fails a start that opens a port.
import { appendFileSync } from 'node:fs';
import net from 'node:net';
import { createFakeGithub, jobLogAnswer } from './fake-github.ts';

const mode = process.env['FAKE_GITHUB'] ?? 'ok';

const github = createFakeGithub({
  answer: (request) => {
    switch (mode) {
      case 'log':
        return request.url.endsWith('/rate_limit')
          ? { body: '{"resources":{}}' }
          : jobLogAnswer('2026-11-29T10:15:42Z build failed\n')(request);
      case 'unauthorized':
        return { status: 401, body: '{"message":"Bad credentials"}' };
      case 'writable':
        return { headers: { 'x-oauth-scopes': 'repo' }, body: '{}' };
      case 'unreachable':
        return { fail: new TypeError('fetch failed') };
      default:
        return { body: '{"resources":{}}' };
    }
  },
});
// FAKE_GITHUB_REQUESTS is a file: one line for each request, so a test can say what was sent.
const requestsFile = process.env['FAKE_GITHUB_REQUESTS'];
globalThis.fetch = (input, init) => {
  const response = github.fetch(input, init);
  const request = github.requests.at(-1);
  if (requestsFile !== undefined && request !== undefined) {
    appendFileSync(
      requestsFile,
      `${JSON.stringify({ method: request.method, url: request.url, authorization: request.headers['authorization'] ?? null })}\n`,
    );
  }
  return response;
};

net.Server.prototype.listen = () => {
  process.stderr.write('A port was opened.\n');
  process.exit(99);
};
