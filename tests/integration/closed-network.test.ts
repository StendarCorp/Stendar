import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect, Socket } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import { runProgram } from '../../scripts/security/pinned-download.ts';
import { closedNetwork, computerEnvironment, computerSettings } from '../closed-network.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';
import { matching } from '../matchers.ts';

const outside = '192.0.2.1';
const refusal = `This test tried to reach ${outside}:443, but tests have no outside network.`;

const localServer = async (): Promise<string> => {
  const server = createServer((_request, response) => {
    response.end('answered here');
  });
  onTestFinished(() => void server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a port');
  return `http://localhost:${address.port}/`;
};

const reach = (url: string, env: NodeJS.ProcessEnv): Promise<string> => {
  const script = `fetch(${JSON.stringify(url)}).then((response) => response.text()).then(console.log, (error) => console.log(error.cause.message))`;
  return runProgram(process.execPath, ['--eval', script], { env });
};

describe('a test run has no outside network', () => {
  it('refuses a request to another computer and names its address', async () => {
    await expect(fetch(`https://${outside}/`)).rejects.toMatchObject({
      cause: { message: matching.stringContaining(refusal) },
    });
  });

  it('refuses a plain connection to another computer and names its address', async () => {
    await expect(once(connect(443, outside), 'connect')).rejects.toThrow(refusal);
  });

  it('refuses a port given as text on a socket that already exists', async () => {
    const socket = new Socket();
    Reflect.apply(socket.connect, socket, ['443', outside]);

    await expect(once(socket, 'connect')).rejects.toThrow(refusal);
  });

  it('refuses another computer that the caller looked up itself', async () => {
    const socket = connect({
      host: 'release.invalid',
      port: 443,
      lookup: (_host, _options, answer) => answer(null, [{ address: outside, family: 4 }]),
    });

    await expect(once(socket, 'connect')).rejects.toThrow(
      'This test tried to reach release.invalid:443, but tests have no outside network.',
    );
  });

  it.each([
    ['inherits the whole environment', process.env],
    [
      'gets only PATH and the isolated child environment',
      { PATH: process.env.PATH, ...isolatedChildEnvironment() },
    ],
  ])('refuses the same request from a child process that %s', async (_name, env) => {
    expect(await reach(`https://${outside}/`, env)).toContain(refusal);
  });

  it('stops curl before it leaves this computer', async () => {
    await expect(
      runProgram('curl', ['--silent', '--show-error', `http://${outside}/`], { env: process.env }),
    ).rejects.toThrow('tests-have-no-outside-network.invalid');
  });

  it('reaches a server on this computer from the test and from a child process', async () => {
    const url = await localServer();

    expect(await (await fetch(url)).text()).toBe('answered here');
    expect(await reach(url, process.env)).toBe('answered here\n');
  });
});

describe('the settings of the computer that runs the tests', () => {
  const computer = {
    PATH: '/bin',
    HOME: '/home/developer',
    NODE_OPTIONS: '--no-warnings',
    HTTPS_PROXY: 'http://proxy.example:8080',
    no_proxy: 'intranet.example',
  };
  const inTestHome = (env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv => ({
    ...env,
    ...computerSettings(env),
    ...closedNetwork(env),
    HOME: home,
  });
  const running = inTestHome(computer, '/tmp/test-home');

  it('come back whole for the one step that may use the network', () => {
    expect(computerEnvironment(running)).toEqual(computer);
  });

  it('survive a run that starts inside another run', () => {
    expect(inTestHome(running, '/tmp/nested-home')).toEqual({
      ...running,
      HOME: '/tmp/nested-home',
    });
  });
});
