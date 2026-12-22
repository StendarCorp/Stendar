import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  enrollmentClientPath,
  readEnrollmentClient,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import { Effect } from 'effect';
import { afterEach, expect, it } from 'vitest';
import { rememberSelectedOwner, type RememberedOwner } from '../src/integration/enrolled-human.js';
import { readOwnerSelectionProofFile, selectOwner } from '../src/integration/owner-select.js';
import {
  OWNER_SELECT_METHOD,
  ownerSelectionPayload,
  ownerSelectionProofDigest,
  type OwnerSelectionSecret,
} from '@stendar/control/identity';
import { streams } from './owned-human-harness.js';
import { matching } from '../../../tests/matchers.js';

const session = {
  humanId: 'hum_selector',
  sessionId: `hse_${'01'.repeat(16)}`,
  runtimeInstanceId: `instance_${'cd'.repeat(16)}`,
};

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const clientConfig = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owner-select-'));
  roots.push(root);
  const configDirectory = path.join(root, 'config');
  return {
    configDirectory,
    endpoint: { trustRecordPath: path.join(configDirectory, 'trust.json') },
  };
};

const selectWith = async (
  answer: unknown,
  saved: RememberedOwner = 'stored',
  secret: OwnerSelectionSecret = {
    kind: 'recovery-code',
    code: '0123456789ABCDEFGHJK',
  },
) => {
  const remembered: string[] = [];
  const sent: unknown[] = [];
  const captured = streams();
  const exit = await Effect.runPromise(
    selectOwner(
      { stdout: captured.stdout, stderr: captured.stderr },
      {
        session,
        sessionProof: (methodId) => ({ use: { kind: 'method', methodId } }),
        secret,
        rememberOwner: (ownerId) => {
          remembered.push(ownerId);
          return saved;
        },
        ceremony: (body) => {
          sent.push(body);
          return Promise.resolve(answer);
        },
      },
    ),
  );
  return { exit, remembered, sent, ...captured.text() };
};

it('stores the selected owner as this client login when the daemon selects the member who logged in', async () => {
  const selected = await selectWith({
    kind: 'selected',
    ownerId: session.humanId,
    ownerAssociationId: `oca_${'ab'.repeat(16)}`,
  });

  expect(selected.exit).toBe(0);
  expect(selected.remembered).toEqual([session.humanId]);
  expect(JSON.parse(selected.out)).toMatchObject({
    kind: 'owner-selected',
    ownerId: session.humanId,
    clientLogin: 'stored',
  });
  expect(selected.err).toBe('');
});

it('reports the recorded owner and exits zero when this client cannot save the owner as its login, with the step that stores it', async () => {
  for (const saved of ['record-unreadable', 'write-failed'] as const) {
    const selected = await selectWith(
      { kind: 'selected', ownerId: session.humanId, ownerAssociationId: `oca_${'ab'.repeat(16)}` },
      saved,
    );

    expect(selected.exit).toBe(0);
    expect(JSON.parse(selected.out)).toMatchObject({
      kind: 'owner-selected',
      ownerId: session.humanId,
      clientLogin: saved,
    });
    expect(selected.err).toContain('The owner is recorded, but this client could not save');
    expect(selected.err).toContain('stendar setup');
  }
});

it('tells a member refused as not the approvals administrator who can select, and where to turn when no route names them', async () => {
  const refused = await selectWith({ kind: 'rejected', reason: 'not-approvals-administrator' });

  expect(refused.exit).toBe(2);
  expect(refused.err).toBe(
    'Only the member who manages approval routes can become the owner. If you know who that is, they run `stendar owner select` themselves. `stendar routes list` names them when a route is set. With no route set, or if you are unsure, run `stendar support-bundle ./support-bundle.json`, which writes that new file, and ask for support.\n',
  );
});

it('sends a member who cannot be selected to direct recovery', async () => {
  const refused = await selectWith({ kind: 'rejected', reason: 'not-eligible' });

  expect(refused.exit).toBe(2);
  expect(refused.err).toContain('so you cannot select yourself');
  expect(refused.err).toContain('Recover the installation directly instead');
});

it('sends a member to direct recovery when the approvals administrator cannot be selected', async () => {
  const refused = await selectWith({
    kind: 'rejected',
    reason: 'approvals-administrator-not-eligible',
  });

  expect(refused.exit).toBe(2);
  expect(refused.err).toBe(
    'The member who manages approval routes cannot become the owner, so nobody can be selected. Recover the installation directly instead, as the Installation owner section of the troubleshooting guide describes.\n',
  );
});

it.each([
  ['no kind', { reason: 'not-eligible' }],
  ['an unknown kind', { kind: 'refused', reason: 'not-eligible' }],
  ['a rejection with no reason', { kind: 'rejected' }],
])('reports an answer with %s as a malformed response, not a refusal', async (_case, answer) => {
  const reported = await selectWith(answer);

  expect(reported.exit).toBe(3);
  expect(reported.err).toBe('malformed runtime response\n');
});

it('stores the selected owner over the earlier login and keeps the rest of the client record', () => {
  const { configDirectory, endpoint } = clientConfig();
  writeEnrollmentClient(configDirectory, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_owner_select',
    humanId: 'hum_earlier',
    receipt: { kind: 'enrolled' },
  });

  expect(rememberSelectedOwner(endpoint, 'hum_selector')).toBe('stored');
  expect(readEnrollmentClient(configDirectory)).toEqual({
    kind: 'present',
    record: {
      version: 'enrollment-client.v1',
      attemptId: 'enr_owner_select',
      humanId: 'hum_selector',
      receipt: { kind: 'enrolled' },
    },
  });
});

it('stores the selected owner when this client has no record yet', () => {
  const { configDirectory, endpoint } = clientConfig();

  expect(rememberSelectedOwner(endpoint, 'hum_selector')).toBe('stored');
  expect(readEnrollmentClient(configDirectory)).toEqual({
    kind: 'present',
    record: { version: 'enrollment-client.v1', humanId: 'hum_selector' },
  });
});

it('leaves an unreadable client record as it is and says the owner was not stored', () => {
  const { configDirectory, endpoint } = clientConfig();
  writeEnrollmentClient(configDirectory, {
    version: 'enrollment-client.v1',
    humanId: 'hum_earlier',
  });
  writeFileSync(enrollmentClientPath(configDirectory), 'not json');

  expect(rememberSelectedOwner(endpoint, 'hum_selector')).toBe('record-unreadable');
  expect(readFileSync(enrollmentClientPath(configDirectory), 'utf8')).toBe('not json');
});

it('says the owner was not stored when writing the client record fails, and leaves the earlier record', () => {
  const { configDirectory, endpoint } = clientConfig();
  writeEnrollmentClient(configDirectory, {
    version: 'enrollment-client.v1',
    humanId: 'hum_earlier',
  });

  expect(
    rememberSelectedOwner(endpoint, 'hum_selector', () => {
      throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
    }),
  ).toBe('write-failed');
  expect(readEnrollmentClient(configDirectory)).toEqual({
    kind: 'present',
    record: { version: 'enrollment-client.v1', humanId: 'hum_earlier' },
  });
});

it('keeps this client login when the daemon refuses or names a member other than the one who logged in', async () => {
  const refused = await selectWith({ kind: 'rejected', reason: 'not-approvals-administrator' });
  const elsewhere = await selectWith({
    kind: 'selected',
    ownerId: 'hum_someone_else',
    ownerAssociationId: `oca_${'ab'.repeat(16)}`,
  });

  expect(refused.exit).toBe(2);
  expect(refused.remembered).toEqual([]);
  expect(refused.err).toContain('Only the member who manages approval routes');
  expect(elsewhere.remembered).toEqual([]);
});

it('sends the selection proof in place of a recovery code, signs over its digest, and never prints it', async () => {
  const proof = 'selection-proof-'.padEnd(43, 'q');
  const selected = await selectWith(
    { kind: 'selected', ownerId: session.humanId, ownerAssociationId: 'opa_1' },
    'stored',
    { kind: 'state-proof', proof },
  );
  expect(selected.exit).toBe(0);
  expect(selected.sent).toEqual([
    {
      method: OWNER_SELECT_METHOD,
      payload: {
        payload: Buffer.from(
          ownerSelectionPayload({
            memberId: session.humanId,
            stateProofDigest: ownerSelectionProofDigest(proof),
          }),
        ).toString('base64url'),
        proof: { methodId: OWNER_SELECT_METHOD },
        stateProof: proof,
      },
    },
  ]);
  expect(`${selected.out}${selected.err}`).not.toContain(proof);
});

it.each([
  ['recovery-codes-exist', '--code-fd'],
  ['wrong-proof', 'Restart the daemon'],
])(
  'explains the %s refusal of a selection proof without printing the proof',
  async (reason, advice) => {
    const proof = 'selection-proof-'.padEnd(43, 'r');
    const refused = await selectWith({ kind: 'rejected', reason }, 'stored', {
      kind: 'state-proof',
      proof,
    });
    expect(refused.exit).toBe(2);
    expect(refused.err).toContain(advice);
    expect(`${refused.out}${refused.err}`).not.toContain(proof);
  },
);

it('reads the selection proof file, and names the next step when it is missing, unreadable to this account, or damaged', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owner-select-proof-'));
  roots.push(root);
  const proofPath = path.join(root, 'owner-selection-proof');
  expect(readOwnerSelectionProofFile(proofPath)).toEqual({
    kind: 'unavailable',
    detail: matching.stringContaining('stendar doctor'),
  });
  writeFileSync(proofPath, 'abc-proof\n', { mode: 0o600 });
  expect(readOwnerSelectionProofFile(proofPath)).toEqual({
    kind: 'read',
    proof: 'abc-proof',
  });
  writeFileSync(proofPath, '\n');
  expect(readOwnerSelectionProofFile(proofPath)).toEqual({
    kind: 'unavailable',
    detail: matching.stringContaining('damaged'),
  });
});
