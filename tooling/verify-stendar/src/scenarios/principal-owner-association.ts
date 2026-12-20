import { z } from 'zod';

import { delay } from '../bounded-io.js';
import type { CommandOutput } from '../product-command.js';
import { failed, passed } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { parseDescribedOperation, parseInvocationOutput } from './credential-revocation.js';

const associationUsed = 'identity.owner.association.used';
const enrolledEvent = 'identity.human.enrolled';

const issueSchema = z.object({
  kind: z.literal('credential-issued'),
  credentialId: z.string().min(1),
});
const auditRecordSchema = z.object({
  actorId: z.string().nullable(),
  eventType: z.string(),
  subjectCredentialIds: z.array(z.string()),
});
const auditPageSchema = z.object({
  accepted: z.literal(true),
  records: z.array(auditRecordSchema),
});
const associationSchema = z.object({
  associationId: z.string().min(1),
  credentialId: z.string().min(1),
  state: z.string(),
  effectiveScopes: z.array(z.string()),
  sharedAccess: z.array(z.string()),
  version: z.number().int().positive(),
});
const createdSchema = z.object({ kind: z.literal('created'), association: associationSchema });
const revokedSchema = z.object({ kind: z.literal('revoked'), association: associationSchema });
const listedSchema = z.object({
  kind: z.literal('listed'),
  associations: z.array(associationSchema),
});

type AuditRecord = z.infer<typeof auditRecordSchema>;

const lastJson = (stdout: string): unknown => JSON.parse(stdout.trim().split('\n').at(-1) ?? '');

const commandEvidence = (result: CommandOutput): string =>
  JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr });

// An agent reads the owner's view when it sees a record that names neither its
// own credential nor any credential, such as the member's enrollment.
export const ownerViewFailures = (
  records: readonly AuditRecord[],
  credentialId: string,
): string[] =>
  records.some((record) => record.eventType === enrolledEvent)
    ? []
    : [`credential ${credentialId} did not read the owner's view`];

export const ownViewFailures = (records: readonly AuditRecord[], credentialId: string): string[] =>
  records.every((record) => record.subjectCredentialIds.includes(credentialId))
    ? []
    : [`credential ${credentialId} read a record that is not its own`];

// Each read made for the owner names the association as the actor, never the
// agent or a member, and names the credential it was made with.
export const attributionFailures = (
  records: readonly AuditRecord[],
  input: {
    readonly associationId: string;
    readonly credentialId: string;
    readonly memberIds: readonly string[];
  },
): string[] => {
  const used = records.filter((record) => record.eventType === associationUsed);
  if (used.length === 0) return ['no read for the owner was recorded'];
  return used.every(
    (record) =>
      record.actorId === input.associationId &&
      !input.memberIds.includes(record.actorId) &&
      record.subjectCredentialIds.length === 1 &&
      record.subjectCredentialIds[0] === input.credentialId,
  )
    ? []
    : ['a read for the owner was not attributed to the association alone'];
};

const describe = async (context: ScenarioContext, operationId: string, secret: string) => {
  const result = await context.runCliResult(['describe', operationId], `${secret}\n`);
  if (result.status !== 0) throw new Error(`describe ${operationId} failed`);
  return parseDescribedOperation(JSON.parse(result.stdout));
};

const agentAuditRead = async (context: ScenarioContext, secret: string) => {
  const operation = await describe(context, 'audit.read', secret);
  return context.runCliResult(
    [
      'invoke',
      operation.operationId,
      '--input',
      JSON.stringify({ limit: 50 }),
      '--contract-version',
      String(operation.contractVersion),
      '--input-digest',
      operation.inputDigest,
      '--output-digest',
      operation.outputDigest,
      '--contract-digest',
      operation.contractDigest,
    ],
    `${secret}\n`,
  );
};

const recordsOf = (result: CommandOutput): readonly AuditRecord[] | undefined =>
  result.status === 0
    ? auditPageSchema.parse(parseInvocationOutput(JSON.parse(result.stdout))).records
    : undefined;

const owner = (context: ScenarioContext, args: readonly string[]) =>
  context.runCliResult(
    ['owner', 'associations', ...args, '--automation'],
    `${context.passphrase}\n`,
  );

const issue = async (context: ScenarioContext, name: string, evidence: string) => {
  const issued = await context.runCliWithOutputDescriptor(
    [
      'credential',
      'issue',
      '--kind',
      'agent',
      '--name',
      name,
      '--scope',
      'audit:read',
      '--expires-in',
      '30d',
      '--output-fd',
      '3',
      '--automation',
    ],
    `${context.passphrase}\n`,
  );
  context.writeEvidence(evidence, commandEvidence(issued));
  const secret = issued.descriptor.trim();
  context.rememberSecret(secret);
  return { credentialId: issueSchema.parse(JSON.parse(issued.stdout)).credentialId, secret };
};

const memberPageSchema = auditPageSchema.extend({ nextCursor: z.string().nullable() });
const memberAuditPageLimit = 100;

const memberAudit = async (context: ScenarioContext, evidence: string) => {
  const pages: unknown[] = [];
  const records: AuditRecord[] = [];
  let cursor: string | null = null;
  for (let pageCount = 0; pageCount < memberAuditPageLimit; pageCount += 1) {
    const stdout = await context.runCli(
      [
        'audit',
        'read',
        '--limit',
        '50',
        '--automation',
        ...(cursor === null ? [] : ['--cursor', cursor]),
      ],
      `${context.passphrase}\n`,
    );
    const page = memberPageSchema.parse(JSON.parse(stdout));
    pages.push(page);
    records.push(...page.records);
    cursor = page.nextCursor;
    if (cursor === null) break;
  }
  context.writeEvidence(evidence, JSON.stringify(pages));
  if (cursor !== null) {
    throw new Error(
      `audit read still named a next page after ${String(memberAuditPageLimit)} pages`,
    );
  }
  return records;
};

const waitForLogin = async (context: ScenarioContext) => {
  const deadline = Date.now() + 75_000;
  let last = await context.runCliResult(['status', '--automation'], `${context.passphrase}\n`);
  while (last.status !== 0 && Date.now() < deadline) {
    await delay(1_000, context.signal);
    last = await context.runCliResult(['status', '--automation'], `${context.passphrase}\n`);
  }
  return last;
};

export const principalOwnerAssociationScenario: ScenarioModule = {
  name: 'principal-owner-association',
  invariantIds: [
    'owner-association-limited-view',
    'owner-association-unrelated-credential',
    'owner-association-revocation',
    'owner-association-attribution',
    'owner-association-rotation',
  ],
  prerequisites: ['daemon-and-doctor'],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    '50-association-issue-associated.json',
    '51-association-issue-unrelated.json',
    '52-association-add.json',
    '53-association-associated-read.json',
    '54-association-unrelated-read.json',
    '55-association-revoke.json',
    '56-association-revoked-read.json',
    '57-association-member-audit.json',
    '58-association-rotated-issue.json',
    '59-association-rotated-read.json',
    '60-association-list-after-restart.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const results: InvariantResult[] = [];
      const associated = await issue(
        context,
        'Verifier associated reader',
        '50-association-issue-associated.json',
      );
      const unrelated = await issue(
        context,
        'Verifier unrelated reader',
        '51-association-issue-unrelated.json',
      );
      const expires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const added = await owner(context, [
        'add',
        '--credential',
        associated.credentialId,
        '--scopes',
        'audit:read',
        '--expires',
        expires,
      ]);
      context.writeEvidence('52-association-add.json', commandEvidence(added));
      const created = added.status === 0 ? createdSchema.safeParse(lastJson(added.stdout)) : null;
      if (created?.success !== true) {
        return [
          failed('owner-association-limited-view', 'the owner could not associate the credential'),
        ];
      }
      const association = created.data.association;

      const associatedRead = await agentAuditRead(context, associated.secret);
      context.writeEvidence('53-association-associated-read.json', commandEvidence(associatedRead));
      const associatedRecords = recordsOf(associatedRead);
      const limitedFailures =
        associatedRecords === undefined
          ? ['the associated credential could not read']
          : ownerViewFailures(associatedRecords, associated.credentialId);
      if (!association.sharedAccess.includes('audit.read')) {
        limitedFailures.push('the association does not list audit.read as shared access');
      }
      results.push(
        limitedFailures.length === 0
          ? passed('owner-association-limited-view')
          : failed('owner-association-limited-view', limitedFailures.join(', ')),
      );

      const unrelatedRead = await agentAuditRead(context, unrelated.secret);
      context.writeEvidence('54-association-unrelated-read.json', commandEvidence(unrelatedRead));
      const unrelatedRecords = recordsOf(unrelatedRead);
      const unrelatedFailures =
        unrelatedRecords === undefined
          ? ['the unrelated credential could not read']
          : ownViewFailures(unrelatedRecords, unrelated.credentialId);
      results.push(
        unrelatedFailures.length === 0
          ? passed('owner-association-unrelated-credential')
          : failed('owner-association-unrelated-credential', unrelatedFailures.join(', ')),
      );

      const revoke = await owner(context, ['revoke', '--association', association.associationId]);
      context.writeEvidence('55-association-revoke.json', commandEvidence(revoke));
      const revoked = revoke.status === 0 ? revokedSchema.safeParse(lastJson(revoke.stdout)) : null;
      const retried = await agentAuditRead(context, associated.secret);
      context.writeEvidence('56-association-revoked-read.json', commandEvidence(retried));
      const retriedRecords = recordsOf(retried);
      const revocationFailures = [
        ...(revoked?.success === true && revoked.data.association.state === 'revoked'
          ? []
          : ['the owner could not revoke the association']),
        ...(retriedRecords === undefined
          ? ['the credential could not read its own records after the revocation']
          : ownViewFailures(retriedRecords, associated.credentialId)),
      ];
      results.push(
        revocationFailures.length === 0
          ? passed('owner-association-revocation')
          : failed('owner-association-revocation', revocationFailures.join(', ')),
      );

      const audit = await memberAudit(context, '57-association-member-audit.json');
      const memberIds = audit
        .filter((record) => record.eventType === enrolledEvent)
        .flatMap((record) => (record.actorId === null ? [] : [record.actorId]));
      const attribution = attributionFailures(audit, {
        associationId: association.associationId,
        credentialId: associated.credentialId,
        memberIds,
      });
      results.push(
        attribution.length === 0
          ? passed('owner-association-attribution')
          : failed('owner-association-attribution', attribution.join(', ')),
      );

      const revokedCredential = await context.runCliResult(
        ['credential', 'revoke', associated.credentialId, '--automation'],
        `${context.passphrase}\n`,
      );
      const rotated = await issue(
        context,
        'Verifier associated reader',
        '58-association-rotated-issue.json',
      );
      const rotatedRead = await agentAuditRead(context, rotated.secret);
      context.writeEvidence('59-association-rotated-read.json', commandEvidence(rotatedRead));
      const rotatedRecords = recordsOf(rotatedRead);
      await context.restartDaemon();
      await waitForLogin(context);
      const listed = await owner(context, ['list']);
      context.writeEvidence('60-association-list-after-restart.json', commandEvidence(listed));
      const listing = listed.status === 0 ? listedSchema.safeParse(lastJson(listed.stdout)) : null;
      const rotationFailures = [
        ...(revokedCredential.status === 0
          ? []
          : ['the associated credential could not be revoked']),
        ...(rotatedRecords === undefined
          ? ['the new credential could not read']
          : ownViewFailures(rotatedRecords, rotated.credentialId)),
        ...(listing?.success === true &&
        listing.data.associations.length === 1 &&
        listing.data.associations[0]?.associationId === association.associationId &&
        listing.data.associations[0].state === 'revoked'
          ? []
          : ['the owner could not list the revoked association after the rotation and a restart']),
      ];
      results.push(
        rotationFailures.length === 0
          ? passed('owner-association-rotation')
          : failed('owner-association-rotation', rotationFailures.join(', ')),
      );
      return results;
    },
  },
};
