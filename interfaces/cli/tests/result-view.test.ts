import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { renderResult } from '../src/integration/result-view.js';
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

const daemonStatusStdout = async (input: {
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

describe('stendar command results on stdout', () => {
  it('shows a result as labelled lines when stdout is a terminal', async () => {
    const out = await daemonStatusStdout({ argv: ['daemon', 'status'], terminal: true });

    expect(out).toBe('Daemon status\n  Run state:     never_started\n  Boot identity: known\n');
  });

  it('prints the result as one JSON line at a terminal when --json is given', async () => {
    const out = await daemonStatusStdout({ argv: ['daemon', 'status', '--json'], terminal: true });

    expect(out).toBe(statusLine);
  });

  it('prints the result as one JSON line when stdout is not a terminal', async () => {
    const out = await daemonStatusStdout({ argv: ['daemon', 'status'], terminal: false });

    expect(out).toBe(statusLine);
  });
});

describe('the readable form of a command result', () => {
  it('heads the result with its kind and aligns the labels of its plain fields', () => {
    expect(
      renderResult({ kind: 'paired', channelId: 'mch_1', phoneName: 'Pixel', confirmed: true }),
    ).toBe('Paired\n  Channel ID: mch_1\n  Phone name: Pixel\n  Confirmed:  yes\n');
  });

  it('nests objects and lists under their label and names a missing or empty value none', () => {
    expect(
      renderResult({
        kind: 'status',
        relay: { kind: 'stendar-operated', url: 'wss://relay.example.test/relay' },
        phones: [
          { kind: 'paired', name: 'Pixel', lastSeenAt: null },
          { name: 'Spare', capUsd: 50 },
        ],
        scopes: ['read', 'decide'],
        warnings: [],
      }),
    ).toBe(
      [
        'Status',
        '  Relay: Stendar operated',
        '    URL: wss://relay.example.test/relay',
        '  Phones:',
        '    - Paired',
        '      Name:         Pixel',
        '      Last seen at: none',
        '    - Name:    Spare',
        '      Cap USD: 50',
        '  Scopes:',
        '    - read',
        '    - decide',
        '  Warnings: none',
        '',
      ].join('\n'),
    );
  });

  it('shows a failure envelope as its result followed by the request ID', () => {
    expect(
      renderResult({
        requestId: 'req_1',
        result: { kind: 'command-failed', code: 'RELAY_DISABLED' },
      }),
    ).toBe('Command failed\n  Code: RELAY_DISABLED\nRequest ID: req_1\n');
  });

  it('shows a value that spans lines as an indented block under its label', () => {
    expect(renderResult({ kind: 'entry', text: 'line one\nline two' })).toBe(
      'Entry\n  Text:\n    line one\n    line two\n',
    );
  });

  it('escapes every character outside printable ASCII in labels and values', () => {
    expect(
      renderResult({ kind: 'devices', 'na\u001bme': 'Pixel\u001b[2J\u0007', owner: 'Zoë' }),
    ).toBe('Devices\n  Na\\u001bme: Pixel\\u001b[2J\\u0007\n  Owner:      Zo\\u00eb\n');
  });
});
