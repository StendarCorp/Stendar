import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { selectOwner } from '../src/integration/owner-select.js';
import { streams } from './owned-human-harness.js';

const session = {
  humanId: 'hum_selector',
  sessionId: `hse_${'01'.repeat(16)}`,
  runtimeInstanceId: `instance_${'cd'.repeat(16)}`,
};

const selectWith = async (answer: unknown) => {
  const remembered: string[] = [];
  const captured = streams();
  const exit = await Effect.runPromise(
    selectOwner(
      { stdout: captured.stdout, stderr: captured.stderr },
      {
        session,
        sessionProof: (methodId) => ({ use: { kind: 'method', methodId } }),
        code: '0123456789ABCDEFGHJK',
        rememberOwner: (ownerId) => {
          remembered.push(ownerId);
        },
        ceremony: () => Promise.resolve(answer),
      },
    ),
  );
  return { exit, remembered, ...captured.text() };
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
