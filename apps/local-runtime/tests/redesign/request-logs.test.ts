import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  decideControlChange,
  invokeOperation,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  type DaemonEndpoints,
} from './composition-harness.js';
import {
  M3_AGENT_SCOPES,
  issueAgent,
  planAndPropose,
  type Human,
} from './exchange-lifecycle-flow.js';
import { recordingVenue } from './exchange-lifecycle-venue.js';

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(cleanupCompositionHarness);

const globalScope = { kind: 'global' };

const request = (
  daemon: DaemonEndpoints,
  human: Human,
  operation: string,
  input: object,
  key: string,
) =>
  invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    operation,
    { idempotencyKey: key, callerRequestId: key, ...input },
    key,
    { idempotencyKey: key, requestId: key },
  );

const requests = [
  {
    what: 'a list of credentials with one that cannot be read',
    damage: "UPDATE stendar_identity_credentials SET scopes_json = 'damaged'",
    ask: (daemon: DaemonEndpoints, human: Human, key: string) =>
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'identity.credentials.list',
        {},
        key,
      ),
    answered: 'credentials',
    line: () => ({
      msg: 'a credential cannot be read, so it allows nothing',
      context: { error: 'SyntaxError' },
    }),
    lines: 1,
  },
  {
    what: 'a stop that cannot cancel an action',
    damage:
      "CREATE TRIGGER no_cancelling BEFORE UPDATE ON stendar_actions_records WHEN NEW.state = 'cancelled' BEGIN SELECT RAISE(ABORT, 'no'); END",
    ask: (daemon: DaemonEndpoints, human: Human, key: string) =>
      request(daemon, human, 'authority.emergency.stop', { scope: globalScope }, key),
    answered: 'stopped',
    line: (actionId: string) => ({
      msg: 'stopped work was not cancelled; it never starts',
      context: { actionId, error: 'StorageTransactionError' },
    }),
    lines: 2,
  },
];

describe('what a request to the composed daemon logs', () => {
  it.each(requests)(
    'reaches the log of the daemon and nothing else: $what',
    async ({ damage, ask, answered, line, lines }) => {
      const printed = (['log', 'info', 'warn', 'error'] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => undefined),
      );
      const layout = temporaryLayout();
      const daemon = await startInProcessDaemon({ layout, ...recordingVenue([]) });
      const human = await authenticateHuman(daemon, 'global');
      const granted = await request(
        daemon,
        human,
        'authority.control-change.create',
        {
          proposal: {
            kind: 'grant_emergency_authority',
            capability: 'stop',
            scope: globalScope,
          },
        },
        'grant',
      );
      await decideControlChange(daemon, human, granted, 'accepted', 'grant');
      const { credentialSecret } = await issueAgent(daemon, human, 'agent', M3_AGENT_SCOPES);
      const { actionId } = await planAndPropose(daemon, credentialSecret, 'waiting');
      const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
        fileMustExist: true,
        timeout: 5_000,
      });
      database.exec(damage);
      database.close();

      for (const key of ['first', 'second']) {
        const answer = await ask(daemon, human, key);
        expect(recordOf(recordOf(answer)?.output)?.kind).toBe(answered);
      }

      const logged = daemon.logLines().map((written): unknown => JSON.parse(written));
      const expected = line(actionId);
      expect(logged.filter((entry) => recordOf(entry)?.msg === expected.msg)).toMatchObject(
        Array.from({ length: lines }, () => expected),
      );
      expect(printed.flatMap(({ mock }) => mock.calls)).toEqual([]);
      await daemon.stop();
    },
    60_000,
  );
});
