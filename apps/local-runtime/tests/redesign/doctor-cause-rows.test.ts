import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type VerifiedPrincipalContext,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import type { DoctorCauseRow } from '@stendar/control/doctor';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';
import publishedCauses from '../../../../docs/src/generated/doctor-causes.json' with { type: 'json' };
import { doctorHostRows } from '../../../../interfaces/cli/src/integration/index.ts';
import {
  daemonRows,
  doctorReference,
  registeredRows,
} from '../../../../scripts/open-source/update-doctor-reference.ts';
import { recordOf } from './composition-harness.js';

const secretText =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';

const humanPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-10-30T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const agentHoldingEveryRowScope = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: [
    ...new Set(
      registeredRows.flatMap((row) => (row.agent.kind === 'scope' ? [row.agent.scope] : [])),
    ),
  ],
});

const renderedPart = async (row: DoctorCauseRow, principal: VerifiedPrincipalContext) => {
  const registry = makeOperationRegistry([
    makeDoctorReadOperation({
      sources: [
        {
          rows: [row],
          read: async () => [
            {
              cause: row.cause,
              state: 'observed',
              subjectId: 'subject-a',
              subjectLabel: 'label-a',
              count: 1,
              ageSeconds: 1,
            },
          ],
        },
      ],
    }),
  ] as readonly OperationDefinition[]);
  const operation = registry.snapshot.operations[0];
  if (operation === undefined) throw new Error('doctor.read is not registered');
  const result = await Effect.runPromise(
    makeOperationDispatcher({
      disclosureProfiles: { 'doctor.read.view': (output) => output },
      registry,
    }).dispatch({
      input: {},
      operation: OperationReferenceSchema.parse({
        contractDigest: operation.contractDigest,
        contractVersion: operation.contractVersion,
        inputDigest: operation.inputDigest,
        kind: 'operation-reference',
        operationId: operation.operationId,
        outputDigest: operation.outputDigest,
        revision: 'operation-reference.v1',
      }),
      principal,
      trace: TraceCorrelationSchema.parse({
        kind: 'trace-correlation',
        requestId: `request_${row.cause}`,
        revision: 'trace-correlation.v1',
        traceId: `trace_${row.cause}`,
      }),
    }),
  );
  const parts = recordOf(recordOf(result)?.output)?.parts;
  if (!Array.isArray(parts)) throw new Error(`${row.cause} rendered ${JSON.stringify(result)}`);
  return parts.map((part) => recordOf(part) ?? {})[0];
};

describe('registered doctor cause rows', () => {
  it('end every step that takes a secret with the fixed secret text and never show an agent a step that reverses a deliberate state, for the daemon rows and the CLI host rows', async () => {
    expect(daemonRows.length).toBeGreaterThan(0);
    expect(doctorHostRows.length).toBeGreaterThan(0);
    for (const row of registeredRows) {
      const human = await renderedPart(row, humanPrincipal);
      const agent =
        row.agent.kind === 'none' ? undefined : await renderedPart(row, agentHoldingEveryRowScope);
      if (row.step?.secret === true) {
        expect(String(human?.step).endsWith(`. ${secretText}`), row.cause).toBe(true);
        if (agent !== undefined && !row.step.reverses) {
          expect(String(agent.step).endsWith(`. ${secretText}`), row.cause).toBe(true);
        }
      }
      if (row.step?.reverses === true && agent !== undefined) {
        expect(Object.hasOwn(agent, 'step'), row.cause).toBe(false);
      }
    }
  });
});

describe('the troubleshooting reference data', () => {
  it('publishes the current rows from each registered daemon and CLI Doctor source', () => {
    expect(
      publishedCauses,
      'Run pnpm --filter @stendar/docs references:doctor after building the CLI workspace dependencies.',
    ).toEqual(doctorReference);
  });
});
