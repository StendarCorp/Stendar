import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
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
import { doctorHostRows } from '../../../../interfaces/cli/src/integration/index.ts';
import { makeDoctorPartSources } from '../../src/composition/daemon.js';
import { recordOf } from './composition-harness.js';

const secretText =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';

it('keeps Doctor step secret guidance in the renderer instead of CLI source', () => {
  const cliSource = new URL('../../../../interfaces/cli/src/', import.meta.url);
  const directWriters = readdirSync(cliSource, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith('.ts'))
    .map((file) => join(file.parentPath, file.name))
    .filter((file) => {
      const source = readFileSync(file, 'utf8');
      return source.includes('DOCTOR_SECRET_STEP_TEXT') || source.includes(secretText);
    });

  expect(directWriters).toEqual([]);
});

const unread = (owner: string) => () => Effect.die(new Error(`${owner} is not read here`));

const daemonRows: readonly DoctorCauseRow[] = makeDoctorPartSources({
  systemInstall: false,
  readAgentCardApprovals: unread('agent card approvals'),
  clock: {
    monotonicEpoch: unread('clock'),
    monotonicNow: unread('clock'),
    wallClockNow: unread('clock'),
    withCheckpoint: unread('clock'),
    readCheckpoint: unread('clock'),
  },
  readEnrollmentState: unread('enrollment'),
  activations: [],
  readCurrentConnections: unread('connections'),
  countWaitingConnectionRequests: unread('connection requests'),
  readMessagingChannels: unread('messaging'),
  readRelayStatus: unread('relay'),
}).flatMap((source) => source.rows);

const registeredRows: readonly DoctorCauseRow[] = [...daemonRows, ...doctorHostRows];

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

const troubleshootingPage = readFileSync(
  new URL('../../../../docs/src/content/docs/guides/troubleshooting.md', import.meta.url),
  'utf8',
);

const causeTableHeader = 'Cause|Needs action|Next step|Needs a secret';

interface DocumentedCause {
  readonly cause: string;
  readonly needsAction: string;
  readonly step: string;
  readonly secret: string;
}

const tableCells = (line: string): readonly string[] =>
  line
    .trim()
    .slice(1, -1)
    .split('|')
    .map((cell) => cell.trim());

const documentedCauses = (page: string): readonly DocumentedCause[] => {
  const causes: DocumentedCause[] = [];
  let inCauseTable = false;
  for (const line of page.split('\n')) {
    if (!line.startsWith('|')) {
      inCauseTable = false;
      continue;
    }
    const cells = tableCells(line);
    if (cells.join('|') === causeTableHeader) {
      inCauseTable = true;
      continue;
    }
    if (!inCauseTable || cells.every((cell) => /^:?-+:?$/u.test(cell))) continue;
    const [cause = '', needsAction = '', step = '', secret = ''] = cells;
    causes.push({ cause, needsAction, step, secret });
  }
  return causes;
};

const yesOrNo = (value: boolean): string => (value ? 'Yes' : 'No');

const byCause = (left: DocumentedCause, right: DocumentedCause): number =>
  left.cause.localeCompare(right.cause);

describe('the troubleshooting page', () => {
  it('lists every registered doctor cause once with its needs-action flag, its exact step, and whether the step takes a secret, and lists no other cause', () => {
    const expected = registeredRows.map(
      (row): DocumentedCause => ({
        cause: `\`${row.cause}\``,
        needsAction: yesOrNo(row.needsAction),
        step: row.step?.text ?? 'None',
        secret: yesOrNo(row.step?.secret === true),
      }),
    );
    expect(documentedCauses(troubleshootingPage).toSorted(byCause)).toEqual(
      expected.toSorted(byCause),
    );
  });
});
