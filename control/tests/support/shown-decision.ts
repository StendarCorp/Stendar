import { Effect } from 'effect';
import { z } from 'zod';
import { createActionsOwner } from '@stendar/control/actions/assembly';
import {
  ACTION_READ_OPERATION,
  makeActionsOperationComposition,
} from '@stendar/control/actions/operations';
import {
  makeAuditPersistence,
  makeAuditReadOperation,
  makeAuditService,
} from '@stendar/control/audit/assembly';
import { readProposalDecision } from '@stendar/control/authority/proposals/assembly';
import {
  HumanSessionPrincipalContextSchema,
  OperationIdSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  enrolledHuman,
  financialStart,
  type FinancialHarness,
} from './coordination-financial-harness.js';
import { ownerDecidesEveryGrant } from './owner-decision.js';

const unused = () => Effect.die(new Error('reading a decision runs no other program'));

const decidedEvent = 'authority.proposal-decision.decided';

const exportedRecordSchema = z.object({
  eventType: z.string(),
  evidence: z.unknown(),
});

const decidedEvidenceSchema = z.object({
  methodClass: z.string(),
  stendarAttribution: z.object({ actorId: z.string() }),
});

const decidingOwner = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: enrolledHuman,
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-shown-decision',
  sessionId: 'session-shown-decision',
  authenticatedAt: new Date(financialStart).toISOString(),
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const auditServiceOf = (harness: FinancialHarness) =>
  makeAuditService({
    resource: harness.resource,
    persistence: makeAuditPersistence({ resource: harness.resource, access: harness.access }),
  });

export const decisionsInAuditRead = async (
  harness: FinancialHarness,
  principal: VerifiedPrincipalContext,
) => {
  const read = makeAuditReadOperation({
    service: auditServiceOf(harness),
    cursorKey: Buffer.alloc(32, 7),
    now: () => harness.readings.wallClockMilliseconds,
  });
  const page = read.contract.output.parse(await read.handler({ limit: 50 }, principal));
  if (!page.accepted) throw new Error('expected a page of audit records');
  return page.records.filter((record) => record.eventType === decidedEvent);
};

const decisionsInAuditExport = async (harness: FinancialHarness) => {
  const pages: Buffer[] = [];
  await Effect.runPromise(
    auditServiceOf(harness).deriveJsonl({
      scope: decidingOwner.workspaceId,
      write: (bytes) => Effect.sync(() => pages.push(Buffer.from(bytes))),
    }),
  );
  return Buffer.concat(pages)
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => exportedRecordSchema.parse(JSON.parse(line)))
    .filter((record) => record.eventType === decidedEvent)
    .map((record) => decidedEvidenceSchema.parse(record.evidence))
    .map(({ methodClass, stendarAttribution }) => ({
      actorId: stendarAttribution.actorId,
      methodClass,
    }));
};

export const shownAction = async (
  harness: FinancialHarness,
  actionId: string,
  principal: VerifiedPrincipalContext,
): Promise<unknown> => {
  const composition = makeActionsOperationComposition({
    grantAuthorization: ownerDecidesEveryGrant,
    owner: createActionsOwner({ resource: harness.resource, access: harness.access }),
    readDecisionMethod: (id: string) =>
      harness.resource.read((context) =>
        Effect.sync(
          () =>
            readProposalDecision(context, { access: harness.access, actionId: id })?.proof
              .methodClass ?? null,
        ),
      ),
    acceptProposal: unused,
    requestCancellation: unused,
    withdrawProposal: unused,
    restartHold: { read: unused, set: unused },
    now: () => harness.readings.wallClockMilliseconds,
  });
  const read = composition.registry.resolve(OperationIdSchema.parse(ACTION_READ_OPERATION));
  if (read === undefined) throw new Error('the composition has no action read');
  return read.contract.output.parse(await read.handler({ actionId }, principal));
};

export const shownDecision = async (harness: FinancialHarness, actionId: string) => ({
  auditRead: (await decisionsInAuditRead(harness, decidingOwner)).map((record) => ({
    actorId: record.actorId,
    decisionMethod: 'decisionMethod' in record ? record.decisionMethod : 'not shown',
  })),
  auditExport: await decisionsInAuditExport(harness),
  actionsShow: await shownAction(harness, actionId, decidingOwner),
});
