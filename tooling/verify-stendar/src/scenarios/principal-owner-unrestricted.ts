import { z } from 'zod';

import type { CommandOutput } from '../product-command.js';
import {
  failed,
  parsedJson,
  passed,
  runCliAtTerminal,
  terminalEvidence,
  unparsed,
} from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { parseDescribedOperation } from './credential-revocation.js';
import { ownerViewFailures, ownViewFailures } from './principal-owner-association.js';

export const offerPrompt = 'Offer this association to the agent? Type yes to continue: ';
export const pagePrompt =
  'Press Enter to see more of what the agent could do, or type no to stop: ';
const sameComputer = 'You confirm this offer on this computer.';
const enrolledEvent = 'identity.human.enrolled';
const ownerEstablished = 'identity.owner.established';
const offerCreated = 'identity.owner.association.offer.created';
const offerAccepted = 'identity.owner.association.offer.accepted';
const associationCreated = 'identity.owner.association.created';
const associationUsed = 'identity.owner.association.used';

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
  nextCursor: z.string().nullable().optional(),
});
const offerSchema = z.object({
  offerId: z.string().min(1),
  termsDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  confirmation: z.string(),
  state: z.string(),
  terms: z.object({ credentialId: z.string(), ownerView: z.array(z.string()) }),
});
export const offeredSchema = z.object({ kind: z.literal('offered'), offer: offerSchema });
export const acceptedSchema = z.object({
  kind: z.literal('accepted'),
  associationId: z.string().min(1),
  offerId: z.string().min(1),
});
const rejectedSchema = z.object({
  kind: z.literal('rejected'),
  reason: z.string(),
  retryable: z.boolean(),
});
const offersListedSchema = z.object({
  kind: z.literal('listed'),
  offers: z.array(offerSchema),
  nextAfter: z.object({ createdAt: z.string(), offerId: z.string() }).nullable(),
});
const listedSchema = z.object({
  kind: z.literal('listed'),
  associations: z.array(
    z.object({ associationId: z.string(), credentialId: z.string(), access: z.string() }),
  ),
});

type AuditRecord = z.infer<typeof auditRecordSchema>;

export const commandEvidence = (result: CommandOutput): string =>
  JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr });

export const lastJson = (stdout: string): unknown =>
  JSON.parse(stdout.trim().split('\n').at(-1) ?? '');

export const termsShownBeforeOffer = (
  transcript: string,
  expected: { readonly credentialId: string; readonly operations: readonly string[] },
): string[] => {
  const prompt = transcript.lastIndexOf(offerPrompt);
  if (prompt < 0) return ['the offer prompt was never shown'];
  const shown = transcript.slice(0, prompt);
  return [
    ...(shown.includes('Unrestricted owner association') ? [] : ['the terms had no heading']),
    ...(shown.includes(expected.credentialId) ? [] : ['the terms did not name the credential']),
    ...(shown.includes(sameComputer) ? [] : ['the same-computer confirmation was not disclosed']),
    ...expected.operations
      .filter((operation) => !shown.includes(operation))
      .map((operation) => `the terms did not list ${operation}`),
  ];
};

export const offerAuditFailures = (
  records: readonly AuditRecord[],
  input: {
    readonly associationId: string;
    readonly credentialId: string;
    readonly agentId: string | null;
  },
): string[] => {
  const owners = records.filter((record) => record.eventType === ownerEstablished);
  const ownerId = owners[0]?.actorId ?? null;
  const memberIds = new Set(
    records
      .filter((record) => record.eventType === enrolledEvent)
      .flatMap((record) => (record.actorId === null ? [] : [record.actorId])),
  );
  const named = (eventType: string) =>
    records.filter(
      (record) =>
        record.eventType === eventType && record.subjectCredentialIds.includes(input.credentialId),
    );
  const failures: string[] = [];
  if (owners.length !== 1 || ownerId === null) failures.push('the audit did not hold one owner');
  if (named(offerCreated).length !== 1 || named(offerCreated)[0]?.actorId !== ownerId) {
    failures.push('the offer was not recorded once under the owner');
  }
  const accepted = named(offerAccepted);
  if (
    accepted.length !== 1 ||
    accepted[0]?.actorId === null ||
    accepted[0]?.actorId === undefined ||
    memberIds.has(accepted[0].actorId) ||
    (input.agentId !== null && accepted[0].actorId !== input.agentId)
  ) {
    failures.push('the acceptance was not recorded once under the agent');
  }
  if (named(associationCreated).length !== 1 || named(associationCreated)[0]?.actorId !== ownerId) {
    failures.push('the association was not recorded once under the owner');
  }
  const used = named(associationUsed);
  if (used.length === 0 || used.some((record) => record.actorId !== input.associationId)) {
    failures.push('a read for the owner was not attributed to the association');
  }
  return failures;
};

const invokeAs = async (
  context: ScenarioContext,
  secret: string,
  operationId: string,
  input: unknown,
) => {
  const described = await context.runCliResult(['describe', operationId], `${secret}\n`);
  if (described.status !== 0) return described;
  const operation = parseDescribedOperation(JSON.parse(described.stdout));
  return context.runCliResult(
    [
      'invoke',
      operation.operationId,
      '--input',
      JSON.stringify(input),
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

const invocationOutputSchema = z.object({ result: z.object({ output: z.unknown() }) });

const outputOf = (result: CommandOutput): unknown => {
  const parsed = invocationOutputSchema.safeParse(parsedJson(result.stdout.trim()));
  return parsed.success ? parsed.data.result.output : unparsed;
};

const recordsOf = (result: CommandOutput): readonly AuditRecord[] | undefined =>
  result.status === 0 ? auditPageSchema.parse(outputOf(result)).records : undefined;

export const memberAudit = async (context: ScenarioContext, evidence: string) => {
  const pages: unknown[] = [];
  const records: AuditRecord[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 100; page += 1) {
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
    const parsed = auditPageSchema.parse(JSON.parse(stdout));
    pages.push(parsed);
    records.push(...parsed.records);
    cursor = parsed.nextCursor ?? null;
    if (cursor === null) break;
  }
  context.writeEvidence(evidence, JSON.stringify(pages));
  return records;
};

export const verdictOf = (id: string, failures: readonly string[]): InvariantResult =>
  failures.length === 0 ? passed(id) : failed(id, failures.join(', '));

export const principalOwnerUnrestrictedScenario: ScenarioModule = {
  name: 'principal-owner-unrestricted',
  invariantIds: [
    'owner-unrestricted-terms-confirmed',
    'owner-unrestricted-awaits-acceptance',
    'owner-unrestricted-wrong-terms-refused',
    'owner-unrestricted-owner-view',
    'owner-unrestricted-attribution',
  ],
  prerequisites: ['daemon-and-doctor'],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'pseudo-terminal',
  },
  artifacts: [
    '70-unrestricted-issue.json',
    '71-unrestricted-offer.json',
    '72-unrestricted-inspect.json',
    '73-unrestricted-read-before.json',
    '74-unrestricted-list-before.json',
    '74-unrestricted-offers-waiting.json',
    '75-unrestricted-wrong-digest.json',
    '76-unrestricted-accept.json',
    '76-unrestricted-offers-after-accept.json',
    '76-unrestricted-list-after-accept.json',
    '77-unrestricted-read-after.json',
    '78-unrestricted-member-audit.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const issued = await context.runCliWithOutputDescriptor(
        [
          'credential',
          'issue',
          '--kind',
          'agent',
          '--name',
          'Verifier unrestricted reader',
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
      context.writeEvidence('70-unrestricted-issue.json', commandEvidence(issued));
      const secret = issued.descriptor.trim();
      context.rememberSecret(secret);
      const credentialId = issueSchema.parse(JSON.parse(issued.stdout)).credentialId;

      const offering = await runCliAtTerminal(context, {
        args: ['owner', 'associations', 'add', '--credential', credentialId, '--unrestricted'],
        confirmations: [{ prompt: offerPrompt, input: 'yes' }],
        pagePrompt,
      });
      context.writeEvidence(
        '71-unrestricted-offer.json',
        JSON.stringify(terminalEvidence(offering)),
      );
      const offered =
        offering.status === 0 ? offeredSchema.safeParse(lastJson(offering.stdout)) : null;
      if (offered?.success !== true) {
        return [
          failed('owner-unrestricted-terms-confirmed', 'the owner could not offer the association'),
        ];
      }
      const offer = offered.data.offer;
      const results: InvariantResult[] = [
        verdictOf('owner-unrestricted-terms-confirmed', [
          ...termsShownBeforeOffer(offering.transcript, {
            credentialId,
            operations: offer.terms.ownerView,
          }),
          ...(offer.terms.ownerView.includes('audit.read')
            ? []
            : ['the terms did not include audit.read']),
          ...(offer.confirmation === 'same-computer' && offer.state === 'pending'
            ? []
            : ['the offer was not pending with a same-computer confirmation']),
        ]),
      ];

      const inspected = await invokeAs(
        context,
        secret,
        'identity.owner.association.offer.inspect',
        {},
      );
      context.writeEvidence('72-unrestricted-inspect.json', commandEvidence(inspected));
      const inspectedOffer = offeredSchema.safeParse(outputOf(inspected));
      const before = await invokeAs(context, secret, 'audit.read', { limit: 50 });
      context.writeEvidence('73-unrestricted-read-before.json', commandEvidence(before));
      const beforeRecords = recordsOf(before);
      const listedBefore = await context.runCliResult(
        ['owner', 'associations', 'list', '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('74-unrestricted-list-before.json', commandEvidence(listedBefore));
      const listing = listedSchema.safeParse(
        listedBefore.status === 0 ? lastJson(listedBefore.stdout) : undefined,
      );
      const offersWaiting = await context.runCliResult(
        ['owner', 'associations', 'offers', 'list', '--credential', credentialId, '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('74-unrestricted-offers-waiting.json', commandEvidence(offersWaiting));
      const waiting = offersListedSchema.safeParse(
        offersWaiting.status === 0 ? lastJson(offersWaiting.stdout) : undefined,
      );
      results.push(
        verdictOf('owner-unrestricted-awaits-acceptance', [
          ...(inspectedOffer.success && inspectedOffer.data.offer.termsDigest === offer.termsDigest
            ? []
            : ['the agent could not read the offer it was given']),
          ...(beforeRecords === undefined
            ? ['the credential could not read before accepting']
            : ownViewFailures(beforeRecords, credentialId)),
          ...(listing.success &&
          listing.data.associations.every((entry) => entry.credentialId !== credentialId)
            ? []
            : ['the credential had an association before it accepted']),
          ...(waiting.success &&
          waiting.data.offers.length === 1 &&
          waiting.data.offers[0]?.offerId === offer.offerId &&
          waiting.data.offers[0].state === 'pending'
            ? []
            : ['the owner could not find the waiting offer by its credential']),
        ]),
      );

      const wrong = await invokeAs(context, secret, 'identity.owner.association.offer.accept', {
        offerId: offer.offerId,
        termsDigest: '0'.repeat(64),
      });
      context.writeEvidence('75-unrestricted-wrong-digest.json', commandEvidence(wrong));
      const wrongAnswer = rejectedSchema.safeParse(outputOf(wrong));
      results.push(
        verdictOf(
          'owner-unrestricted-wrong-terms-refused',
          wrongAnswer.success &&
            wrongAnswer.data.reason === 'terms-digest-mismatch' &&
            !wrongAnswer.data.retryable
            ? []
            : ['an acceptance with other terms was not refused as final for those terms'],
        ),
      );

      const accept = await invokeAs(context, secret, 'identity.owner.association.offer.accept', {
        offerId: offer.offerId,
        termsDigest: offer.termsDigest,
      });
      context.writeEvidence('76-unrestricted-accept.json', commandEvidence(accept));
      const accepted = acceptedSchema.safeParse(outputOf(accept));
      const offersAfter = await context.runCliResult(
        ['owner', 'associations', 'offers', 'list', '--credential', credentialId, '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence(
        '76-unrestricted-offers-after-accept.json',
        commandEvidence(offersAfter),
      );
      const waitingAfter = offersListedSchema.safeParse(
        offersAfter.status === 0 ? lastJson(offersAfter.stdout) : undefined,
      );
      const listedAfter = await context.runCliResult(
        ['owner', 'associations', 'list', '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('76-unrestricted-list-after-accept.json', commandEvidence(listedAfter));
      const listingAfter = listedSchema.safeParse(
        listedAfter.status === 0 ? lastJson(listedAfter.stdout) : undefined,
      );
      const after = await invokeAs(context, secret, 'audit.read', { limit: 50 });
      context.writeEvidence('77-unrestricted-read-after.json', commandEvidence(after));
      const afterRecords = recordsOf(after);
      results.push(
        verdictOf('owner-unrestricted-owner-view', [
          ...(accepted.success ? [] : ['the agent could not accept the offer']),
          ...(waitingAfter.success && waitingAfter.data.offers.length === 0
            ? []
            : ['the owner still found a waiting offer for the credential after it was accepted']),
          ...(accepted.success &&
          listingAfter.success &&
          listingAfter.data.associations.filter((entry) => entry.credentialId === credentialId)
            .length === 1 &&
          listingAfter.data.associations.some(
            (entry) =>
              entry.credentialId === credentialId &&
              entry.associationId === accepted.data.associationId &&
              entry.access === 'unrestricted',
          )
            ? []
            : ['the owner could not find the accepted offer as an unrestricted association']),
          ...(afterRecords === undefined
            ? ['the credential could not read after accepting']
            : ownerViewFailures(afterRecords, credentialId)),
        ]),
      );

      const audit = await memberAudit(context, '78-unrestricted-member-audit.json');
      results.push(
        verdictOf(
          'owner-unrestricted-attribution',
          accepted.success
            ? offerAuditFailures(audit, {
                associationId: accepted.data.associationId,
                credentialId,
                agentId: null,
              })
            : ['there was no association to attribute'],
        ),
      );
      return results;
    },
  },
};
