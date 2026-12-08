import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Schema } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { DisclosureDiagnosticSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  disclosureDiagnosticsLockPath,
  disclosureDiagnosticsPath,
} from '@stendar/control/lifecycle';
import { appendDisclosureDiagnostic } from '@stendar/control/lifecycle/assembly';
import { callRecordPath, previousCallRecordPath } from '@stendar/client-protocol/installation';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.ts';

const jsonRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
const printedField = (text: string, ...path: readonly string[]): unknown =>
  path.reduce<unknown>((value, key) => jsonRecord(value)[key], JSON.parse(text));

const roots: string[] = [];
const holders: ChildProcess[] = [];

afterEach(() => {
  for (const holder of holders.splice(0)) holder.kill('SIGKILL');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-diagnostics-'));
  roots.push(root);
  const stateDirectory = path.join(root, 'state');
  mkdirSync(stateDirectory, { mode: 0o700 });
  return {
    stateDirectory,
    env: {
      HOME: root,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(root, 'config'),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
    },
  };
};

const run = async (argv: readonly string[], env: NodeJS.ProcessEnv) => {
  let out = '';
  let err = '';
  const sink = (append: (chunk: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        append(String(chunk));
        callback();
      },
    });
  const code = await runIntegrationArgv(argv, {
    stdin: Readable.from([]) as SecretInputStream,
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    env,
    platform: 'linux',
    stdinIsTTY: false,
  });
  return { code, out, err };
};

const reference = `diagnostic_${'ab'.repeat(16)}`;

const recorded = DisclosureDiagnosticSchema.parse({
  revision: 'disclosure-diagnostic.v1',
  diagnosticReference: reference,
  operationId: 'identity.principals.list',
  contractVersion: 1,
  disclosureProfile: 'identity.principals.summary',
  outputDigest: 'c'.repeat(64),
  phase: 'secret-scan',
  fieldPaths: [['output', 'principals', 0, 'displayName']],
});

describe('stendar diagnostics', () => {
  it('shows the local diagnostic recorded under a reference and exits 0', async () => {
    const paths = installation();
    appendDisclosureDiagnostic({ stateDirectory: paths.stateDirectory, diagnostic: recorded });

    const shown = await run(['diagnostics', 'show', reference], paths.env);

    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.out)).toEqual({ kind: 'disclosure-diagnostic', diagnostic: recorded });
  });

  const handlerReference = `diagnostic_${'ef'.repeat(16)}`;
  const handlerEntry = {
    revision: 'disclosure-diagnostic.v1',
    diagnosticReference: handlerReference,
    operationId: 'identity.principals.list',
    contractVersion: 1,
    disclosureProfile: 'identity.principals.summary',
    outputDigest: 'd'.repeat(64),
    phase: 'handler',
    fieldPaths: [],
    recordedAt: '2026-10-29T20:15:00.000Z',
    errorType: 'ProviderUnreachable',
  };

  it('shows the recorded time and error type of a handler-failure diagnostic entry', async () => {
    const paths = installation();
    writeFileSync(
      disclosureDiagnosticsPath(paths.stateDirectory),
      `${JSON.stringify(recorded)}\n${JSON.stringify(handlerEntry)}\n`,
      { mode: 0o600 },
    );

    const shown = await run(['diagnostics', 'show', handlerReference], paths.env);

    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.out)).toEqual({
      kind: 'disclosure-diagnostic',
      diagnostic: handlerEntry,
    });
  });

  it('reports an unreadable entry with exit 3, not an unknown reference, for a handler-failure entry that carries field paths', async () => {
    const paths = installation();
    writeFileSync(
      disclosureDiagnosticsPath(paths.stateDirectory),
      `${JSON.stringify({ ...handlerEntry, fieldPaths: [['output', 'value']] })}\n`,
      { mode: 0o600 },
    );

    const shown = await run(['diagnostics', 'show', handlerReference], paths.env);

    expect(shown.code).toBe(3);
    expect(printedField(shown.out, 'result')).toMatchObject({ kind: 'command-failed' });
    expect(shown.err).toContain('an entry in the local diagnostics file cannot be read');
  });

  it('exits 2 and says no local diagnostic matches when the reference is unknown', async () => {
    const paths = installation();
    appendDisclosureDiagnostic({ stateDirectory: paths.stateDirectory, diagnostic: recorded });
    const unknown = `diagnostic_${'cd'.repeat(16)}`;

    const shown = await run(['diagnostics', 'show', unknown], paths.env);

    expect(shown.code).toBe(2);
    expect(printedField(shown.out, 'result')).toEqual({ kind: 'unknown' });
    expect(shown.err).toContain(`No local diagnostic has the reference ${unknown}.`);
    expect(shown.err).toContain('newest 1,000');
  });

  it('rejects a malformed reference with exit 2 without echoing it', async () => {
    const paths = installation();
    const hostile = 'diagnostic_\u001b]0;owned\u0007';

    const shown = await run(['diagnostics', 'show', hostile], paths.env);

    expect(shown.code).toBe(2);
    expect(printedField(shown.out, 'result')).toMatchObject({
      kind: 'command-failed',
      code: 'REJECTED',
    });
    expect(shown.out).not.toContain('owned');
    expect(shown.err).not.toContain('owned');
    expect(shown.err).not.toContain('\u001b');
  });

  it('reports an unreadable diagnostics file with exit 3 and no stack or path', async () => {
    const paths = installation();
    mkdirSync(disclosureDiagnosticsPath(paths.stateDirectory));
    writeFileSync(path.join(disclosureDiagnosticsPath(paths.stateDirectory), 'occupied'), '');

    const shown = await run(['diagnostics', 'show', reference], paths.env);

    expect(shown.code).toBe(3);
    expect(printedField(shown.out, 'result')).toMatchObject({ kind: 'command-failed' });
    expect(shown.err).toContain('The local diagnostics file cannot be read.');
    expect(shown.err).not.toMatch(/\n\s+at /u);
    expect(`${shown.out}${shown.err}`).not.toContain(paths.stateDirectory);
  });

  it.each([['show', reference], ['clear']])(
    'reports invalid installation paths for diagnostics %s with exit 3',
    async (...subcommand) => {
      const paths = installation();

      const result = await run(['diagnostics', ...subcommand], {
        ...paths.env,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: 'relative/state',
      });

      expect(result.code).toBe(3);
      expect(printedField(result.out, 'result')).toEqual({
        kind: 'command-failed',
        code: 'INVALID_INSTALLATION_PATHS',
      });
    },
  );

  it('clears the local diagnostics with exit 0 so a later lookup finds nothing', async () => {
    const paths = installation();
    appendDisclosureDiagnostic({ stateDirectory: paths.stateDirectory, diagnostic: recorded });

    const cleared = await run(['diagnostics', 'clear'], paths.env);
    const shown = await run(['diagnostics', 'show', reference], paths.env);

    expect(cleared.code).toBe(0);
    expect(JSON.parse(cleared.out)).toEqual({ kind: 'diagnostics-cleared' });
    expect(shown.code).toBe(2);
    expect(printedField(shown.out, 'result')).toEqual({ kind: 'unknown' });
  });

  it('deletes the call record and its previous file with exit 0', async () => {
    const paths = installation();
    writeFileSync(callRecordPath(paths.stateDirectory), '{"msg":"call"}\n', { mode: 0o600 });
    writeFileSync(previousCallRecordPath(paths.stateDirectory), '{"msg":"call"}\n', {
      mode: 0o600,
    });

    const cleared = await run(['diagnostics', 'clear'], paths.env);

    expect(cleared.code, cleared.err).toBe(0);
    expect(JSON.parse(cleared.out)).toEqual({ kind: 'diagnostics-cleared' });
    expect(existsSync(callRecordPath(paths.stateDirectory))).toBe(false);
    expect(existsSync(previousCallRecordPath(paths.stateDirectory))).toBe(false);
  });

  it('clears with exit 0 and creates nothing when the state directory does not exist yet', async () => {
    const paths = installation();
    rmSync(paths.stateDirectory, { recursive: true });

    const cleared = await run(['diagnostics', 'clear'], paths.env);

    expect(cleared.code).toBe(0);
    expect(JSON.parse(cleared.out)).toEqual({ kind: 'diagnostics-cleared' });
    expect(existsSync(paths.stateDirectory)).toBe(false);
  });

  it('reports a diagnostics path it cannot delete with exit 3 and no stack or path', async () => {
    const paths = installation();
    mkdirSync(disclosureDiagnosticsPath(paths.stateDirectory));
    writeFileSync(path.join(disclosureDiagnosticsPath(paths.stateDirectory), 'occupied'), '');

    const cleared = await run(['diagnostics', 'clear'], paths.env);

    expect(cleared.code).toBe(3);
    expect(printedField(cleared.out, 'result')).toMatchObject({ kind: 'command-failed' });
    expect(cleared.err).toContain('The local diagnostics file cannot be deleted.');
    expect(cleared.err).not.toMatch(/\n\s+at /u);
    expect(`${cleared.out}${cleared.err}`).not.toContain(paths.stateDirectory);
  });

  it('reports exit 3 with the delete failure message and keeps the diagnostics while a running process holds the diagnostics lock', async () => {
    const paths = installation();
    appendDisclosureDiagnostic({ stateDirectory: paths.stateDirectory, diagnostic: recorded });
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000_000)'], {
      stdio: 'ignore',
    });
    holders.push(holder);
    writeFileSync(
      disclosureDiagnosticsLockPath(paths.stateDirectory),
      `${JSON.stringify({ pid: holder.pid })}\n`,
      { mode: 0o600 },
    );

    const cleared = await run(['diagnostics', 'clear'], paths.env);
    const shown = await run(['diagnostics', 'show', reference], paths.env);

    expect(cleared.code).toBe(3);
    expect(printedField(cleared.out, 'result')).toMatchObject({ kind: 'command-failed' });
    expect(cleared.err).toContain('The local diagnostics file cannot be deleted.');
    expect(shown.code).toBe(0);
  });
});
