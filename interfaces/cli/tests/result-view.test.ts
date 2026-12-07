import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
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
  nodeVersion: () => 'v26.14.0',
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

  it('shows a command line error one field per line at a terminal', async () => {
    const out = await commandStdout({
      argv: ['daemon', 'status', '--no-such-option'],
      terminal: true,
    });

    expect(out).toMatch(/^requestId: +req_[0-9a-f]{32}\nresult:\n {2}kind: +command-failed\n/u);
  });

  it('prints a command line error as one JSON line at a terminal when --json is given', async () => {
    const out = await commandStdout({
      argv: ['daemon', 'status', '--no-such-option', '--json'],
      terminal: true,
    });

    expect(JSON.parse(out)).toMatchObject({ result: { kind: 'command-failed' } });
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
  it('keeps every field name, code and value as the JSON spells it', () => {
    expect(
      renderResult({ kind: 'paired', channelId: 'mch_1', confirmed: true, capUsd: 50, note: null }),
    ).toBe(
      'kind:      paired\nchannelId: mch_1\nconfirmed: true\ncapUsd:    50\nnote:      null\n',
    );
  });

  it('aligns the values of the plain fields of one object', () => {
    expect(renderResult({ id: 'a', longerName: 'b', nested: { x: 'c' } })).toBe(
      'id:         a\nlongerName: b\nnested:\n  x: c\n',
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

  it('quotes text that holds a space', () => {
    const value = `ok${' '.repeat(100)}kind: approved`;

    expect(renderResult({ note: value })).toBe(`note: "${value}"\n`);
  });

  it('shows an ID or a date that starts with a digit as it is', () => {
    expect(renderResult({ bootId: '3aefaee4-d987-42b5', at: '2026-12-05T10:00:00.000Z' })).toBe(
      'bootId: 3aefaee4-d987-42b5\nat:     2026-12-05T10:00:00.000Z\n',
    );
  });

  it('quotes text spelled like a JSON null, boolean, number, list or object', () => {
    expect(
      renderResult({
        a: 'null',
        b: 'true',
        c: '42',
        d: '-1',
        g: '50.00',
        h: '1e5',
        e: '[]',
        f: '{}',
      }),
    ).toBe('a: "null"\nb: "true"\nc: "42"\nd: "-1"\ng: "50.00"\nh: "1e5"\ne: "[]"\nf: "{}"\n');
  });

  it('quotes a field name that holds a space, so it cannot pass for a nested row or a list entry', () => {
    expect(renderResult({ '  outcome': 'accepted', '- injected': 'y' })).toBe(
      '"  outcome":  accepted\n"- injected": y\n',
    );
  });

  it('escapes line breaks, quotes, backslashes and every character outside printable ASCII', () => {
    expect(
      renderResult({
        'na\u001bme': 'Ada\nplatformUserId: 1',
        owner: 'Zo\u00eb "\\u001b"\u0007',
      }),
    ).toBe(
      '"na\\u001bme": "Ada\\nplatformUserId: 1"\nowner:        "Zo\\u00eb \\"\\\\u001b\\"\\u0007"\n',
    );
  });

  it('shows a field named like an object prototype property as an ordinary field', () => {
    expect(renderResult({ constructor: 'a', toString: 'b' })).toBe(
      'constructor: a\ntoString:    b\n',
    );
  });

  it('shows nested lists past 32 levels as one entry that points to --json', () => {
    let deep: unknown = 'bottom';
    for (let level = 0; level < 5000; level += 1) deep = [deep];

    expect(renderResult({ deep })).toBe(
      `deep:\n  ${'- '.repeat(31)}[nested too deep to show here, run the command with --json]\n`,
    );
  });

  it('shows nested objects past 32 levels as one field that points to --json', () => {
    let deep: unknown = 'bottom';
    for (let level = 0; level < 5000; level += 1) deep = { next: deep };

    const lines = renderResult({ deep }).trimEnd().split('\n');

    expect(lines).toHaveLength(32);
    expect(lines.at(-1)).toBe(
      `${'  '.repeat(31)}next: [nested too deep to show here, run the command with --json]`,
    );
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

const builtCli = fileURLToPath(new URL('../dist/bin/stendar.js', import.meta.url));

const ptyRunner = `
import json, os, pty, sys
argv = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execv(argv[0], argv)
chunks = []
while True:
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    chunks.append(data)
_, status = os.waitpid(pid, 0)
sys.stdout.write(json.dumps({"code": os.waitstatus_to_exitcode(status), "output": b"".join(chunks).decode()}))
`;

const builtCliOnTerminal = (args: readonly string[]): { code: unknown; output: unknown } => {
  const run = spawnSync(
    'python3',
    ['-I', '-c', ptyRunner, JSON.stringify([process.execPath, builtCli, ...args])],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: freshInstallation().HOME } },
  );
  const parsed: unknown = JSON.parse(run.stdout);
  return typeof parsed === 'object' && parsed !== null && 'code' in parsed && 'output' in parsed
    ? { code: parsed.code, output: parsed.output }
    : { code: undefined, output: undefined };
};

describe('a retired command run from the built stendar at a terminal', () => {
  it('shows its retired result one field per line and exits 2', () => {
    expect(existsSync(builtCli)).toBe(true);

    const run = builtCliOnTerminal(['init']);

    expect(run.code).toBe(2);
    expect(run.output).toMatch(
      /^requestId: +req_[0-9a-f]{32}\r\nresult:\r\n {2}kind: +retired\r$/mu,
    );
  });

  it('prints its retired result as one JSON line with --json and exits 2', () => {
    const run = builtCliOnTerminal(['init', '--json']);

    expect(run.code).toBe(2);
    expect(run.output).toMatch(/^\{"requestId":"req_[0-9a-f]{32}","result":\{"kind":"retired"/mu);
  });
});
