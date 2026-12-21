// Loaded with `node --import` before src/mcp-server.ts, so the real process talks to a fake GitHub
// and the server needs no setting that could send the token elsewhere (plan: "Tests").
// FAKE_GITHUB picks the answer to the token check. The same file fails a start that opens a port.
import net from 'node:net';
import { createFakeGithub } from './fake-github.ts';

const mode = process.env['FAKE_GITHUB'] ?? 'ok';

const github = createFakeGithub({
  answer: () => {
    switch (mode) {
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
globalThis.fetch = github.fetch;

net.Server.prototype.listen = () => {
  process.stderr.write('A port was opened.\n');
  process.exit(99);
};
