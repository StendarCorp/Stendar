import { z } from 'zod';

import {
  agentPrincipalId,
  createAgentSession,
  freshIdentity,
  issueAgent,
  runHuman,
} from '../financial-support.js';
import { failed, runCliAtTerminal, terminalEvidence } from '../scenario-support.js';
import type { InvariantResult, ScenarioModule } from '../types.js';
import {
  acceptedSchema,
  commandEvidence,
  lastJson,
  memberAudit,
  offeredSchema,
  offerPrompt,
  pagePrompt,
  verdictOf,
} from './principal-owner-unrestricted.js';

const confirmPrompt = 'Run this as your own decision? Type yes to continue: ';
const capOperation = 'authority.card-approval-cap.set';
const resumeOperation = 'authority.emergency.resume';
const decidedEvent = 'identity.owner.association.decided';
const askedEvent = 'identity.owner.confirmation.requested';
const confirmedEvent = 'identity.owner.confirmation.confirmed';
const ownerEstablished = 'identity.owner.established';

const capReadSchema = z.object({
  kind: z.literal('cap'),
  setting: z.object({ version: z.number().int().nonnegative() }).loose(),
});
const capSetSchema = z.object({
  kind: z.literal('set'),
  setting: z.object({ kind: z.literal('set'), cap: z.object({ kind: z.literal('unbounded') }) }),
});
const capShownSchema = z.object({
  kind: z.literal('cap'),
  setting: z.object({ kind: z.literal('set'), cap: z.object({ kind: z.literal('unbounded') }) }),
});
const askSchema = z.object({
  result: z.object({
    kind: z.literal('invocation-rejected'),
    code: z.literal('OWNER_CONFIRMATION_REQUIRED'),
    nextActions: z
      .array(z.object({ record: z.object({ recordId: z.string().regex(/^oco_[0-9a-f]{32}$/u) }) }))
      .min(1),
  }),
});
const confirmationsSchema = z.object({
  kind: z.literal('listed'),
  confirmations: z.array(z.object({ confirmationId: z.string(), operationId: z.string() }).loose()),
});
const confirmedSchema = z.object({
  kind: z.literal('confirmed'),
  invocation: z.object({ kind: z.literal('succeeded'), resultKind: z.literal('resumed') }),
});
const notWaitingSchema = z.object({ result: z.object({ kind: z.literal('not-waiting') }) });
const emergencyListSchema = z.object({
  kind: z.literal('emergency'),
  restrictions: z.array(z.object({ scopeKey: z.string() }).loose()),
});

type Stops =
  | { readonly kind: 'listed'; readonly scopeKeys: readonly string[] }
  | { readonly kind: 'unreadable' };

const stopsOf = (output: unknown): Stops => {
  const parsed = emergencyListSchema.safeParse(output);
  return parsed.success
    ? { kind: 'listed', scopeKeys: parsed.data.restrictions.map((entry) => entry.scopeKey) }
    : { kind: 'unreadable' };
};

type Ask =
  | { readonly kind: 'asked'; readonly confirmationId: string }
  | { readonly kind: 'not-asked' };

const askOf = (stdout: string): Ask => {
  const parsed = askSchema.safeParse(lastJson(stdout));
  if (!parsed.success) return { kind: 'not-asked' };
  const [first] = parsed.data.result.nextActions;
  return first === undefined
    ? { kind: 'not-asked' }
    : { kind: 'asked', confirmationId: first.record.recordId };
};

const capSetFailures = async (
  context: Parameters<NonNullable<ScenarioModule['phases']['mutation']>>[0],
  session: ReturnType<typeof createAgentSession>,
): Promise<string[]> => {
  const read = capReadSchema.safeParse(
    (await session.invoke('authority.card-approval-cap.read', {})).output,
  );
  if (!read.success) return ['the agent could not read the card approval cap'];
  const capSet = await session.invoke(capOperation, {
    cap: { kind: 'unbounded' },
    expectedVersion: read.data.setting.version,
  });
  context.writeEvidence('82-decisions-cap-set.json', commandEvidence(capSet.result));
  return capSetSchema.safeParse(capSet.output).success
    ? []
    : ['the agent could not set the card approval cap as the owner decision'];
};

export const decisionsShownBeforeOffer = (transcript: string): string[] => {
  const prompt = transcript.lastIndexOf(offerPrompt);
  if (prompt < 0) return ['the offer prompt was never shown'];
  const shown = transcript.slice(0, prompt);
  return [
    ...(shown.includes(`  ${capOperation}, and asks you if it gives more authority`)
      ? []
      : [
          `the terms did not list ${capOperation} as a decision that asks only when it gives a linked credential more authority`,
        ]),
    ...(shown.includes(`  ${resumeOperation}, and asks you each time`)
      ? []
      : [`the terms did not say that ${resumeOperation} asks the owner each time`]),
  ];
};

export const principalOwnerDecisionsScenario: ScenarioModule = {
  name: 'principal-owner-decisions',
  invariantIds: [
    'owner-decisions-shown-in-offer',
    'owner-decision-through-association',
    'owner-confirms-agent-resume',
    'owner-decisions-attribution',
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
    '80-decisions-offer.json',
    '81-decisions-accept.json',
    '82-decisions-cap-set.json',
    '83-decisions-cap-shown.json',
    '84-decisions-stop.json',
    '85-decisions-agent-resume.json',
    '86-decisions-waiting.json',
    '87-decisions-confirm.json',
    '88-decisions-after-confirm.json',
    '89-decisions-member-audit.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const agent = await issueAgent(context, 'Verifier deciding agent', [
        'approvals:set-card-cap',
        'emergency:request-resume',
      ]);
      const session = createAgentSession(context, agent.secret);
      const principalId = await agentPrincipalId(session);
      const scopeKey = `self:agent:${principalId}`;

      const offering = await runCliAtTerminal(context, {
        args: [
          'owner',
          'associations',
          'add',
          '--credential',
          agent.credentialId,
          '--unrestricted',
        ],
        confirmations: [{ prompt: offerPrompt, input: 'yes' }],
        pagePrompt,
      });
      context.writeEvidence('80-decisions-offer.json', JSON.stringify(terminalEvidence(offering)));
      const offered =
        offering.status === 0 ? offeredSchema.safeParse(lastJson(offering.stdout)) : null;
      if (offered?.success !== true) {
        return [
          failed('owner-decisions-shown-in-offer', 'the owner could not offer the association'),
        ];
      }
      const results: InvariantResult[] = [
        verdictOf('owner-decisions-shown-in-offer', decisionsShownBeforeOffer(offering.transcript)),
      ];
      const accept = await session.invoke('identity.owner.association.offer.accept', {
        offerId: offered.data.offer.offerId,
        termsDigest: offered.data.offer.termsDigest,
      });
      context.writeEvidence('81-decisions-accept.json', commandEvidence(accept.result));
      const accepted = acceptedSchema.safeParse(accept.output);

      const capFailures = await capSetFailures(context, session);
      const capShown = await runHuman(context, ['approval-settings', 'card-cap', 'show']);
      context.writeEvidence('83-decisions-cap-shown.json', commandEvidence(capShown.result));
      results.push(
        verdictOf('owner-decision-through-association', [
          ...(accepted.success ? [] : ['the agent could not accept the offer']),
          ...capFailures,
          ...(capShownSchema.safeParse(capShown.output).success
            ? []
            : ['the owner did not see the unbounded cap the agent set']),
        ]),
      );

      const stopping = [
        await runHuman(context, [
          'emergency',
          'authority',
          '--capability',
          'stop',
          '--scope',
          scopeKey,
        ]),
        await runHuman(context, [
          'emergency',
          'authority',
          '--capability',
          'resume',
          '--scope',
          scopeKey,
        ]),
        await runHuman(context, ['emergency', 'stop', '--scope', scopeKey]),
      ];
      context.writeEvidence(
        '84-decisions-stop.json',
        JSON.stringify(
          stopping.map(({ result }) => ({
            status: result.status,
            stdout: result.stdout,
            stderr: result.stderr,
          })),
        ),
      );
      const identity = freshIdentity('decisions-agent-resume');
      const resume = await session.invoke(
        resumeOperation,
        {
          idempotencyKey: identity.idempotencyKey,
          callerRequestId: identity.requestId,
          scope: { kind: 'self', principalKind: 'agent', principalId },
        },
        identity,
      );
      context.writeEvidence('85-decisions-agent-resume.json', commandEvidence(resume.result));
      const ask = askOf(resume.result.stdout);
      const stoppedAfterAsk = stopsOf((await runHuman(context, ['emergency', 'list'])).output);
      const waiting = await runHuman(context, ['owner', 'confirmations', 'list']);
      context.writeEvidence('86-decisions-waiting.json', commandEvidence(waiting.result));
      const listed = confirmationsSchema.safeParse(waiting.output);

      const confirming =
        ask.kind === 'not-asked'
          ? undefined
          : await runCliAtTerminal(context, {
              args: ['owner', 'confirmations', 'confirm', '--confirmation', ask.confirmationId],
              confirmations: [{ prompt: confirmPrompt, input: 'yes' }],
            });
      if (confirming !== undefined) {
        context.writeEvidence(
          '87-decisions-confirm.json',
          JSON.stringify(terminalEvidence(confirming)),
        );
      }
      const stoppedAfterConfirm = stopsOf((await runHuman(context, ['emergency', 'list'])).output);
      const again =
        ask.kind === 'not-asked'
          ? undefined
          : await runHuman(context, [
              'owner',
              'confirmations',
              'confirm',
              '--confirmation',
              ask.confirmationId,
            ]);
      if (again !== undefined) {
        context.writeEvidence('88-decisions-after-confirm.json', commandEvidence(again.result));
      }
      results.push(
        verdictOf('owner-confirms-agent-resume', [
          ...(stopping.every((step) => step.result.status === 0)
            ? []
            : ['the owner could not stop the agent at its own scope']),
          ...(ask.kind === 'not-asked'
            ? ["the agent's resume did not become an ask that waits for the owner"]
            : []),
          ...(stoppedAfterAsk.kind === 'listed' && stoppedAfterAsk.scopeKeys.includes(scopeKey)
            ? []
            : ["the stop did not stay in place while the agent's ask waited"]),
          ...(listed.success &&
          listed.data.confirmations.some(
            (entry) =>
              ask.kind === 'asked' &&
              entry.confirmationId === ask.confirmationId &&
              entry.operationId === resumeOperation,
          )
            ? []
            : ['the owner could not find the ask in the waiting list']),
          ...(confirming?.status === 0 &&
          confirmedSchema.safeParse(lastJson(confirming.stdout)).success
            ? []
            : ['the owner could not confirm the ask so that the resume ran once']),
          ...(stoppedAfterConfirm.kind === 'listed' &&
          !stoppedAfterConfirm.scopeKeys.includes(scopeKey)
            ? []
            : ['the stop was still in place after the owner confirmed']),
          ...(again?.result.status === 2 &&
          notWaitingSchema.safeParse(lastJson(again.result.stdout)).success
            ? []
            : ['a second confirm of the same ask was not refused as no longer waiting']),
        ]),
      );

      const audit = await memberAudit(context, '89-decisions-member-audit.json');
      const owners = audit.filter((record) => record.eventType === ownerEstablished);
      const named = (eventType: string) =>
        audit.filter(
          (record) =>
            record.eventType === eventType &&
            record.subjectCredentialIds.includes(agent.credentialId),
        );
      results.push(
        verdictOf('owner-decisions-attribution', [
          ...(accepted.success &&
          named(decidedEvent).length >= 1 &&
          named(decidedEvent).every((record) => record.actorId === accepted.data.associationId)
            ? []
            : ['the decision made through the association was not attributed to it']),
          ...(accepted.success &&
          audit.some(
            (record) =>
              record.eventType === capOperation && record.actorId === accepted.data.associationId,
          )
            ? []
            : ['the card cap change was not attributed to the association that made it']),
          ...(named(askedEvent).length === 1 ? [] : ["the agent's ask was not recorded once"]),
          ...(owners.length === 1 &&
          audit.filter(
            (record) =>
              record.eventType === confirmedEvent && record.actorId === owners[0]?.actorId,
          ).length === 1
            ? []
            : ["the owner's confirmation was not recorded once under the owner"]),
        ]),
      );
      return results;
    },
  },
};
