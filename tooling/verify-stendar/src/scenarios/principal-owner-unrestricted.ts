import { isDeepStrictEqual } from 'node:util';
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

const readerName = 'Verifier unrestricted reader';
const readerScope = { name: 'audit:read', operations: ['audit.read'] };
const offerPrompt = 'Offer this association to the agent? Type yes to continue: ';
const pagePrompt = 'Press Enter to see more of what the agent could do, or type no to stop: ';
const sameComputer =
  'You confirm this offer on this computer. The audit records it as a same-computer confirmation, which is weaker than one from a separate device.';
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
const inventorySchema = z.object({
  kind: z.literal('credentials'),
  credentials: z.array(
    z.object({
      id: z.string(),
      principalId: z.string().min(1),
      issuedAt: z.iso.datetime(),
      expiresAt: z.iso.datetime(),
      scopes: z.array(z.string()),
    }),
  ),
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
  terms: z.strictObject({
    revision: z.number().int(),
    ownerId: z.string().min(1),
    ownerAuthorityEpoch: z.number().int().nonnegative(),
    access: z.string(),
    credentialId: z.string(),
    agentId: z.string(),
    agentDisplayName: z.string(),
    credentialIssuedAt: z.string(),
    credentialScopes: z.array(z.string()),
    credentialExpiresAt: z.string(),
    expiresAt: z.string(),
    ownerView: z.array(z.string()),
  }),
});
const offeredSchema = z.object({ kind: z.literal('offered'), offer: offerSchema });
const acceptedSchema = z.object({
  kind: z.literal('accepted'),
  associationId: z.string().min(1),
  offerId: z.string().min(1),
  expiresAt: z.string().nullable(),
});
const rejectedSchema = z.object({
  kind: z.literal('rejected'),
  reason: z.string(),
  retryable: z.boolean(),
});
const offersListedSchema = z.object({
  kind: z.literal('listed'),
  offers: z.array(offerSchema),
  more: z.boolean(),
});
const listedSchema = z.object({
  kind: z.literal('listed'),
  associations: z.array(
    z.object({
      associationId: z.string(),
      credentialId: z.string(),
      agentId: z.string().nullable(),
      access: z.string(),
      state: z.string(),
      effectiveScopes: z.array(z.string()),
      sharedAccess: z.array(z.string()),
      expiresAt: z.string().nullable(),
      effectiveExpiresAt: z.string().nullable(),
    }),
  ),
});

type AuditRecord = z.infer<typeof auditRecordSchema>;

const commandEvidence = (result: CommandOutput): string =>
  JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr });

const lastJson = (stdout: string): unknown => JSON.parse(stdout.trim().split('\n').at(-1) ?? '');

type OfferTerms = z.infer<typeof offerSchema>['terms'];

export const termsShownBeforeOffer = (
  transcript: string,
  expected: Omit<OfferTerms, 'ownerView'> & { readonly operations: readonly string[] },
  terms: OfferTerms,
): string[] => {
  const prompt = transcript.indexOf(offerPrompt);
  if (prompt < 0) return ['the offer prompt was never shown'];
  const shown = transcript.slice(0, prompt).split(/\r?\n/u);
  const { operations, ...details } = expected;
  const fields = [
    'Unrestricted owner association',
    `Agent: ${expected.agentId}`,
    `Agent name: "${expected.agentDisplayName}"`,
    `Credential: ${expected.credentialId}`,
    `Credential issued: ${expected.credentialIssuedAt}`,
    `Credential scopes: ${expected.credentialScopes.join(', ')}`,
    `Credential expires: ${expected.credentialExpiresAt}`,
    `Association ends: ${expected.expiresAt}`,
  ];
  const first = shown.indexOf('The agent could use your owner view in 1 operation:');
  const last = shown.indexOf(
    'It cannot change who owns this installation or make owner decisions for you.',
  );
  return [
    ...fields
      .filter((field) => !shown.includes(field))
      .map((field) => `the terms did not show ${field}`),
    ...(first >= 0 &&
    last > first &&
    isDeepStrictEqual(
      shown.slice(first + 1, last),
      operations.map((id) => `  ${id}`),
    )
      ? []
      : ['the displayed owner view did not match the credential scopes']),
    ...(shown
      .slice(last + 1)
      .join('')
      .trim() === sameComputer
      ? []
      : ['the same-computer confirmation was not disclosed']),
    ...(isDeepStrictEqual(terms, { ...details, ownerView: operations })
      ? []
      : ['the offer did not match the issued credential and requested association']),
  ];
};

export const offerAuditFailures = (
  records: readonly AuditRecord[],
  input: {
    readonly ownerId: string;
    readonly associationId: string;
    readonly credentialId: string;
    readonly agentId: string;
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
  if (ownerId !== input.ownerId)
    failures.push('the offered owner did not match the established owner');
  if (named(offerCreated).length !== 1 || named(offerCreated)[0]?.actorId !== ownerId) {
    failures.push('the offer was not recorded once under the owner');
  }
  const accepted = named(offerAccepted);
  if (
    accepted.length !== 1 ||
    accepted[0]?.actorId === null ||
    accepted[0]?.actorId === undefined ||
    memberIds.has(accepted[0].actorId) ||
    accepted[0].actorId !== input.agentId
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

const memberAudit = async (context: ScenarioContext, evidence: string) => {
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

const verdictOf = (id: string, failures: readonly string[]): InvariantResult =>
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
    '70-unrestricted-inventory.json',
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
          readerName,
          '--scope',
          readerScope.name,
          '--expires-in',
          '7d',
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

      const inventory = await context.runCli(
        ['credential', 'list', '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('70-unrestricted-inventory.json', inventory);
      const matches = inventorySchema
        .parse(lastJson(inventory))
        .credentials.filter((entry) => entry.id === credentialId);
      const credential = matches[0];
      if (
        matches.length !== 1 ||
        credential === undefined ||
        !isDeepStrictEqual(credential.scopes, [readerScope.name])
      ) {
        return [
          failed(
            'owner-unrestricted-terms-confirmed',
            'the inventory did not identify the issued reader',
          ),
        ];
      }
      const expiresAt = new Date(Date.parse(credential.issuedAt) + 30 * 86_400_000).toISOString();
      const offering = await runCliAtTerminal(context, {
        args: [
          'owner',
          'associations',
          'add',
          '--credential',
          credentialId,
          '--unrestricted',
          '--expires',
          expiresAt,
        ],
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
      const expected = {
        revision: 2,
        ownerId: offer.terms.ownerId,
        ownerAuthorityEpoch: offer.terms.ownerAuthorityEpoch,
        access: 'unrestricted',
        credentialId,
        agentId: credential.principalId,
        agentDisplayName: readerName,
        credentialIssuedAt: credential.issuedAt,
        credentialScopes: credential.scopes,
        credentialExpiresAt: credential.expiresAt,
        expiresAt,
      };
      const pending = {
        offerId: offer.offerId,
        termsDigest: offer.termsDigest,
        confirmation: 'same-computer',
        state: 'pending',
        terms: { ...expected, ownerView: readerScope.operations },
      };
      const results: InvariantResult[] = [
        verdictOf('owner-unrestricted-terms-confirmed', [
          ...termsShownBeforeOffer(
            offering.transcript,
            { ...expected, operations: readerScope.operations },
            offer.terms,
          ),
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
          ...(inspected.status === 0 &&
          inspectedOffer.success &&
          isDeepStrictEqual(inspectedOffer.data.offer, pending)
            ? []
            : ['the inspected offer did not match the pending offer and expected terms']),
          ...(beforeRecords === undefined
            ? ['the credential could not read before accepting']
            : ownViewFailures(beforeRecords, credentialId)),
          ...(listing.success &&
          listing.data.associations.every((entry) => entry.credentialId !== credentialId)
            ? []
            : ['the credential had an association before it accepted']),
          ...(waiting.success &&
          !waiting.data.more &&
          isDeepStrictEqual(waiting.data.offers, [pending])
            ? []
            : ['the owner did not list exactly the pending offer with the expected terms']),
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
      const accepted = acceptedSchema.safeParse(accept.status === 0 ? outputOf(accept) : undefined);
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
          ...(waitingAfter.success &&
          !waitingAfter.data.more &&
          waitingAfter.data.offers.length === 0
            ? []
            : ['the owner could not confirm that no waiting offers remained after acceptance']),
          ...(accepted.success &&
          accepted.data.offerId === offer.offerId &&
          accepted.data.expiresAt === expiresAt &&
          listingAfter.success &&
          isDeepStrictEqual(
            listingAfter.data.associations.filter((entry) => entry.credentialId === credentialId),
            [
              {
                associationId: accepted.data.associationId,
                credentialId,
                agentId: credential.principalId,
                access: 'unrestricted',
                state: 'active',
                effectiveScopes: credential.scopes,
                sharedAccess: readerScope.operations,
                expiresAt,
                effectiveExpiresAt: credential.expiresAt,
              },
            ],
          )
            ? []
            : ['the accepted association did not match the credential, access and expiry']),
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
                ownerId: offer.terms.ownerId,
                associationId: accepted.data.associationId,
                credentialId,
                agentId: credential.principalId,
              })
            : ['there was no association to attribute'],
        ),
      );
      return results;
    },
  },
};
