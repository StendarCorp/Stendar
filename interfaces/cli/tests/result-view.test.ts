import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { renderResult, requestsJson, resultOutput } from '../src/integration/result-view.js';
import cliPackage from '../package.json' with { type: 'json' };

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const freshInstallation = (): NodeJS.ProcessEnv => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-result-view-'));
  roots.push(root);
  mkdirSync(path.join(root, 'home'), { mode: 0o700 });
  mkdirSync(path.join(root, 'state'), { mode: 0o700 });
  return {
    HOME: path.join(root, 'home'),
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(root, 'config'),
    STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(root, 'state'),
  };
};

const host: HostFacts = {
  kernelRelease: () => '6.8.0-45-generic',
  mountTable: () => '/dev/sdc / ext4 rw,relatime 0 0\n',
  linuxUser: () => 'ada',
  nodeVersion: () => 'v22.22.2',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'not used' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'not used' }),
  bootIdentity: () => ({ kind: 'known', id: '3aefaee4-d987-42b5-9c93-5f2f9627b829' }),
  processStartTime: () => undefined,
};

const commandStdout = async (input: {
  readonly argv: readonly string[];
  readonly terminal: boolean;
}): Promise<string> => {
  let out = '';
  const stdout = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        out += String(chunk);
        callback();
      },
    }),
    { isTTY: input.terminal },
  );
  await runIntegrationArgv(input.argv, {
    stdin: Readable.from([]) as SecretInputStream,
    stdout,
    stderr: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
    env: freshInstallation(),
    platform: 'linux',
    stdinIsTTY: false,
    host,
    nodeEngineRange: cliPackage.engines.node,
  });
  return out;
};

const statusLine = '{"kind":"daemon-status","runState":"never_started","bootIdentity":"known"}\n';

const terminal = () => {
  let out = '';
  return {
    stream: { isTTY: true, write: (text: string) => (out += text) },
    out: () => out,
  };
};

describe('stendar command results on stdout', () => {
  it('shows a result as one name and value per line when stdout is a terminal', async () => {
    const out = await commandStdout({ argv: ['daemon', 'status'], terminal: true });

    expect(out).toBe(
      'kind:         daemon-status\nrunState:     never_started\nbootIdentity: known\n',
    );
  });

  it('prints the result as one JSON line at a terminal when --json is given', async () => {
    const out = await commandStdout({ argv: ['daemon', 'status', '--json'], terminal: true });

    expect(out).toBe(statusLine);
  });

  it('prints the result as one JSON line when stdout is not a terminal', async () => {
    const out = await commandStdout({ argv: ['daemon', 'status'], terminal: false });

    expect(out).toBe(statusLine);
  });

  it('prints a refusal made before the command line is parsed as one JSON line when --json is given', async () => {
    const out = await commandStdout({
      argv: ['--json', 'daemon', 'status', '--passphrase'],
      terminal: true,
    });

    expect(JSON.parse(out)).toMatchObject({ result: { kind: 'command-failed' } });
  });
});

describe('the terminal form of a command result', () => {
  it('keeps every field name and code as the JSON spells it and aligns the values', () => {
    expect(
      renderResult({ kind: 'paired', channelId: 'mch_1', confirmed: true, capUsd: 50, note: null }),
    ).toBe(
      'kind:      paired\nchannelId: mch_1\nconfirmed: true\ncapUsd:    50\nnote:      null\n',
    );
  });

  it('nests objects and lists one level deeper under their name', () => {
    expect(
      renderResult({
        relay: { kind: 'stendar-operated', url: 'wss://relay.example.test/relay' },
        phones: [{ kind: 'paired', name: 'Pixel' }, 'spare'],
      }),
    ).toBe(
      [
        'relay:',
        '  kind: stendar-operated',
        '  url:  wss://relay.example.test/relay',
        'phones:',
        '  - kind: paired',
        '    name: Pixel',
        '  - spare',
        '',
      ].join('\n'),
    );
  });

  it('shows an empty list, an empty object and an empty string in their JSON form', () => {
    expect(renderResult({ warnings: [], settings: {}, name: '' })).toBe(
      'warnings: []\nsettings: {}\nname:     ""\n',
    );
  });

  it('shows a failure envelope with its request ID and its result nested under result', () => {
    expect(
      renderResult({
        requestId: 'req_1',
        result: { kind: 'command-failed', code: 'RELAY_DISABLED' },
      }),
    ).toBe('requestId: req_1\nresult:\n  kind: command-failed\n  code: RELAY_DISABLED\n');
  });

  it('escapes line breaks, quotes, backslashes and every character outside printable ASCII', () => {
    expect(
      renderResult({
        'na\u001bme': 'Ada\nplatformUserId: 1',
        owner: 'Zo\u00eb "\\u001b"\u0007',
      }),
    ).toBe('na\\u001bme: Ada\\nplatformUserId: 1\nowner:      Zo\\u00eb \\"\\\\u001b\\"\\u0007\n');
  });

  it('shows a field named like an object prototype property as an ordinary field', () => {
    expect(renderResult({ constructor: 'a', toString: 'b' })).toBe(
      'constructor: a\ntoString:    b\n',
    );
  });

  it('shows a result nested deeper than it indents as JSON text on one line', () => {
    let deep: unknown = 'bottom';
    for (let level = 0; level < 3000; level += 1) deep = { next: deep };

    const shown = renderResult({ deep });

    const lines = shown.trimEnd().split('\n');
    expect(lines.length).toBeLessThan(40);
    expect(lines.at(-1)).toMatch(/^ +next: \{\\"next\\":.*\\"bottom\\"\}+$/u);
  });
});

describe('the result output adapter at a terminal', () => {
  it('passes text that is not a JSON object through unchanged, including an unfinished line', () => {
    const stdout = terminal();
    const output = resultOutput(stdout.stream, () => false);

    output.write('Usage: stendar [options]\n[1,2]\n{not json\n');
    output.write('Login passphrase: ');

    expect(stdout.out()).toBe('Usage: stendar [options]\n[1,2]\n{not json\nLogin passphrase: ');
  });

  it('writes the JSON line unchanged when JSON is requested', () => {
    const stdout = terminal();

    resultOutput(stdout.stream, () => true).write('{"kind":"paired"}\n');

    expect(stdout.out()).toBe('{"kind":"paired"}\n');
  });
});

describe('the --json request', () => {
  it('counts --json only before the -- that ends the options', () => {
    expect([
      requestsJson(['relay', 'status', '--json']),
      requestsJson(['--json', 'relay', 'status']),
      requestsJson(['invoke', '--', '--json']),
      requestsJson(['relay', 'status']),
    ]).toEqual([true, true, false, false]);
  });
});
