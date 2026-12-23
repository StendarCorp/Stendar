import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { run } from '../gitleaks-fixture.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';
import { matching } from '../matchers.ts';

const closed = /tests-have-no-outside-network\.invalid/u;
const child = () => ({ ...isolatedChildEnvironment(), PATH: process.env.PATH });

const nodeRequest = (url: string) => [
  '-e',
  `fetch(process.argv[1]).then((r) => r.text()).then(console.log, (e) => { console.error(e.cause); process.exitCode = 1; })`,
  url,
];

describe('a test run has no outside network', () => {
  it.each(['http', 'https'])('refuses an %s request from the test itself', async (protocol) => {
    await expect(fetch(`${protocol}://192.0.2.1/`)).rejects.toMatchObject({
      cause: matching.objectContaining({ message: matching.stringMatching(closed) }),
    });
  });

  it.each([
    ['node', nodeRequest('https://192.0.2.1/')],
    ['node', ['--max-old-space-size=192', ...nodeRequest('https://192.0.2.1/')]],
    ['curl', ['-sS', 'https://192.0.2.1/']],
    ['git', ['ls-remote', 'https://192.0.2.1/x.git']],
  ])('refuses %s %j in a child process', (command, args) => {
    const refused = spawnSync(command, args, { env: child(), encoding: 'utf8' });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(closed);
  });

  it('reaches a server on this computer', async () => {
    const server = createServer((_request, response) => {
      response.end('here');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const url = `http://localhost:${address.port}/`;
    try {
      expect(await (await fetch(url)).text()).toBe('here');
      expect((await run('node', nodeRequest(url), { cwd: '.', env: child() })).stdout).toBe(
        'here\n',
      );
      expect((await run('curl', ['-sS', url], { cwd: '.', env: child() })).stdout).toBe('here');
    } finally {
      server.close();
    }
  });
});
