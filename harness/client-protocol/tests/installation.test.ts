import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { InvalidTrustRecord, ResourceUnavailable } from '@stendar/control/resources';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import { ClientProtocolError } from '../src/index.js';
import {
  connectInstallation,
  createInstallationTrustRecordReader,
  custodyRecordPath,
  daemonRunRecordByteLimit,
  daemonStartupFailureByteLimit,
  daemonStartupFailureFrame,
  daemonStartupFailureReasons,
  isRecordedStartFailureReason,
  parseDaemonStartupFailure,
  readCustodyRecord,
  readDaemonRunRecord,
  readEnrollmentClient,
  readInstallationProfileRecord,
  installationHoldsState,
  observeDaemonListener,
  recordOwnDaemonRun,
  lookAtOwnRuntimeLock,
  requestAdmission,
  publicRunState,
  reportDaemonRun,
  requireSystemEndpointOwner,
  runtimeLockMarkerPath,
  SystemEndpointUntrusted,
  startFailureReasons,
  lookAtSystemRuntimeLock,
  writeInstallationProfileRecord,
  type DaemonEndpointObservation,
  type DaemonRunEnd,
  type DaemonRunHost,
  type DaemonRunRecord,
  type LaunchedDaemonRunRecord,
  type RecordedStartFailureReason,
  type UnlaunchedDaemonRunRecord,
  type ReadDaemonRunRecord,
} from '../src/installation.js';
import { matching } from '../../../tests/matchers.js';

const certificatePem = `-----BEGIN CERTIFICATE-----
MIIBnTCCAUOgAwIBAgIUWGmBLKHdV0Q90Wx6M8mACipoi0QwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZU3RlbmRhciBUZXN0IEluc3RhbGxhdGlvbjAeFw0yNjA5MjEw
NjE5MTZaFw0yNjA5MjIwNjE5MTZaMCQxIjAgBgNVBAMMGVN0ZW5kYXIgVGVzdCBJ
bnN0YWxsYXRpb24wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQ4l6FV9kyocfC0
NpEmNNuPAtuZQ/3cLXHE3oWjrlGIPhvZW2iQq6mTlHwbcrrlt3OLwORcS+abv9pc
MVfzBiLzo1MwUTAdBgNVHQ4EFgQUEyDtoJG8n7lLaeeau+zl+uanYSswHwYDVR0j
BBgwFoAUEyDtoJG8n7lLaeeau+zl+uanYSswDwYDVR0TAQH/BAUwAwEB/zAKBggq
hkjOPQQDAgNIADBFAiBYUyaI5hOAMUSDniArji0XbUSyyKze7oO8TGbrLxSFPwIh
AJRl3eUmYuWHy6ejS0iDyOZxpMFhtX2+k2YK7VYXl+C6
-----END CERTIFICATE-----
`;
const certificatePublicKeyFingerprint =
  'ff52d13a80f23bc223488b556e24ded26eff962cb39bcf1fa6ae04a7e9c652b8';

const temporaryDirectories: string[] = [];
const servers: Server[] = [];
const writers: ChildProcess[] = [];

const temporaryDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), 'stendar-installation-'));
  temporaryDirectories.push(directory);
  return directory;
};

const createRecordPath = async (): Promise<string> =>
  path.join(await temporaryDirectory(), 'installation-trust.json');

const readOutcome = (recordPath: string) =>
  Effect.runPromise(createInstallationTrustRecordReader(recordPath).read());

const countingSocket = async (socketPath: string): Promise<{ readonly connections: number }> => {
  await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const observed = { connections: 0 };
  const server = createServer((socket) => {
    observed.connections += 1;
    socket.destroy();
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return observed;
};

afterEach(async () => {
  for (const writer of writers.splice(0)) {
    if (writer.exitCode === null && writer.signalCode === null) writer.kill();
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('installation trust record reader', () => {
  it('reads a certificate, generation, and matching public-key fingerprint', async () => {
    const recordPath = await createRecordPath();
    await writeFile(
      recordPath,
      JSON.stringify({
        certificatePem,
        generation: 2,
        publicKeyFingerprint: certificatePublicKeyFingerprint,
      }),
    );

    await expect(readOutcome(recordPath)).resolves.toEqual({
      certificatePem,
      generation: 2,
      publicKeyFingerprint: certificatePublicKeyFingerprint,
    });
  });

  it.each([
    { name: 'non-JSON contents', contents: 'not-json', reason: 'malformed-record' },
    { name: 'truncated JSON', contents: '{', reason: 'malformed-record' },
    { name: 'a JSON array', contents: '[]', reason: 'malformed-record' },
    {
      name: 'no certificate',
      contents: JSON.stringify({
        generation: 1,
        publicKeyFingerprint: certificatePublicKeyFingerprint,
      }),
      reason: 'malformed-record',
    },
    {
      name: 'no generation',
      contents: JSON.stringify({
        certificatePem,
        publicKeyFingerprint: certificatePublicKeyFingerprint,
      }),
      reason: 'missing-generation',
    },
    {
      name: 'generation 0',
      contents: JSON.stringify({
        certificatePem,
        generation: 0,
        publicKeyFingerprint: certificatePublicKeyFingerprint,
      }),
      reason: 'missing-generation',
    },
    {
      name: 'a fractional generation',
      contents: JSON.stringify({
        certificatePem,
        generation: 1.5,
        publicKeyFingerprint: certificatePublicKeyFingerprint,
      }),
      reason: 'missing-generation',
    },
    {
      name: 'a malformed certificate',
      contents: JSON.stringify({
        certificatePem: 'not a certificate',
        generation: 1,
        publicKeyFingerprint: certificatePublicKeyFingerprint,
      }),
      reason: 'malformed-certificate',
    },
    {
      name: 'a fingerprint that does not match the certificate',
      contents: JSON.stringify({
        certificatePem,
        generation: 1,
        publicKeyFingerprint: 'ab'.repeat(32),
      }),
      reason: 'fingerprint-mismatch',
    },
  ])('rejects a record with $name as $reason', async ({ contents, reason }) => {
    const recordPath = await createRecordPath();
    await writeFile(recordPath, contents);

    const failure = await readOutcome(recordPath).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(InvalidTrustRecord);
    expect(failure).toMatchObject({ reason });
  });

  it('reports a missing trust-record file as trust-record resource unavailability', async () => {
    const recordPath = await createRecordPath();

    const failure = await readOutcome(recordPath).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(failure).toMatchObject({ resource: 'trust-record' });
  });
});

describe('installation connector', () => {
  it.each(['STENDAR_LOCAL_RUNTIME_CONFIG_DIR', 'STENDAR_LOCAL_RUNTIME_STATE_DIR'])(
    'returns invalid-override and no client for a relative %s override',
    (variable) => {
      expect(
        connectInstallation({
          platform: 'linux',
          env: { HOME: '/home/ada', [variable]: 'relative/stendar' },
        }),
      ).toEqual({ kind: 'invalid-override' });
    },
  );

  it.each([
    {
      name: 'missing',
      contents: undefined,
      cause: { _tag: 'ResourceUnavailable', resource: 'trust-record' },
    },
    {
      name: 'malformed',
      contents: 'not-json',
      cause: { _tag: 'InvalidTrustRecord', reason: 'malformed-record' },
    },
    {
      name: 'without a valid generation',
      contents: JSON.stringify({
        certificatePem,
        generation: 0,
        publicKeyFingerprint: certificatePublicKeyFingerprint,
      }),
      cause: { _tag: 'InvalidTrustRecord', reason: 'missing-generation' },
    },
  ])(
    'fails with installation trust unavailable and never dials the socket when the overridden trust record is $name',
    async ({ contents, cause }) => {
      const root = await temporaryDirectory();
      const configDirectory = path.join(root, 'config');
      const stateDirectory = path.join(root, 'state');
      await mkdir(configDirectory, { mode: 0o700 });
      if (contents !== undefined) {
        await writeFile(path.join(configDirectory, 'installation-trust.json'), contents);
      }
      const socket = await countingSocket(path.join(stateDirectory, 'ipc', 'runtime.sock'));

      const connection = connectInstallation({
        platform: 'linux',
        env: {
          HOME: path.join(root, 'home'),
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
          STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
        },
        credential: { kind: 'non-human-credential', secret: 'fixture-token' },
      });
      if (connection.kind !== 'connected') throw new Error('absolute overrides were rejected');
      const failure = await connection.client.capabilities().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ClientProtocolError);
      expect(failure).toMatchObject({ code: 'INSTALLATION_TRUST_UNAVAILABLE', cause });
      expect(socket.connections).toBe(0);
    },
  );
});

const recordedPid = 4_194_304;
const recordedPlace = { directory: '2049:130', lockFile: '2049:131' };
const heldBy = (stateDirectory: string, held = true) => ({
  stateDirectory,
  isHeld: () => held,
  directory: { dev: 2049n, ino: 130n },
  file: () => ({ dev: 2049n, ino: 131n }),
});
const startedAt = new Date('2026-10-26T12:00:00.000Z');

const recordedRun = (
  end: DaemonRunEnd,
  version: LaunchedDaemonRunRecord['version'] = 'daemon-process.v2',
): DaemonRunRecord => {
  const run = {
    boot: { kind: 'known', id: '3aefaee4-d987-42b5-9c93-5f2f9627b829' },
    pid: recordedPid,
    startTimeTicks: '100',
    startedAt: '2026-10-26T12:00:00.000Z',
    end,
  } as const;
  return version === 'daemon-process.v1'
    ? { version, ...run }
    : { version, ...run, place: recordedPlace };
};

const unlaunchedRun = (reason: RecordedStartFailureReason): UnlaunchedDaemonRunRecord => ({
  version: 'daemon-process.v1',
  boot: { kind: 'known', id: '3aefaee4-d987-42b5-9c93-5f2f9627b829' },
  startedAt: '2026-10-26T12:00:00.000Z',
  end: { kind: 'failed_to_start', reason },
});

const recordedStartFailureReasons = startFailureReasons.filter(isRecordedStartFailureReason);

const unrecordedStartFailureReasons = startFailureReasons.filter(
  (reason) => !isRecordedStartFailureReason(reason),
);

describe('daemon run record reader', () => {
  const written = async (record: DaemonRunRecord): Promise<string> => {
    const stateDirectory = await temporaryDirectory();
    await writeFile(
      path.join(stateDirectory, 'daemon-process.json'),
      `${JSON.stringify(record)}\n`,
      { mode: 0o600 },
    );
    return stateDirectory;
  };

  it('reads back what the running process records about itself, which replaces an earlier record', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the start time of a process comes from /proc',
    });
    const stateDirectory = await written(recordedRun({ kind: 'stopped' }));

    recordOwnDaemonRun(heldBy(stateDirectory), startedAt);

    const stat = await readFile('/proc/self/stat', 'utf8');
    const boot = await readFile('/proc/sys/kernel/random/boot_id', 'utf8');
    expect(readDaemonRunRecord(stateDirectory)).toEqual({
      kind: 'present',
      record: {
        version: 'daemon-process.v2',
        boot: { kind: 'known', id: boot.trim() },
        pid: process.pid,
        startTimeTicks: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19],
        startedAt: '2026-10-26T12:00:00.000Z',
        end: { kind: 'started' },
        place: recordedPlace,
      },
    });
  });

  it('is not written by a process that does not hold the lock', async () => {
    const stateDirectory = await temporaryDirectory();

    expect(() => {
      recordOwnDaemonRun(heldBy(stateDirectory, false), startedAt);
    }).toThrow('no longer holds the daemon lock');
    expect(await readdir(stateDirectory)).toEqual([]);
  });

  it('raises a failed write and leaves no staging file beside the record', async () => {
    const stateDirectory = await temporaryDirectory();
    await mkdir(path.join(stateDirectory, 'daemon-process.json'));

    expect(() => {
      recordOwnDaemonRun(heldBy(stateDirectory), startedAt);
    }).toThrow();
    expect(await readdir(stateDirectory)).toEqual(['daemon-process.json']);
  });

  it.each(recordedStartFailureReasons)(
    'reads back a failed start with reason %s with and without a process',
    async (reason) => {
      for (const record of [
        recordedRun({ kind: 'failed_to_start', reason }, 'daemon-process.v1'),
        unlaunchedRun(reason),
      ]) {
        expect(readDaemonRunRecord(await written(record))).toEqual({ kind: 'present', record });
      }
    },
  );

  it('does not read a record that other accounts can write', async () => {
    const stateDirectory = await written(recordedRun({ kind: 'started' }));
    await chmod(path.join(stateDirectory, 'daemon-process.json'), 0o622);

    expect(readDaemonRunRecord(stateDirectory)).toEqual({ kind: 'unreadable' });
  });

  it('treats the start_in_progress and directory_refused reasons, which the launcher answers without recording, as unrecorded', () => {
    expect(unrecordedStartFailureReasons).toEqual(
      matching.arrayContaining(['start_in_progress', 'directory_refused']),
    );
  });

  it('reports no record file as absent', async () => {
    expect(readDaemonRunRecord(await temporaryDirectory())).toEqual({ kind: 'absent' });
  });

  it.each([
    { name: 'non-JSON contents', contents: 'not-json' },
    { name: 'a JSON array', contents: '[]' },
    {
      name: 'the old process-record shape without a boot identity or end',
      contents: JSON.stringify({
        version: 'daemon-process.v1',
        pid: recordedPid,
        startTimeTicks: '100',
        startedAt: '2026-10-26T12:00:00.000Z',
      }),
    },
    {
      name: 'an unknown top-level field',
      contents: JSON.stringify({ ...recordedRun({ kind: 'started' }), path: '/home/ada' }),
    },
    {
      name: 'no place in the version that a daemon writes',
      contents: JSON.stringify({
        ...recordedRun({ kind: 'started' }, 'daemon-process.v1'),
        version: 'daemon-process.v2',
      }),
    },
    {
      name: 'a place that is not two device and file numbers',
      contents: JSON.stringify({
        ...recordedRun({ kind: 'started' }),
        place: { ...recordedPlace, lockFile: '/home/ada' },
      }),
    },
    {
      name: 'an unknown end kind',
      contents: JSON.stringify(recordedRun({ kind: 'started' })).replace('"started"', '"crashed"'),
    },
    {
      name: 'a start failure reason outside the closed set',
      contents: JSON.stringify({
        ...recordedRun({ kind: 'started' }),
        end: { kind: 'failed_to_start', reason: 'EACCES /home/ada/state' },
      }),
    },
    {
      name: 'no process identity and an end other than a failed start',
      contents: JSON.stringify({
        ...unlaunchedRun('socket_in_use'),
        end: { kind: 'started' },
      }),
    },
    {
      name: 'start ticks but no process ID',
      contents: JSON.stringify({
        ...unlaunchedRun('socket_in_use'),
        startTimeTicks: '100',
      }),
    },
    {
      name: 'no process identity and a reason outside the closed set',
      contents: JSON.stringify({
        ...unlaunchedRun('socket_in_use'),
        end: {
          kind: 'failed_to_start',
          reason: 'EADDRINUSE /home/ada/state/ipc',
        },
      }),
    },
    {
      name: 'a boot identity that is not a boot ID',
      contents: JSON.stringify({
        ...recordedRun({ kind: 'started' }),
        boot: { kind: 'known', id: '../../etc/passwd' },
      }),
    },
    {
      name: 'a non-positive process ID',
      contents: JSON.stringify({ ...recordedRun({ kind: 'started' }), pid: 0 }),
    },
    {
      name: 'start ticks that are not digits',
      contents: JSON.stringify({ ...recordedRun({ kind: 'started' }), startTimeTicks: '1e3' }),
    },
    {
      name: 'a start time that is not an ISO timestamp',
      contents: JSON.stringify({ ...recordedRun({ kind: 'started' }), startedAt: 'yesterday' }),
    },
    ...unrecordedStartFailureReasons.flatMap((reason) => [
      {
        name: `a launched record with the ${reason} reason, which the launcher answers without recording`,
        contents: JSON.stringify({
          ...recordedRun({ kind: 'started' }),
          end: { kind: 'failed_to_start', reason },
        }),
      },
      {
        name: `an unlaunched record with the ${reason} reason, which the launcher answers without recording`,
        contents: JSON.stringify({
          ...unlaunchedRun('socket_in_use'),
          end: { kind: 'failed_to_start', reason },
        }),
      },
    ]),
  ])('reports a record with $name as unreadable', async ({ contents }) => {
    const stateDirectory = await temporaryDirectory();
    await writeFile(path.join(stateDirectory, 'daemon-process.json'), contents);

    expect(readDaemonRunRecord(stateDirectory)).toEqual({ kind: 'unreadable' });
  });

  it('reports a FIFO at the record path as unreadable without waiting for a writer to open it', async () => {
    const stateDirectory = await temporaryDirectory();
    const recordPath = path.join(stateDirectory, 'daemon-process.json');
    execFileSync('mkfifo', [recordPath]);
    const writerDelaySeconds = 2;
    const writer = spawn(
      'sh',
      [
        '-c',
        `sleep ${writerDelaySeconds}; printf '%s\\n' "$0" > "$1"`,
        JSON.stringify(recordedRun({ kind: 'started' })),
        recordPath,
      ],
      { stdio: 'ignore' },
    );
    writers.push(writer);
    const startedAt = performance.now();

    const read = readDaemonRunRecord(stateDirectory);

    expect(read).toEqual({ kind: 'unreadable' });
    expect(performance.now() - startedAt).toBeLessThan(writerDelaySeconds * 1000);
  });

  it('reports a well-formed record larger than the size bound as unreadable', async () => {
    const stateDirectory = await temporaryDirectory();
    const record = JSON.stringify(recordedRun({ kind: 'started' }));
    await writeFile(
      path.join(stateDirectory, 'daemon-process.json'),
      `${record}${' '.repeat(daemonRunRecordByteLimit)}`,
    );

    expect(readDaemonRunRecord(stateDirectory)).toEqual({ kind: 'unreadable' });
  });
});

describe('daemon startup failure handoff', () => {
  it.each(daemonStartupFailureReasons)('round-trips the closed reason code %s', (reason) => {
    const frame = daemonStartupFailureFrame(reason);

    expect(frame.byteLength).toBeLessThanOrEqual(daemonStartupFailureByteLimit);
    expect(JSON.parse(frame.toString('utf8'))).toEqual({
      version: 'daemon-startup-failure.v1',
      reason,
    });
    expect(parseDaemonStartupFailure(frame)).toStrictEqual({ kind: 'reason', reason });
  });

  const valid = (reason: unknown, extra: Record<string, unknown> = {}): Buffer =>
    Buffer.from(`${JSON.stringify({ version: 'daemon-startup-failure.v1', reason, ...extra })}\n`);

  it.each([
    { name: 'no bytes', bytes: Buffer.alloc(0) },
    { name: 'a reason outside the closed set', bytes: valid('custody_file_missing_typo') },
    {
      name: 'a message beside the code',
      bytes: valid('unlock_passphrase_rejected', { message: 'x' }),
    },
    {
      name: 'a path beside the code',
      bytes: valid('unlock_passphrase_rejected', { path: '/home/user/.config' }),
    },
    {
      name: 'another version',
      bytes: Buffer.from(
        '{"version":"daemon-startup-failure.v2","reason":"unlock_passphrase_rejected"}\n',
      ),
    },
    {
      name: 'a frame without its newline',
      bytes: Buffer.from(
        '{"version":"daemon-startup-failure.v1","reason":"unlock_passphrase_rejected"}',
      ),
    },
    {
      name: 'two frames',
      bytes: Buffer.concat([
        valid('unlock_passphrase_rejected'),
        valid('unlock_passphrase_rejected'),
      ]),
    },
    {
      name: 'a frame past the size bound',
      bytes: Buffer.concat([
        Buffer.from(' '.repeat(daemonStartupFailureByteLimit)),
        valid('unlock_passphrase_rejected'),
      ]),
    },
    { name: 'malformed JSON', bytes: Buffer.from('{"version":\n') },
    { name: 'a JSON array', bytes: Buffer.from('["unlock_passphrase_rejected"]\n') },
    { name: 'invalid UTF-8', bytes: Buffer.from([0xff, 0xfe, 0x0a]) },
  ])('reads no reason code from $name', ({ bytes }) => {
    expect(parseDaemonStartupFailure(bytes)).toStrictEqual({ kind: 'malformed' });
  });
});

describe('installation custody record', () => {
  it('reads a record that names a mode other than encrypted-file as present with that mode', async () => {
    const configDirectory = await temporaryDirectory();
    await writeFile(
      custodyRecordPath(configDirectory),
      JSON.stringify({ version: 'custody.v1', mode: 'keychain' }),
    );

    expect(readCustodyRecord(configDirectory)).toEqual({ kind: 'present', mode: 'keychain' });
  });

  it('reports no custody record as absent', async () => {
    expect(readCustodyRecord(await temporaryDirectory())).toEqual({ kind: 'absent' });
  });

  it.each([
    { name: 'non-JSON contents', contents: 'encrypted-file' },
    { name: 'a JSON array', contents: '["encrypted-file"]' },
    { name: 'no version', contents: JSON.stringify({ mode: 'encrypted-file' }) },
    {
      name: 'an unknown version',
      contents: JSON.stringify({ version: 'custody.v2', mode: 'encrypted-file' }),
    },
    {
      name: 'an unknown top-level field',
      contents: JSON.stringify({
        version: 'custody.v1',
        mode: 'encrypted-file',
        passphrase: 'not-a-field',
      }),
    },
    {
      name: 'a mode that is not text',
      contents: JSON.stringify({ version: 'custody.v1', mode: 1 }),
    },
    {
      name: 'a mode outside the mode name form',
      contents: JSON.stringify({ version: 'custody.v1', mode: '../../etc/passwd' }),
    },
    {
      name: 'contents larger than the size bound',
      contents: `${JSON.stringify({ version: 'custody.v1', mode: 'encrypted-file' })}${' '.repeat(daemonRunRecordByteLimit)}`,
    },
  ])('reports a custody record with $name as unreadable', async ({ contents }) => {
    const configDirectory = await temporaryDirectory();
    await writeFile(custodyRecordPath(configDirectory), contents);

    expect(readCustodyRecord(configDirectory)).toEqual({ kind: 'unreadable' });
  });

  it('reports a custody record path that is a directory or a FIFO as unreadable', async () => {
    const directoryCase = await temporaryDirectory();
    await mkdir(custodyRecordPath(directoryCase));
    const fifoCase = await temporaryDirectory();
    execFileSync('mkfifo', [custodyRecordPath(fifoCase)]);

    expect(readCustodyRecord(directoryCase)).toEqual({ kind: 'unreadable' });
    expect(readCustodyRecord(fifoCase)).toEqual({ kind: 'unreadable' });
  });
});

const freeLock = { kind: 'free' } as const;
const heldLock = { kind: 'lock-held', path: '/state/occupancy.sqlite' } as const;
const unreadableLock = {
  kind: 'lock-unreadable',
  path: '/state/occupancy.sqlite',
  detail: 'file is not a database',
  fault: 'unusable' as const,
} as const;

describe('daemon run state', () => {
  it('reports a live daemon as running whatever the run record says', () => {
    const restartedHost = {
      bootIdentity: () => ({ kind: 'known', id: '00000000-0000-4000-8000-000000000000' }) as const,
      processStartTime: () => undefined,
    };
    const records: readonly ReadDaemonRunRecord[] = [
      { kind: 'absent' },
      { kind: 'unreadable' },
      { kind: 'present', record: recordedRun({ kind: 'started' }) },
      { kind: 'present', record: recordedRun({ kind: 'stopped' }) },
      { kind: 'present', record: recordedRun({ kind: 'failed_to_start', reason: 'untyped' }) },
    ];

    const states = records.map(
      (record) =>
        publicRunState(
          reportDaemonRun({
            record,
            lock: freeLock,
            place: recordedPlace,
            socketPath: '/state/runtime.sock',
            endpoint: { kind: 'responding' },
            host: restartedHost,
            runtimeLock: () => ({ kind: 'locked' }),
          }),
        ).runState,
    );

    expect(states).toEqual(['running', 'running', 'running', 'running', 'running']);
  });

  it('reports a start that failed before a daemon process existed as failed_to_start, and as not started since a restart under a later boot', () => {
    const record: ReadDaemonRunRecord = {
      kind: 'present',
      record: unlaunchedRun('release_files_missing'),
    };
    const sameBoot = {
      bootIdentity: () =>
        ({
          kind: 'known',
          id: '3aefaee4-d987-42b5-9c93-5f2f9627b829',
        }) as const,
      processStartTime: () => undefined,
    };
    const laterBoot = {
      bootIdentity: () =>
        ({
          kind: 'known',
          id: '00000000-0000-4000-8000-000000000000',
        }) as const,
      processStartTime: () => undefined,
    };

    expect(
      publicRunState(
        reportDaemonRun({
          record,
          lock: freeLock,
          place: recordedPlace,
          socketPath: '/state/runtime.sock',
          endpoint: { kind: 'absent' },
          host: sameBoot,
          runtimeLock: () => ({ kind: 'locked' }),
        }),
      ).runState,
    ).toBe('failed_to_start');
    expect(
      publicRunState(
        reportDaemonRun({
          record,
          lock: freeLock,
          place: recordedPlace,
          socketPath: '/state/runtime.sock',
          endpoint: { kind: 'absent' },
          host: laterBoot,
          runtimeLock: () => ({ kind: 'locked' }),
        }),
      ).runState,
    ).toBe('not_started_since_restart');
  });

  it('names the recorded daemon only while the lock is held, as locked with its marker and as not responding without', () => {
    const runs = {
      bootIdentity: () => ({ kind: 'known', id: '3aefaee4-d987-42b5-9c93-5f2f9627b829' }) as const,
      processStartTime: (pid: number) => (pid === recordedPid ? '100' : undefined),
    };
    const gone = { ...runs, processStartTime: () => undefined };
    const stateOf = (input: {
      readonly host: DaemonRunHost;
      readonly lock: typeof freeLock | typeof heldLock;
      readonly marker: boolean;
      readonly version?: LaunchedDaemonRunRecord['version'];
      readonly place?: typeof recordedPlace;
    }) =>
      publicRunState(
        reportDaemonRun({
          record: { kind: 'present', record: recordedRun({ kind: 'started' }, input.version) },
          lock: input.lock,
          place: input.place ?? recordedPlace,
          socketPath: '/state/runtime.sock',
          endpoint: { kind: 'absent' },
          host: input.host,
          runtimeLock: () => ({ kind: input.marker ? 'locked' : 'not-locked' }),
        }),
      ).runState;

    expect(stateOf({ host: runs, lock: heldLock, marker: true })).toBe('locked');
    expect(stateOf({ host: runs, lock: heldLock, marker: false })).toBe('not_responding');
    expect(stateOf({ host: gone, lock: heldLock, marker: true })).toBe('unknown');
    expect(stateOf({ host: runs, lock: freeLock, marker: true })).toBe('exited_unexpectedly');
    expect(
      stateOf({ host: runs, lock: heldLock, marker: true, version: 'daemon-process.v1' }),
    ).toBe('unknown');
    for (const place of [
      { ...recordedPlace, lockFile: '2049:132' },
      { ...recordedPlace, directory: '2049:132' },
    ]) {
      expect(stateOf({ host: runs, lock: heldLock, marker: true, place })).toBe('unknown');
    }
  });

  it('never takes a held lock as a locked daemon when the run record names no process, whatever an old marker says', () => {
    const stateOf = (record: ReadDaemonRunRecord, locked: boolean) =>
      publicRunState(
        reportDaemonRun({
          record,
          lock: heldLock,
          place: recordedPlace,
          socketPath: '/state/runtime.sock',
          endpoint: { kind: 'absent' },
          host: { bootIdentity: () => ({ kind: 'unknown' }), processStartTime: () => undefined },
          runtimeLock: () => ({ kind: locked ? 'locked' : 'not-locked' }),
        }),
      );

    for (const record of [{ kind: 'absent' }, { kind: 'unreadable' }] as const) {
      for (const locked of [true, false]) {
        expect(stateOf(record, locked)).toEqual({
          runState: 'unknown',
          runStateDetail: matching.stringContaining(heldLock.path),
        });
      }
    }
  });

  it('says that no daemon runs exactly when nothing listens and nobody holds the lock, whatever the record says', () => {
    const records: readonly {
      readonly process: 'there' | 'not-there';
      readonly record: ReadDaemonRunRecord;
      readonly startTime: () => string | undefined;
    }[] = [
      { process: 'not-there', record: { kind: 'absent' }, startTime: () => '100' },
      { process: 'not-there', record: { kind: 'unreadable' }, startTime: () => '100' },
      ...(
        [
          { kind: 'started' },
          { kind: 'stopped' },
          { kind: 'failed_to_start', reason: 'untyped' },
        ] as const
      ).flatMap((end) => {
        const record: ReadDaemonRunRecord = { kind: 'present', record: recordedRun(end) };
        return [
          { process: 'there' as const, record, startTime: (): string => '100' },
          { process: 'not-there' as const, record, startTime: () => '101' },
          { process: 'not-there' as const, record, startTime: (): undefined => undefined },
          {
            process: 'not-there' as const,
            record,
            startTime: (): undefined => {
              throw new Error('the process entry could not be read');
            },
          },
        ];
      }),
    ];
    const endpoints: readonly DaemonEndpointObservation[] = [
      { kind: 'absent' },
      { kind: 'unknown', detail: 'no answer' },
    ];

    const cases = records.flatMap(({ process: found, record, startTime }) =>
      endpoints.flatMap((endpoint) =>
        [freeLock, heldLock, unreadableLock].flatMap((lock) =>
          [true, false].map((marker) => ({
            process: found,
            marker,
            endpoint: endpoint.kind,
            lock: lock.kind,
            kind: reportDaemonRun({
              record,
              lock,
              place: recordedPlace,
              socketPath: '/state/runtime.sock',
              endpoint,
              host: {
                bootIdentity: () => ({ kind: 'known', id: '3aefaee4-d987-42b5-9c93-5f2f9627b829' }),
                processStartTime: startTime,
              },
              runtimeLock: () => ({ kind: marker ? 'locked' : 'not-locked' }),
            }).kind,
          })),
        ),
      ),
    );

    const settled = (one: (typeof cases)[number]): string => {
      if (one.process === 'there' && one.lock === 'lock-held') return 'runs';
      return one.endpoint === 'absent' && one.lock === 'free' ? 'does-not-run' : 'unknown';
    };
    expect(cases).toEqual(cases.map((one) => ({ ...one, kind: settled(one) })));
  });
});

describe('the look for a program that listens on a socket', () => {
  it('finds a program on a user socket, and nothing where nothing listens', async () => {
    const directory = await temporaryDirectory();
    const endpoint = {
      socketPath: path.join(directory, 'runtime.sock'),
      trustRecordPath: path.join(directory, 'trust.json'),
    };

    expect(await observeDaemonListener(endpoint, AbortSignal.timeout(5_000))).toEqual({
      kind: 'absent',
    });
    const observed = await countingSocket(endpoint.socketPath);
    expect(await observeDaemonListener(endpoint, AbortSignal.timeout(5_000))).toEqual({
      kind: 'answers',
    });
    await expect.poll(() => observed.connections).toBe(1);
  });

  it('answers for the service only from the files that the service made', async () => {
    const directory = await temporaryDirectory();
    const endpoint = {
      socketPath: path.join(directory, 'runtime.sock'),
      trustRecordPath: path.join(directory, 'trust.json'),
    };
    const observed = await countingSocket(endpoint.socketPath);
    const account = process.getuid?.() ?? 0;
    const look = (superuser: number) =>
      observeDaemonListener(
        { ...endpoint, system: { serviceDirectory: directory, superuser } },
        AbortSignal.timeout(5_000),
      );

    expect(await look(account + 1)).toMatchObject({ kind: 'unknown' });
    await writeFile(endpoint.trustRecordPath, '{}', { mode: 0o600 });
    expect(await look(account)).toMatchObject({ kind: 'unknown' });
    expect(observed.connections).toBe(0);
    expect(await look(account + 1)).toEqual({ kind: 'answers' });
    await expect.poll(() => observed.connections).toBe(1);
  });

  it('cannot tell whether the service listens when the path to its socket cannot be read', async () => {
    const directory = await temporaryDirectory();
    const loop = path.join(directory, 'loop');
    await symlink('loop', loop);

    expect(
      await observeDaemonListener(
        { socketPath: path.join(loop, 'runtime.sock'), system: { serviceDirectory: directory } },
        AbortSignal.timeout(5_000),
      ),
    ).toEqual({ kind: 'unknown', detail: matching.stringContaining('ELOOP') });
  });
});

describe('the runtime lock marker of a user installation', () => {
  const inDirectory = async (run: (markerPath: string) => Promise<void>): Promise<void> => {
    const root = await mkdtemp(path.join(tmpdir(), 'stendar-user-runtime-locked-'));
    try {
      await run(path.join(root, 'runtime-locked'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  it('counts only a regular file that this account owns and nobody else can write', async () => {
    await inDirectory(async (markerPath) => {
      expect(lookAtOwnRuntimeLock(markerPath)).toEqual({ kind: 'not-locked' });
      await writeFile(markerPath, '{"version":"runtime-lock.v1"}\n', { mode: 0o600 });
      expect(lookAtOwnRuntimeLock(markerPath)).toEqual({ kind: 'locked' });
      await chmod(markerPath, 0o620);
      expect(lookAtOwnRuntimeLock(markerPath)).toEqual({ kind: 'not-locked' });
      await rm(markerPath);
      const elsewhere = `${markerPath}-target`;
      await writeFile(elsewhere, '{"version":"runtime-lock.v1"}\n', { mode: 0o600 });
      await symlink(elsewhere, markerPath);
      expect(lookAtOwnRuntimeLock(markerPath)).toEqual({ kind: 'not-locked' });
    });
  });

  it('sits beside the socket and takes its name from the socket file', () => {
    expect(runtimeLockMarkerPath('/run/stendar/runtime.sock')).toBe('/run/stendar/runtime-locked');
    expect(runtimeLockMarkerPath('/tmp/stendar-1000/0123456789abcdef.sock')).toBe(
      '/tmp/stendar-1000/0123456789abcdef-locked',
    );
  });
});

describe('enrollment admission client', () => {
  const answeredWith = async (reply: unknown) => {
    const directory = await temporaryDirectory();
    const socketPath = path.join(directory, 'admission.sock');
    const server = createServer((socket) => {
      socket.once('data', () => {
        socket.end(`${JSON.stringify(reply)}\n`);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const client = connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    return Effect.runPromise(requestAdmission(client, new Uint8Array(32).fill(1)));
  };
  const version = 'enrollment-admission.v1';

  it('reads the enrolled human ID from an initialized admission', async () => {
    await expect(
      answeredWith({ version, kind: 'initialized', humanId: 'hum_enrolled' }),
    ).resolves.toEqual({ kind: 'initialized', humanId: 'hum_enrolled' });
  });

  it.each([
    ['no human ID', { version, kind: 'initialized' }],
    ['a numeric human ID', { version, kind: 'initialized', humanId: 7 }],
  ])('reports an initialized admission with %s as unexpected', async (_shape, reply) => {
    await expect(answeredWith(reply)).resolves.toEqual({
      kind: 'unavailable',
      detail: 'unexpected admission response',
    });
  });

  it('keeps reading a rejection by its reason', async () => {
    await expect(
      answeredWith({ version, kind: 'rejected', reason: 'attempt-pending' }),
    ).resolves.toEqual({
      kind: 'rejected',
      reason: 'attempt-pending',
    });
  });
});

describe('enrollment client record reader', () => {
  const recordIn = async (contents: string): Promise<string> => {
    const directory = await temporaryDirectory();
    await writeFile(path.join(directory, 'enrollment-receipt.json'), contents);
    return directory;
  };
  const receipt = { kind: 'enrolled', humanId: 'hum_kept', grantId: 'grant_kept' };

  it.each([
    [
      'an unknown version',
      { version: 'enrollment-client.v2', attemptId: 'enr_kept', humanId: 'hum_kept', receipt },
      { attemptId: 'enr_kept', humanId: 'hum_kept', receipt },
    ],
    [
      'an attempt ID that is a number',
      { version: 'enrollment-client.v1', attemptId: 7, humanId: 'hum_kept', receipt },
      { humanId: 'hum_kept', receipt },
    ],
    [
      'an empty attempt ID',
      { version: 'enrollment-client.v1', attemptId: '', humanId: '', receipt },
      { receipt },
    ],
  ])(
    'reports a record with %s as unreadable with the fields that still parse',
    async (_fault, record, fields) => {
      expect(readEnrollmentClient(await recordIn(JSON.stringify(record)))).toEqual({
        kind: 'unreadable',
        fields,
      });
    },
  );

  it.each([
    ['text that is not JSON', '{'],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
  ])('reports %s as unreadable with no fields', async (_shape, contents) => {
    expect(readEnrollmentClient(await recordIn(contents))).toEqual({
      kind: 'unreadable',
      fields: {},
    });
  });

  it('reports a record path that is a directory as unreadable with no fields', async () => {
    const directory = await temporaryDirectory();
    await mkdir(path.join(directory, 'enrollment-receipt.json'));
    expect(readEnrollmentClient(directory)).toEqual({ kind: 'unreadable', fields: {} });
  });
});

describe('system install endpoint owner check', () => {
  const withEndpoint = async (
    run: (paths: {
      readonly serviceDirectory: string;
      readonly socketPath: string;
      readonly trustRecordPath: string;
    }) => Promise<void>,
  ): Promise<void> => {
    const root = await mkdtemp(path.join(tmpdir(), 'stendar-system-endpoint-'));
    const runtimeDirectory = path.join(root, 'run');
    await mkdir(runtimeDirectory, { mode: 0o750 });
    const socketPath = path.join(runtimeDirectory, 'runtime.sock');
    const trustRecordPath = path.join(runtimeDirectory, 'installation-trust.json');
    await writeFile(trustRecordPath, '{}\n', { mode: 0o644 });
    const server: Server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(socketPath, resolve);
    });
    try {
      await run({ serviceDirectory: root, socketPath, trustRecordPath });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await rm(root, { recursive: true, force: true });
    }
  };

  it('accepts a socket, its directory and the trust record that the service account owns', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.getuid?.() !== 0,
      reason:
        'the endpoint check refuses a root-owned service directory, and a root run owns every file it creates',
    });
    await withEndpoint(async (paths) => {
      expect(() => {
        requireSystemEndpointOwner(paths);
      }).not.toThrow();
    });
  });

  it('refuses the endpoint when root owns the service directory', async () => {
    await withEndpoint(async (paths) => {
      expect(() => {
        requireSystemEndpointOwner({ ...paths, serviceDirectory: '/' });
      }).toThrow(SystemEndpointUntrusted);
    });
  });

  it('refuses a socket path that is not a socket', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.getuid?.() !== 0,
      reason:
        'the endpoint check refuses a root-owned service directory, and a root run owns every file it creates',
    });
    await withEndpoint(async (paths) => {
      expect(() => {
        requireSystemEndpointOwner({ ...paths, socketPath: paths.trustRecordPath });
      }).toThrow(SystemEndpointUntrusted);
    });
  });
});

describe('the locked system runtime marker', () => {
  const withMarker = async (
    run: (paths: {
      readonly serviceDirectory: string;
      readonly markerPath: string;
    }) => Promise<void>,
  ): Promise<void> => {
    const root = await mkdtemp(path.join(tmpdir(), 'stendar-runtime-locked-'));
    try {
      await run({ serviceDirectory: root, markerPath: path.join(root, 'runtime-locked') });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  it('reports locked only for a marker file that the service account owns and nobody else can write', async () => {
    await withMarker(async ({ serviceDirectory, markerPath }) => {
      const notSuperuser = -1;
      expect(
        lookAtSystemRuntimeLock({ serviceDirectory, markerPath, superuser: notSuperuser }),
      ).toEqual({ kind: 'not-locked' });
      await writeFile(markerPath, '{"version":"runtime-lock.v1"}\n', { mode: 0o640 });
      expect(
        lookAtSystemRuntimeLock({ serviceDirectory, markerPath, superuser: notSuperuser }),
      ).toEqual({ kind: 'locked' });
      expect(lookAtSystemRuntimeLock({ serviceDirectory: '/', markerPath })).toEqual({
        kind: 'not-locked',
      });
      await chmod(markerPath, 0o646);
      expect(
        lookAtSystemRuntimeLock({ serviceDirectory, markerPath, superuser: notSuperuser }),
      ).toEqual({ kind: 'not-locked' });
    });
  });
});

describe('a runtime lock marker that cannot be looked at', () => {
  it('leaves a held lock named, and says that Stendar cannot tell whether the daemon runs locked', () => {
    const cause = Object.assign(new Error('ELOOP: too many symbolic links'), { code: 'ELOOP' });
    const place = { directory: '1:1', lockFile: '1:2' };
    expect(
      reportDaemonRun({
        place,
        socketPath: '/state/ipc/runtime.sock',
        record: {
          kind: 'present',
          record: {
            version: 'daemon-process.v2',
            boot: { kind: 'known', id: 'a' },
            pid: 41,
            startTimeTicks: '7',
            startedAt: '2026-01-01T00:00:00.000Z',
            end: { kind: 'started' },
            place,
          },
        },
        lock: { kind: 'lock-held', path: '/state/occupancy.sqlite' },
        endpoint: { kind: 'absent' },
        host: { bootIdentity: () => ({ kind: 'known', id: 'a' }), processStartTime: () => '7' },
        runtimeLock: () => ({ kind: 'unreadable', path: '/state/ipc/runtime-locked', cause }),
      }),
    ).toEqual({
      kind: 'runs',
      runState: 'not_responding',
      livenessDetail: 'Stendar cannot tell whether it runs locked (ELOOP: too many symbolic links)',
      bootIdentity: 'known',
    });
  });

  it.each(['the marker', 'the state directory'] as const)(
    'is neither locked nor not locked when the path to %s loops',
    async (broken) => {
      const root = await mkdtemp(path.join(tmpdir(), 'stendar-marker-loop-'));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const loop = path.join(root, 'loop');
      await symlink(loop, loop);
      const unread = path.join(loop, 'entry');
      const answer = {
        kind: 'unreadable',
        path: unread,
        cause: matching.objectContaining({ code: 'ELOOP' }),
      };

      expect(
        lookAtSystemRuntimeLock(
          broken === 'the marker'
            ? { serviceDirectory: root, markerPath: unread, superuser: -1 }
            : { serviceDirectory: unread, markerPath: path.join(root, 'marker'), superuser: -1 },
        ),
      ).toEqual(answer);
      expect(lookAtOwnRuntimeLock(unread)).toEqual(answer);
    },
  );
});

describe('install profile record', () => {
  const scratch = async () => mkdtemp(path.join(tmpdir(), 'stendar-profile-record-'));

  it('reads absent before a write, then the profile and state directory it wrote', async () => {
    const directory = await scratch();
    try {
      expect(readInstallationProfileRecord(directory)).toEqual({ kind: 'absent' });
      writeInstallationProfileRecord(directory, {
        profile: 'agent-computer',
        stateDirectory: '/home/box/stendar/state',
      });

      expect(readInstallationProfileRecord(directory)).toEqual({
        kind: 'recorded',
        profile: 'agent-computer',
        stateDirectory: '/home/box/stendar/state',
      });
      expect((await stat(path.join(directory, 'install-profile.json'))).mode & 0o777).toBe(0o600);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('names the record as unreadable when it is malformed, over the size limit, or not a regular file', async () => {
    const directory = await scratch();
    const record = path.join(directory, 'install-profile.json');
    try {
      for (const text of [
        'not json',
        `{"version":"install-profile.v1","profile":"same-user","stateDirectory":"/${'s'.repeat(5000)}"}`,
      ]) {
        await writeFile(record, text);
        expect(readInstallationProfileRecord(directory)).toEqual({
          kind: 'unreadable',
          path: record,
        });
      }
      await rm(record);
      execFileSync('mkfifo', [record]);
      expect(readInstallationProfileRecord(directory)).toEqual({
        kind: 'unreadable',
        path: record,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('installation holds state', () => {
  it('throws when the state directory cannot be read instead of reporting no state', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'stendar-holds-state-'));
    try {
      const state = path.join(root, 'state');
      await symlink(state, state);

      expect(() => installationHoldsState(state)).toThrow(/ELOOP/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
