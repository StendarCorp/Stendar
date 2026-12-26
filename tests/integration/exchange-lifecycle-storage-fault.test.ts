import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  auditEventTypes,
  delayedResponseVenueConfiguration,
  invokeOperation,
  invokeSecret,
  listAgentGrants,
  loginHuman,
  outputOf,
  planBuy,
  proposeBuy,
  readVenueRecord,
  recordOf,
  removeTemporaryLayouts,
  repositoryRoot,
  startFaultCase,
  stopDaemon,
  textField,
  waitForAction,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';
import { childRunning } from '@stendar/control/resources/process-signal';
import { lookUntil } from '../../tooling/verify-stendar/src/wait.ts';

const testTimeoutMilliseconds = 180_000;
const venuePollMilliseconds = 100;
const venueWaitMilliseconds = 20_000;
const lockPreconditionMilliseconds = 5000;
const lockHoldMilliseconds = 11_500;
const lockBusyTimeoutMilliseconds = 5000;

interface LockChild {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly locked: Promise<void>;
  readonly read: () => Promise<Readonly<Record<string, unknown>> | undefined>;
}

const lockScript = [
  "import Database from 'better-sqlite3';",
  'const [databasePath, actionId] = process.argv.slice(1);',
  'const database = new Database(databasePath);',
  `database.pragma('busy_timeout = ${lockBusyTimeoutMilliseconds}');`,
  "database.exec('BEGIN IMMEDIATE');",
  "process.stdout.write('locked\\n');",
  `await new Promise((resolve) => setTimeout(resolve, ${lockHoldMilliseconds}));`,
  "const state = database.prepare('SELECT state FROM stendar_actions_records WHERE id = ?').get(actionId)?.state ?? null;",
  "const evidenceCount = database.prepare('SELECT COUNT(*) AS count FROM stendar_actions_outcome_evidence WHERE attempt_id IN (SELECT id FROM stendar_actions_attempts WHERE action_id = ?)').get(actionId).count;",
  'const reservedNotionals = database.prepare("SELECT notional FROM stendar_authority_reservations WHERE action_id = ? AND status = \'active\' ORDER BY id").all(actionId).map((row) => row.notional);',
  "database.exec('ROLLBACK');",
  'database.close();',
  'process.stdout.write(`${JSON.stringify({ state, evidenceCount, reservedNotionals })}\\n`);',
].join('\n');

const spawnLockChild = (input: {
  readonly stateDirectory: string;
  readonly actionId: string;
}): LockChild => {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      lockScript,
      path.join(input.stateDirectory, 'product.sqlite'),
      input.actionId,
    ],
    {
      cwd: path.join(repositoryRoot, 'apps/local-runtime'),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const pid = child.pid;
  if (pid === undefined) throw new Error('the lock child did not spawn');
  let stdout = '';
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', resolve);
  });
  const locked = new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.startsWith('locked\n')) resolve();
    });
    void exited.then(() => {
      reject(new Error(`the lock child exited before locking\n${stderr}`));
    });
  });
  const read = async () => {
    const code = await exited;
    const lines = stdout.trim().split('\n');
    if (code !== 0 || lines.length !== 2) {
      throw new Error(`the lock child exited ${String(code)} with ${stdout}\n${stderr}`);
    }
    return recordOf(JSON.parse(lines[1] ?? ''));
  };
  return { child, pid, locked, read };
};

const waitForSubmitRequest = async (daemon: VerificationDaemon, actionId: string) => {
  const submitted = await lookUntil(
    async () =>
      (await readVenueRecord(daemon)).requests.some(
        (request) => request.kind === 'submit' && request.correlationId === actionId,
      ),
    (seen) => seen,
    { within: venueWaitMilliseconds, pause: venuePollMilliseconds },
  );
  if (!submitted) throw new Error(`the venue never recorded a submit request for ${actionId}`);
  return Date.now();
};

const attemptKinds = (action: Readonly<Record<string, unknown>>) =>
  (Array.isArray(action.attempts) ? action.attempts : []).map((attempt) => recordOf(attempt)?.kind);

describe('the verification daemon survives a local write failure after the venue accepts an order', () => {
  const startedDaemons: VerificationDaemon[] = [];
  const lockChildren: LockChild[] = [];

  afterEach(async () => {
    for (const lock of lockChildren.splice(0)) {
      if (childRunning(lock.child)) lock.child.kill('SIGKILL');
    }
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'a locked outcome commit leaves the attempt durable with no outcome and its worst case reserved, then reconciliation commits the outcome once from the single venue submission and the daemon stays healthy',
    async () => {
      const faultCase = await startFaultCase(delayedResponseVenueConfiguration());
      const { daemon, secret } = faultCase;
      startedDaemons.push(daemon);
      const actionId = textField(
        (await proposeBuy({ daemon, secret, quantity: '10', limitPrice: '1' })).action,
        'id',
      );

      const submitObservedAt = await waitForSubmitRequest(daemon, actionId);
      const lock = spawnLockChild({ stateDirectory: daemon.stateDirectory, actionId });
      lockChildren.push(lock);
      await lock.locked;
      const lockDelay = Date.now() - submitObservedAt;
      if (lockDelay >= lockPreconditionMilliseconds) {
        throw new Error(
          `the lock precondition did not hold: the lock was taken ${lockDelay} milliseconds after the submit request, not within ${lockPreconditionMilliseconds}`,
        );
      }
      expect(await lock.read()).toEqual({
        state: 'executing',
        evidenceCount: 0,
        reservedNotionals: ['10.04'],
      });
      const fresh = await loginHuman(daemon, faultCase.human.humanId);

      const action = await waitForAction({ daemon, secret, actionId, states: ['succeeded'] });
      expect(action).toMatchObject({ financialResult: { filledQuantity: '10' } });
      expect(attemptKinds(action)).toEqual(['submission']);
      expect(
        (await auditEventTypes({ daemon, human: fresh })).filter(
          (eventType) => eventType === 'action.outcome.recorded',
        ),
      ).toHaveLength(1);
      const venueRecord = await readVenueRecord(daemon);
      expect(
        venueRecord.requests
          .filter((request) => request.kind === 'submit')
          .map((request) => request.correlationId),
      ).toEqual([actionId]);
      expect(venueRecord.orders).toHaveLength(1);
      expect(
        (await listAgentGrants(faultCase)).map((grant) => ({
          remaining: recordOf(recordOf(grant.remaining)?.notional)?.amount,
          reservations: grant.reservations,
        })),
      ).toEqual([{ remaining: '89.99', reservations: [] }]);
      expect(
        outputOf(
          await invokeOperation(
            daemon,
            fresh.privateKey,
            fresh.session,
            'audit.verify',
            {},
            'storage-fault-audit-verify',
          ),
        ),
      ).toMatchObject({ kind: 'verified' });

      expect({ exitCode: daemon.child.exitCode, signalCode: daemon.child.signalCode }).toEqual({
        exitCode: null,
        signalCode: null,
      });
      const laterPlan = await planBuy({ daemon, secret, quantity: '1', limitPrice: '1' });
      expect(laterPlan).toMatchObject({ kind: 'planned' });
      expect(
        outputOf(await invokeSecret(daemon, secret, 'action.read', { actionId })),
      ).toMatchObject({ action: { id: actionId, state: 'succeeded' } });
    },
    testTimeoutMilliseconds,
  );
});
