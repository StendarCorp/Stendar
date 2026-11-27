import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TelegramFixtureRecord } from '@stendar/verification-venue/telegram';
import { z } from 'zod';

import { delay } from '../bounded-io.js';
import {
  acceptedAction,
  agentPrincipalId,
  auditEventTypes,
  auditVerified,
  baseVenueConfiguration,
  commandEvidence,
  commandOutputKind,
  createAgentSession,
  enroll,
  freshIdentity,
  issueAgent,
  liveSmokeGrantDocument,
  occurrences,
  planBuy,
  propose,
  readActionDetail,
  runHuman,
  submitCorrelations,
  trustedClockDeadlineMilliseconds,
  venueRecord,
  waitForTrustedClock,
  writeScratchJson,
  type AgentSession,
} from '../financial-support.js';
import { isUnparsed, unparsed, verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtVerificationDaemonEntry } from '../types.js';

export interface MessagingNoticeObservation {
  readonly text: string;
  readonly buttonRows: number;
  readonly buttons: readonly (readonly string[])[];
  readonly protectContent: boolean;
  readonly linkPreviewDisabled: boolean | null;
  readonly edited: boolean;
}

export interface MessagingDecisionsObservation {
  readonly decisionsExitCode: number | null;
  readonly replacedNotice: MessagingNoticeObservation | null;
  readonly buttonNotice: MessagingNoticeObservation | null;
  readonly foreign: {
    readonly strangerAnswer: string | null;
    readonly otherMessageAnswer: string | null;
    readonly stateAfter: string | null;
    readonly refusedReasons: readonly string[];
  };
  readonly approve: {
    readonly answer: string | null;
    readonly state: string | null;
    readonly coverage: string | null;
    readonly submits: number;
    readonly decisionEvidence: Readonly<Record<string, unknown>> | null;
    readonly resultNotice: MessagingNoticeObservation | null;
  };
  readonly repeat: {
    readonly answer: string | null;
    readonly submits: number;
    readonly stateUnchanged: boolean;
  };
  readonly aboveCap: {
    readonly notice: MessagingNoticeObservation | null;
    readonly answer: string | null;
    readonly state: string | null;
    readonly terminalCause: string | null;
  };
}

export interface MessagingRestartObservation {
  readonly noticeBeforeRestart: MessagingNoticeObservation | null;
  readonly oldAnswer: string | null;
  readonly stateAfterOldTap: string | null;
  readonly oldNoticeAfterRestart: MessagingNoticeObservation | null;
  readonly freshNotice: MessagingNoticeObservation | null;
  readonly freshAnswer: string | null;
  readonly state: string | null;
  readonly terminalCause: string | null;
}

export interface MessagingConflictObservation {
  readonly noticeBeforeConflict: MessagingNoticeObservation | null;
  readonly oldNoticeAfterConflict: MessagingNoticeObservation | null;
  readonly pausedNotice: MessagingNoticeObservation | null;
  readonly conflictReason: string | null;
  readonly afterWebhookDeleted: {
    readonly conflictReason: string | null;
    readonly noticesWithButtons: number;
  };
  readonly replaceExitCode: number | null;
  readonly replaceKind: string;
  readonly conflictAfterReplace: string | null;
  readonly freshNotice: MessagingNoticeObservation | null;
  readonly freshAnswer: string | null;
  readonly state: string | null;
  readonly terminalCause: string | null;
}

export interface MessagingDisconnectObservation {
  readonly noticeBeforeDisconnect: MessagingNoticeObservation | null;
  readonly disconnectExitCode: number | null;
  readonly disconnectKind: string;
  readonly noticeAfterDisconnect: MessagingNoticeObservation | null;
  readonly channelsAfter: number | typeof unparsed | null;
  readonly handlesLeft: number | null;
  readonly laterTapAnswered: boolean;
  readonly stateAfterLaterTap: string | null;
  readonly submitsAfterLaterTap: number;
}

export interface MessagingDecisionObservation {
  readonly initialAuditVerified: boolean;
  readonly startLink: {
    readonly link: string;
    readonly manualStart: string;
    readonly code: string;
    readonly botUsername: string;
  } | null;
  readonly stranger: {
    readonly updateConfirmed: boolean;
    readonly stateAfter: string | null;
  };
  readonly connectExitCode: number | null;
  readonly connectFinalKind: string;
  readonly statusAfterConfirm: {
    readonly state: string | null;
    readonly lastSuccessfulPollAt: string | null;
  };
  readonly repliesSent: number;
  readonly proposalNotice: {
    readonly grantRequestKind: string | null;
    readonly proposedState: string | null;
    readonly noticesAfterProposal: readonly MessagingNoticeObservation[];
    readonly decideExitCode: number | null;
    readonly noticesAfterDecision: readonly MessagingNoticeObservation[];
  };
  readonly decisions: MessagingDecisionsObservation;
  readonly restart: MessagingRestartObservation;
  readonly conflict: MessagingConflictObservation;
  readonly disconnect: MessagingDisconnectObservation;
  readonly finalAuditVerified: boolean;
}

const botId = 7_100_001;
const botUsername = 'stendar_verify_bot';
const enrolledUser = { name: 'enrolled', id: 4_400_001, firstName: 'Ada', lastName: 'Lovelace' };
const strangerUser = { name: 'stranger', id: 4_400_002, firstName: 'Mallory' };
const verificationBotToken = `${String(botId)}:${randomBytes(27).toString('base64url')}`;
const replacementBotToken = `${String(botId)}:${randomBytes(27).toString('base64url')}`;
const settleTimeoutMs = 30_000;
const noticeBuy = { quantity: '10', limitPrice: '1' };
const grantValidityMilliseconds = 3_600_000;
const planAccountId = 'acct-1';
const planBindingId = 'verification-venue';
const settleIntervalMs = 100;

const startLinkSchema = z.object({
  kind: z.literal('start-link'),
  botUsername: z.string(),
  link: z.string(),
  manualStart: z.string(),
});

const channelsSchema = z.object({
  kind: z.literal('channels'),
  channels: z.array(
    z.object({ state: z.string(), lastSuccessfulPollAt: z.string().nullable() }).loose(),
  ),
});

const startCodeOf = (manualStart: string): string | null =>
  /^\/start ([A-Za-z0-9_-]{22})$/u.exec(manualStart)?.[1] ?? null;

const startLinkIn = (stdout: string): MessagingDecisionObservation['startLink'] => {
  for (const line of stdout.split('\n')) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = startLinkSchema.safeParse(decoded);
    if (!parsed.success) continue;
    const code = startCodeOf(parsed.data.manualStart);
    return code === null ? null : { ...parsed.data, code };
  }
  return null;
};

const lastLineKind = (stdout: string): string => {
  const lines = stdout.trim().split('\n');
  try {
    const decoded: unknown = JSON.parse(lines.at(-1) ?? '');
    const kind = z.object({ kind: z.string() }).loose().safeParse(decoded);
    return kind.success ? kind.data.kind : 'unparsed';
  } catch {
    return 'unparsed';
  }
};

const settle = async <A>(
  signal: AbortSignal,
  read: () => Promise<A | null> | A | null,
  timeoutMs = settleTimeoutMs,
  observeDeadline?: (deadline: number) => void,
): Promise<A | null> => {
  const deadline = Date.now() + timeoutMs;
  observeDeadline?.(deadline);
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== null) return value;
    await delay(settleIntervalMs, signal);
  }
  return null;
};

const messagingStatus = async (context: ScenarioContext) => {
  const { result, output } = await runHuman(context, ['messaging', 'status']);
  const channels = channelsSchema.safeParse(output);
  return {
    evidence: commandEvidence(result),
    channel: channels.success ? (channels.data.channels[0] ?? null) : unparsed,
  };
};

const wrongCode = (code: string): string => `${code.startsWith('A') ? 'B' : 'A'}${code.slice(1)}`;

const refusedAnswer = 'This button cannot decide anything.';
const retiredAnswer =
  'This button no longer works. Use the newest message or stendar proposals list.';
const alreadyDecidedAnswer = 'This proposal was already decided. Nothing changed.';
const aboveCapLine =
  'Approve is not offered here because this plan is above your Telegram approval cap.';

const sameButtons = (
  notice: MessagingNoticeObservation | null,
  expected: readonly (readonly string[])[],
): boolean => JSON.stringify(notice?.buttons ?? null) === JSON.stringify(expected);

const decisionsVerdicts = (
  decisions: MessagingDecisionsObservation,
): readonly InvariantResult[] => {
  const { replacedNotice, buttonNotice, foreign, approve, repeat, aboveCap } = decisions;
  const replaceFailures = [
    ...(decisions.decisionsExitCode === 0
      ? []
      : [`decisions exited ${String(decisions.decisionsExitCode)}, expected 0`]),
    ...(sameButtons(buttonNotice, [['Approve', 'Reject']])
      ? []
      : [`the replacement notice carries ${JSON.stringify(buttonNotice?.buttons ?? null)}`]),
    ...(replacedNotice?.edited === true &&
    replacedNotice.buttons.length === 0 &&
    replacedNotice.text.includes('a newer message replaces this one')
      ? []
      : ['the old notice was not edited to say a newer message replaces it, without buttons']),
  ];
  const foreignFailures = [
    ...(foreign.strangerAnswer === refusedAnswer
      ? []
      : [`the stranger's tap was answered ${foreign.strangerAnswer ?? 'never'}`]),
    ...(foreign.otherMessageAnswer === refusedAnswer
      ? []
      : [`the tap on another message was answered ${foreign.otherMessageAnswer ?? 'never'}`]),
    ...(foreign.stateAfter === 'awaiting_approval'
      ? []
      : [`after the refused taps the proposal was ${foreign.stateAfter ?? 'missing'}`]),
    ...['binding_mismatch', 'not_enrolled_user'].flatMap((reason) =>
      foreign.refusedReasons.includes(reason) ? [] : [`no refused-tap audit for ${reason}`],
    ),
  ];
  const evidence = approve.decisionEvidence;
  const approveFailures = [
    ...(approve.answer === 'Approved.'
      ? []
      : [`the Approve tap was answered ${approve.answer ?? 'never'}`]),
    ...(approve.state === 'succeeded' && approve.coverage === 'human_approval'
      ? []
      : [
          `the approved proposal ended ${approve.state ?? 'missing'} under ${approve.coverage ?? 'no'} coverage`,
        ]),
    ...(approve.submits === 1 ? [] : [`the venue recorded ${String(approve.submits)} submissions`]),
    ...(evidence?.methodClass === 'messaging-activation' &&
    evidence.channelKind === 'telegram' &&
    typeof evidence.messagingChannelId === 'string' &&
    /^mch_[0-9a-f]{32}$/u.test(evidence.messagingChannelId)
      ? []
      : ['audit does not record messaging-activation with the channel kind and ID']),
    ...(approve.resultNotice?.edited === true &&
    approve.resultNotice.buttons.length === 0 &&
    approve.resultNotice.text.includes('Result: Approved')
      ? []
      : ['the message does not show the approval without buttons']),
  ];
  const repeatFailures = [
    ...(repeat.answer === alreadyDecidedAnswer
      ? []
      : [`the repeated tap was answered ${repeat.answer ?? 'never'}`]),
    ...(repeat.submits === 1 ? [] : [`the venue recorded ${String(repeat.submits)} submissions`]),
    ...(repeat.stateUnchanged ? [] : ['the repeated tap changed the action']),
  ];
  const aboveCapFailures = [
    ...(sameButtons(aboveCap.notice, [['Reject']]) &&
    aboveCap.notice?.text.includes(aboveCapLine) === true
      ? []
      : [`the notice above the cap carries ${JSON.stringify(aboveCap.notice?.buttons ?? null)}`]),
    ...(aboveCap.answer === 'Rejected.'
      ? []
      : [`the Reject tap was answered ${aboveCap.answer ?? 'never'}`]),
    ...(aboveCap.state === 'denied' && aboveCap.terminalCause === 'rejected'
      ? []
      : [`the rejected proposal ended ${aboveCap.state ?? 'missing'}`]),
  ];
  return [
    verdict('messaging-decisions-replace-notice-with-buttons', replaceFailures),
    verdict('messaging-foreign-taps-refused-and-audited', foreignFailures),
    verdict('messaging-tap-approve-executes-once', approveFailures),
    verdict('messaging-repeated-tap-changes-nothing', repeatFailures),
    verdict('messaging-above-cap-reject-only', aboveCapFailures),
  ];
};

const restartVerdict = (restart: MessagingRestartObservation): InvariantResult =>
  verdict('messaging-restart-retires-old-buttons', [
    ...(sameButtons(restart.noticeBeforeRestart, [['Approve', 'Reject']])
      ? []
      : [
          `before the restart the notice carried ${JSON.stringify(restart.noticeBeforeRestart?.buttons ?? null)}`,
        ]),
    ...(restart.oldAnswer === retiredAnswer
      ? []
      : [`the old Approve tap after the restart was answered ${restart.oldAnswer ?? 'never'}`]),
    ...(restart.stateAfterOldTap === 'awaiting_approval'
      ? []
      : [`after the old tap the proposal was ${restart.stateAfterOldTap ?? 'missing'}`]),
    ...(restart.oldNoticeAfterRestart?.edited === true &&
    restart.oldNoticeAfterRestart.buttons.length === 0
      ? []
      : ['the old notice was not edited to remove its buttons after the restart']),
    ...(sameButtons(restart.freshNotice, [['Approve', 'Reject']])
      ? []
      : [
          `the fresh notice after the restart carries ${JSON.stringify(restart.freshNotice?.buttons ?? null)}`,
        ]),
    ...(restart.freshAnswer === 'Rejected.'
      ? []
      : [`the Reject tap on the fresh notice was answered ${restart.freshAnswer ?? 'never'}`]),
    ...(restart.state === 'denied' && restart.terminalCause === 'rejected'
      ? []
      : [`the proposal decided after the restart ended ${restart.state ?? 'missing'}`]),
  ]);

const pausedLine = "Telegram decisions are paused because someone else may hold this bot's token.";
const tokenReplaceStep = 'stendar messaging telegram token replace';
const disconnectedHeading = 'Telegram was disconnected';

const conflictVerdict = (conflict: MessagingConflictObservation): InvariantResult =>
  verdict('messaging-webhook-conflict-pauses-until-token-replace', [
    ...(sameButtons(conflict.noticeBeforeConflict, [['Approve', 'Reject']])
      ? []
      : [
          `before the webhook the notice carried ${JSON.stringify(conflict.noticeBeforeConflict?.buttons ?? null)}`,
        ]),
    ...(conflict.oldNoticeAfterConflict?.edited === true &&
    conflict.oldNoticeAfterConflict.buttons.length === 0
      ? []
      : ['the notice with buttons was not edited to remove them after the webhook was set']),
    ...(conflict.pausedNotice !== null &&
    conflict.pausedNotice.buttons.length === 0 &&
    conflict.pausedNotice.text.includes(pausedLine) &&
    conflict.pausedNotice.text.includes(tokenReplaceStep) &&
    conflict.pausedNotice.text.includes('stendar proposals list')
      ? []
      : ['no paused message without buttons names the token replace step and the list command']),
    ...(conflict.conflictReason === 'webhook_set'
      ? []
      : [
          `status reported the conflict ${conflict.conflictReason ?? 'none'}, expected webhook_set`,
        ]),
    ...(conflict.afterWebhookDeleted.conflictReason === 'webhook_set' &&
    conflict.afterWebhookDeleted.noticesWithButtons === 0
      ? []
      : ['decisions resumed after the webhook went away, before a token replace']),
    ...(conflict.replaceExitCode === 0 && conflict.replaceKind === 'replaced'
      ? []
      : [
          `token replace ended ${conflict.replaceKind} with exit ${String(conflict.replaceExitCode)}, expected replaced with exit 0`,
        ]),
    ...(conflict.conflictAfterReplace === 'none'
      ? []
      : [`after the token replace the conflict was ${conflict.conflictAfterReplace ?? 'unread'}`]),
    ...(sameButtons(conflict.freshNotice, [['Approve', 'Reject']])
      ? []
      : [
          `after the token replace the fresh notice carried ${JSON.stringify(conflict.freshNotice?.buttons ?? null)}`,
        ]),
    ...(conflict.freshAnswer === 'Rejected.'
      ? []
      : [`the Reject tap after the token replace was answered ${conflict.freshAnswer ?? 'never'}`]),
    ...(conflict.state === 'denied' && conflict.terminalCause === 'rejected'
      ? []
      : [`the proposal decided after the token replace ended ${conflict.state ?? 'missing'}`]),
  ]);

const disconnectVerdict = (disconnect: MessagingDisconnectObservation): InvariantResult =>
  verdict('messaging-disconnect-leaves-no-handle-and-refuses-later-tap', [
    ...(sameButtons(disconnect.noticeBeforeDisconnect, [['Approve', 'Reject']])
      ? []
      : [
          `before the disconnect the notice carried ${JSON.stringify(disconnect.noticeBeforeDisconnect?.buttons ?? null)}`,
        ]),
    ...(disconnect.disconnectExitCode === 0 && disconnect.disconnectKind === 'disconnected'
      ? []
      : [
          `disconnect ended ${disconnect.disconnectKind} with exit ${String(disconnect.disconnectExitCode)}, expected disconnected with exit 0`,
        ]),
    ...(disconnect.noticeAfterDisconnect?.edited === true &&
    disconnect.noticeAfterDisconnect.buttons.length === 0 &&
    disconnect.noticeAfterDisconnect.text.includes(disconnectedHeading)
      ? []
      : ['the open notice was not edited to say Telegram was disconnected, without buttons']),
    ...(disconnect.channelsAfter === 0
      ? []
      : [`status listed ${String(disconnect.channelsAfter)} channels after the disconnect`]),
    ...(disconnect.handlesLeft === 0
      ? []
      : [
          `audit shows ${String(disconnect.handlesLeft)} bot token handles left in custody, expected none`,
        ]),
    ...(disconnect.laterTapAnswered ? ['a tap after the disconnect was answered'] : []),
    ...(disconnect.stateAfterLaterTap === 'awaiting_approval' &&
    disconnect.submitsAfterLaterTap === 0
      ? []
      : [
          `after the later tap the proposal was ${disconnect.stateAfterLaterTap ?? 'missing'} with ${String(disconnect.submitsAfterLaterTap)} submissions`,
        ]),
  ]);

export const messagingDecisionInvariants = (
  observation: MessagingDecisionObservation,
): readonly InvariantResult[] => {
  const link = observation.startLink;
  const linkFailures =
    link === null
      ? ['connect printed no start link']
      : [
          ...(link.link === `https://t.me/${link.botUsername}?start=${link.code}`
            ? []
            : [`the link ${link.link} does not open the bot with the start code`]),
          ...(link.manualStart === `/start ${link.code}`
            ? []
            : [`the manual form ${link.manualStart} does not carry the start code`]),
        ];
  const strangerFailures = [
    ...(observation.stranger.updateConfirmed
      ? []
      : ["the poller never consumed the stranger's /start update"]),
    ...(observation.stranger.stateAfter === 'awaiting_start'
      ? []
      : [
          `after the stranger's wrong code the channel was ${observation.stranger.stateAfter ?? 'missing'}, expected awaiting_start`,
        ]),
    ...(observation.repliesSent === 0
      ? []
      : [`the bot sent ${String(observation.repliesSent)} replies, expected none`]),
  ];
  const confirmFailures = [
    ...(observation.connectExitCode === 0 && observation.connectFinalKind === 'confirmed'
      ? []
      : [
          `connect ended ${observation.connectFinalKind} with exit ${String(observation.connectExitCode)}, expected confirmed with exit 0`,
        ]),
    ...(observation.statusAfterConfirm.state === 'active'
      ? []
      : [
          `status showed ${observation.statusAfterConfirm.state ?? 'no channel'} after confirmation, expected active`,
        ]),
    ...(observation.statusAfterConfirm.lastSuccessfulPollAt === null
      ? ['status showed no last successful poll']
      : []),
  ];
  const notice = observation.proposalNotice;
  const [sent] = notice.noticesAfterProposal;
  const noticeFailures = [
    ...(notice.grantRequestKind === 'standing-authorization-created'
      ? []
      : [
          `the standing authorization request printed ${notice.grantRequestKind ?? 'nothing'}, expected standing-authorization-created`,
        ]),
    ...(notice.proposedState === 'awaiting_approval'
      ? []
      : [
          `the agent proposal was ${notice.proposedState ?? 'not accepted'}, expected awaiting_approval`,
        ]),
    ...(notice.noticesAfterProposal.length === 1
      ? []
      : [`the bot sent ${String(notice.noticesAfterProposal.length)} notices, expected one`]),
    ...(sent === undefined
      ? []
      : [
          ...(sent.buttonRows === 0 ? [] : ['the notice carries buttons']),
          ...(sent.text.includes('stendar proposals list')
            ? []
            : ['the notice does not name stendar proposals list']),
          ...(sent.text.includes(planAccountId) || sent.text.includes(planBindingId)
            ? ['the notice shows an identifier line']
            : []),
          ...(sent.protectContent ? [] : ['the notice is not protected']),
          ...(sent.linkPreviewDisabled === true
            ? []
            : ['the notice does not disable link previews']),
        ]),
  ];
  const [edited] = notice.noticesAfterDecision;
  const editFailures = [
    ...(notice.decideExitCode === 0
      ? []
      : [`stendar proposals decide exited ${String(notice.decideExitCode)}, expected 0`]),
    ...(notice.noticesAfterDecision.length === 1
      ? []
      : [
          `the chat held ${String(notice.noticesAfterDecision.length)} notices after the decision, expected the one edited notice`,
        ]),
    ...(edited === undefined
      ? []
      : [
          ...(edited.edited ? [] : ['the notice was not edited']),
          ...(edited.text.includes('Result: Rejected')
            ? []
            : ['the edited notice does not show the rejection']),
          ...(edited.buttonRows === 0 ? [] : ['the edited notice carries buttons']),
        ]),
  ];
  return [
    verdict(
      'messaging-audit-initial-chain',
      observation.initialAuditVerified ? [] : ['initial audit chain did not verify'],
    ),
    verdict('messaging-connect-prints-start-link', linkFailures),
    verdict('messaging-stranger-code-changes-nothing', strangerFailures),
    verdict('messaging-enrolled-start-activates-channel', confirmFailures),
    verdict('messaging-proposal-notice-without-buttons', noticeFailures),
    verdict('messaging-cli-decision-edits-notice', editFailures),
    ...decisionsVerdicts(observation.decisions),
    restartVerdict(observation.restart),
    conflictVerdict(observation.conflict),
    disconnectVerdict(observation.disconnect),
    verdict(
      'messaging-audit-final-chain',
      observation.finalAuditVerified ? [] : ['final audit chain did not verify'],
    ),
  ];
};

const enrolledNotices = (record: TelegramFixtureRecord): readonly MessagingNoticeObservation[] =>
  record.messages
    .filter((message) => message.chatId === enrolledUser.id)
    .map((message) => ({
      text: message.text,
      buttonRows: message.buttons.length,
      buttons: message.buttons,
      protectContent: message.protectContent,
      linkPreviewDisabled: message.linkPreviewDisabled,
      edited: message.editedAt !== null,
    }));

const proposeAndDecide = async (
  context: ScenarioContext,
  telegram: NonNullable<ScenarioContext['telegram']>,
  channelState: string | null,
): Promise<{
  readonly notice: MessagingDecisionObservation['proposalNotice'];
  readonly session: AgentSession | null;
}> => {
  if (channelState !== 'active') {
    return {
      notice: {
        grantRequestKind: null,
        proposedState: null,
        noticesAfterProposal: [],
        decideExitCode: null,
        noticesAfterDecision: [],
      },
      session: null,
    };
  }
  const agent = await issueAgent(context, 'Verifier messaging agent');
  const session = createAgentSession(context, agent.secret);
  const grantPath = writeScratchJson(
    context,
    'messaging-grant.json',
    liveSmokeGrantDocument({
      principalId: await agentPrincipalId(session),
      expiresAt: new Date(Date.now() + grantValidityMilliseconds).toISOString(),
    }),
  );
  const grant = await runHuman(context, [
    'standing-authorizations',
    'request',
    '--file',
    grantPath,
  ]);
  context.writeEvidence('messaging-06-standing-authorization.json', commandEvidence(grant.result));
  const planned = await planBuy(session, noticeBuy);
  const proposed = await propose(session, planned, freshIdentity('messaging-p1'));
  context.writeEvidence('messaging-07-propose.json', JSON.stringify({ planned, proposed }));
  const action = acceptedAction('messaging P1', proposed);
  const noticesAfterProposal =
    (await settle(context.signal, async () => {
      const notices = enrolledNotices(await telegram.readRecord());
      return notices.length > 0 ? notices : null;
    })) ?? [];
  context.writeEvidence('messaging-08-notice.json', JSON.stringify(noticesAfterProposal));
  const decided = await runHuman(context, ['proposals', 'decide', action.id, '--reject']);
  context.writeEvidence('messaging-09-decide.json', commandEvidence(decided.result));
  const noticesAfterDecision =
    (await settle(context.signal, async () => {
      const notices = enrolledNotices(await telegram.readRecord());
      return notices.some((notice) => notice.edited) ? notices : null;
    })) ?? enrolledNotices(await telegram.readRecord());
  context.writeEvidence(
    'messaging-10-notice-after-decision.json',
    JSON.stringify(noticesAfterDecision),
  );
  return {
    notice: {
      grantRequestKind: commandOutputKind(grant),
      proposedState: action.state,
      noticesAfterProposal,
      decideExitCode: decided.result.status,
      noticesAfterDecision,
    },
    session,
  };
};

const emptyDecisions: MessagingDecisionsObservation = {
  decisionsExitCode: null,
  replacedNotice: null,
  buttonNotice: null,
  foreign: { strangerAnswer: null, otherMessageAnswer: null, stateAfter: null, refusedReasons: [] },
  approve: {
    answer: null,
    state: null,
    coverage: null,
    submits: 0,
    decisionEvidence: null,
    resultNotice: null,
  },
  repeat: { answer: null, submits: 0, stateUnchanged: false },
  aboveCap: { notice: null, answer: null, state: null, terminalCause: null },
};

type FixtureMessage = TelegramFixtureRecord['messages'][number];

const noticeOf = (message: FixtureMessage | undefined): MessagingNoticeObservation | null =>
  message === undefined
    ? null
    : {
        text: message.text,
        buttonRows: message.buttons.length,
        buttons: message.buttons,
        protectContent: message.protectContent,
        linkPreviewDisabled: message.linkPreviewDisabled,
        edited: message.editedAt !== null,
      };

const keyOf = (message: FixtureMessage) => ({
  chatId: message.chatId,
  messageId: message.messageId,
});

export const enrolledMessages = async (
  telegram: Pick<NonNullable<ScenarioContext['telegram']>, 'readRecord'>,
  capture?: {
    projection: ReturnType<typeof createMessagingObserverProjection>;
    previousMessageId: number;
    phase?: 'observer' | 'before_token_replace';
    channel?: Readonly<Record<string, unknown>> | null | typeof unparsed;
  },
): Promise<readonly FixtureMessage[]> => {
  const startedAt = capture === undefined ? 0 : Date.now();
  let record: TelegramFixtureRecord;
  try {
    record = await telegram.readRecord();
  } catch (error) {
    capture?.projection.readFailed();
    throw error;
  }
  capture?.projection.read({
    record,
    previousMessageId: capture.previousMessageId,
    startedAt,
    finishedAt: Date.now(),
    phase: capture.phase,
    channel: capture.channel,
  });
  return record.messages.filter((message) => message.chatId === enrolledUser.id);
};

export const createMessagingObserverProjection = (
  writeEvidence: ScenarioContext['writeEvidence'],
) => {
  const ordinals = new Map<number, number>();
  const firstComplete = new Map<number, { start: number; end: number }>();
  let origin = 0;
  let deadline = 0;
  let previousEnd = 0;
  let sequence = 0;
  let readError = false;
  let sanitizerFailure = false;
  let truncated = false;
  let clockUncertain = false;
  let relativeReadInterval = { start: 0, end: 0 };
  let deadlineRelation: 'before' | 'crosses' | 'after' | 'unknown' = 'unknown';
  let webhookPresent = false;
  let uncertain = false;
  let runtimeConflict:
    | { kind: 'not_observed' }
    | { kind: 'unavailable' }
    | { kind: 'none' }
    | { kind: 'detected'; reason: 'webhook_set' | 'second_poller' } = { kind: 'not_observed' };
  const conflictSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none'), reason: z.never().optional() }),
    z.object({ kind: z.literal('detected'), reason: z.enum(['webhook_set', 'second_poller']) }),
  ]);
  let messages: {
    ordinal: number;
    newerThanBaseline: boolean;
    latest: boolean;
    buttonCount: number;
    edited: boolean;
    pausedWarning: boolean;
    tokenReplaceCommand: boolean;
    proposalListCommand: boolean;
    firstCompleteInterval: { start: number; end: number } | null;
  }[] = [];
  const write = (phase: 'observer_expiry' | 'observer_read_error' | 'before_token_replace') => {
    uncertain ||= runtimeConflict.kind === 'not_observed' || runtimeConflict.kind === 'unavailable';
    const artifact = () => ({
      phase,
      sequence,
      relativeReadInterval,
      deadlineRelation,
      messages,
      webhookPresent,
      runtimeConflict,
      readError,
      sanitizerFailure,
      truncated,
      clockUncertain,
      inconclusive:
        uncertain ||
        runtimeConflict.kind === 'not_observed' ||
        runtimeConflict.kind === 'unavailable' ||
        readError ||
        sanitizerFailure ||
        truncated ||
        clockUncertain ||
        deadlineRelation === 'crosses' ||
        deadlineRelation === 'unknown',
    });
    let body = JSON.stringify(artifact());
    if (Buffer.byteLength(body, 'utf8') > 16 * 1024) {
      truncated = true;
      messages = [];
      body = JSON.stringify(artifact());
    }
    writeEvidence(`messaging-webhook-${phase}.json`, body);
  };
  return {
    begin: (value: number): void => {
      deadline = value;
      origin = value - settleTimeoutMs;
      previousEnd = origin;
      clockUncertain ||= !Number.isFinite(value);
    },
    read: ({
      record,
      previousMessageId,
      startedAt,
      finishedAt,
      phase = 'observer',
      channel,
    }: {
      record: TelegramFixtureRecord;
      previousMessageId: number;
      startedAt: number;
      finishedAt: number;
      phase?: 'observer' | 'before_token_replace' | undefined;
      channel?: Readonly<Record<string, unknown>> | null | typeof unparsed | undefined;
    }): void => {
      sequence += 1;
      clockUncertain ||=
        !Number.isFinite(startedAt) ||
        !Number.isFinite(finishedAt) ||
        startedAt < previousEnd ||
        finishedAt < startedAt;
      previousEnd = finishedAt;
      relativeReadInterval = {
        start: Number.isFinite(startedAt - origin) ? startedAt - origin : 0,
        end: Number.isFinite(finishedAt - origin) ? finishedAt - origin : 0,
      };
      deadlineRelation = clockUncertain
        ? 'unknown'
        : finishedAt < deadline
          ? 'before'
          : startedAt < deadline
            ? 'crosses'
            : 'after';
      uncertain ||= deadlineRelation === 'crosses' || deadlineRelation === 'unknown';
      try {
        if (
          record.conditions.webhookUrl !== null &&
          typeof record.conditions.webhookUrl !== 'string'
        )
          throw new Error('invalid fixture condition');
        webhookPresent = record.conditions.webhookUrl !== null;
        if (phase === 'before_token_replace') {
          if (channel === undefined || channel === null || isUnparsed(channel)) {
            runtimeConflict = { kind: 'unavailable' };
            uncertain = true;
          } else {
            const conflict = conflictSchema.safeParse(channel.conflict);
            if (!conflict.success) throw new Error('invalid conflict observation');
            runtimeConflict =
              conflict.data.kind === 'none'
                ? { kind: 'none' }
                : { kind: 'detected', reason: conflict.data.reason };
          }
        }
        const enrolled = record.messages.filter((message) => message.chatId === enrolledUser.id);
        truncated ||= enrolled.length > 64;
        for (const id of firstComplete.keys()) {
          if (!enrolled.some((message) => message.messageId === id)) uncertain = true;
        }
        const latest = enrolled.at(-1);
        messages = enrolled
          .slice(0, 64)
          .map((message) => {
            if (
              !Number.isSafeInteger(message.messageId) ||
              typeof message.text !== 'string' ||
              !Array.isArray(message.buttons)
            )
              throw new Error('invalid fixture message');
            if (!ordinals.has(message.messageId)) {
              if (ordinals.size >= 64) {
                truncated = true;
                return null;
              }
              ordinals.set(message.messageId, ordinals.size + 1);
            }
            const buttonRows: readonly (readonly string[])[] = message.buttons;
            const buttonCount = buttonRows.reduce((sum, row) => sum + row.length, 0);
            if (!Number.isSafeInteger(buttonCount)) throw new Error('invalid fixture keyboard');
            const pausedWarning = message.text.includes(pausedLine);
            const tokenReplaceCommand = message.text.includes(tokenReplaceStep);
            const proposalListCommand = message.text.includes('stendar proposals list');
            const complete =
              message.messageId > previousMessageId &&
              message.buttons.length === 0 &&
              pausedWarning &&
              tokenReplaceCommand &&
              proposalListCommand;
            uncertain ||=
              (message.messageId > previousMessageId && message.editedAt !== null) ||
              (firstComplete.has(message.messageId) && !complete);
            if (complete && !firstComplete.has(message.messageId))
              firstComplete.set(message.messageId, { ...relativeReadInterval });
            return {
              ordinal: ordinals.get(message.messageId)!,
              newerThanBaseline: message.messageId > previousMessageId,
              latest: message === latest,
              buttonCount,
              edited: message.editedAt !== null,
              pausedWarning,
              tokenReplaceCommand,
              proposalListCommand,
              firstCompleteInterval: firstComplete.get(message.messageId) ?? null,
            };
          })
          .filter((message) => message !== null);
      } catch {
        sanitizerFailure = true;
        runtimeConflict = { kind: 'unavailable' };
        uncertain = true;
        messages = [];
      }
      if (phase === 'before_token_replace') write('before_token_replace');
    },
    readFailed: (): void => {
      readError = true;
      write('observer_read_error');
    },
    expiry: (): void => write('observer_expiry'),
  };
};

export const messageAfter = async (
  context: Pick<ScenarioContext, 'signal'>,
  telegram: Pick<NonNullable<ScenarioContext['telegram']>, 'readRecord'>,
  previousMessageId: number,
  accept: (message: FixtureMessage) => boolean = () => true,
  projection?: ReturnType<typeof createMessagingObserverProjection>,
): Promise<FixtureMessage | null> => {
  const result = await settle(
    context.signal,
    async () => {
      const latest = (
        await enrolledMessages(
          telegram,
          projection === undefined ? undefined : { projection, previousMessageId },
        )
      ).at(-1);
      return latest !== undefined && latest.messageId > previousMessageId && accept(latest)
        ? latest
        : null;
    },
    settleTimeoutMs,
    projection?.begin,
  );
  if (result === null) projection?.expiry();
  return result;
};

const messageNamed = (
  context: ScenarioContext,
  telegram: NonNullable<ScenarioContext['telegram']>,
  messageId: number,
  accept: (message: FixtureMessage) => boolean,
): Promise<FixtureMessage | null> =>
  settle(context.signal, async () => {
    const found = (await enrolledMessages(telegram)).find(
      (message) => message.messageId === messageId,
    );
    return found !== undefined && accept(found) ? found : null;
  });

const answerOf = async (
  context: ScenarioContext,
  telegram: NonNullable<ScenarioContext['telegram']>,
  callbackQueryId: string,
): Promise<string | null> =>
  settle(context.signal, async () => {
    const query = (await telegram.readRecord()).callbackQueries.find(
      (entry) => entry.callbackQueryId === callbackQueryId,
    );
    return query?.answered === true ? (query.answerText ?? '') : null;
  });

const exportedRecordSchema = z
  .object({ eventType: z.string(), evidence: z.record(z.string(), z.unknown()) })
  .loose();

const exportedAudit = async (
  context: ScenarioContext,
  evidenceName = 'messaging-17-audit-export.json',
) => {
  const exported = await context.runCliResult(
    ['audit', 'export', '--automation'],
    `${context.passphrase}\n`,
  );
  context.writeEvidence(evidenceName, commandEvidence(exported));
  const reference = z
    .object({ exportFileReference: z.string() })
    .loose()
    .safeParse(JSON.parse(exported.stdout || '{}'));
  if (exported.status !== 0 || !reference.success) {
    throw new Error('stendar audit export did not name an export file');
  }
  return readFileSync(
    join(context.scratchRoot, 'state', 'audit-exports', reference.data.exportFileReference),
    'utf8',
  )
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => exportedRecordSchema.parse(JSON.parse(line)));
};

const submitsFor = async (context: ScenarioContext, actionId: string): Promise<number> =>
  submitCorrelations((await venueRecord(context)).requests).filter((id) => id === actionId).length;

const actionSettledIn = async (
  context: ScenarioContext,
  session: AgentSession,
  actionId: string,
  states: readonly string[],
) =>
  (await settle(context.signal, async () => {
    const detail = await readActionDetail(session, actionId);
    return states.includes(detail.state) ? detail : null;
  })) ?? readActionDetail(session, actionId);

const refusedAuditMilliseconds = 150_000;

const waitForRefusedAudit = async (context: ScenarioContext): Promise<void> => {
  const deadline = Date.now() + refusedAuditMilliseconds;
  while (Date.now() < deadline) {
    if (occurrences(await auditEventTypes(context), 'messaging.tap.refused') >= 2) return;
    await delay(2_000, context.signal);
  }
};

const decideFromTelegram = async (
  context: ScenarioContext,
  telegram: NonNullable<ScenarioContext['telegram']>,
  session: AgentSession | null,
): Promise<MessagingDecisionsObservation> => {
  if (session === null) return emptyDecisions;
  const before = (await enrolledMessages(telegram)).at(-1)?.messageId ?? 0;
  const p2 = acceptedAction(
    'messaging P2',
    await propose(session, await planBuy(session, noticeBuy), freshIdentity('messaging-p2')),
  );
  const plain = await messageAfter(context, telegram, before);
  context.writeEvidence(
    'messaging-11-plain-notice.json',
    JSON.stringify(noticeOf(plain ?? undefined)),
  );
  if (plain === null) return emptyDecisions;
  const decisions = await runHuman(context, [
    'messaging',
    'telegram',
    'decisions',
    '--mode',
    'approve-and-reject',
    '--cap',
    '1000',
    '--accept-weakness',
  ]);
  context.writeEvidence('messaging-12-decisions.json', commandEvidence(decisions.result));
  const withButtons = await messageAfter(
    context,
    telegram,
    plain.messageId,
    (message) => message.buttons.length > 0,
  );
  const replaced = await messageNamed(context, telegram, plain.messageId, (message) =>
    message.text.includes('a newer message replaces this one'),
  );
  const replacement = {
    decisionsExitCode: decisions.result.status,
    replacedNotice: noticeOf(replaced ?? undefined),
    buttonNotice: noticeOf(withButtons ?? undefined),
  };
  context.writeEvidence('messaging-13-replaced-notice.json', JSON.stringify(replacement));
  if (withButtons === null) return { ...emptyDecisions, ...replacement };
  const stranger = await telegram.tapButton({
    user: strangerUser.name,
    message: keyOf(withButtons),
    button: 'Approve',
  });
  const otherMessage = await telegram.tapButton({
    user: enrolledUser.name,
    message: keyOf(withButtons),
    button: 'Approve',
    deliveredOn: keyOf(plain),
  });
  const foreign = {
    strangerAnswer: await answerOf(context, telegram, stranger.callbackQueryId),
    otherMessageAnswer: await answerOf(context, telegram, otherMessage.callbackQueryId),
    stateAfter: (await readActionDetail(session, p2.id)).state,
  };
  const approved = await telegram.tapButton({
    user: enrolledUser.name,
    message: keyOf(withButtons),
    button: 'Approve',
  });
  const approveAnswer = await answerOf(context, telegram, approved.callbackQueryId);
  const afterApprove = await actionSettledIn(context, session, p2.id, ['succeeded', 'failed']);
  const resultMessage = await messageNamed(context, telegram, withButtons.messageId, (message) =>
    message.text.includes('Result:'),
  );
  const submitsAfterApprove = await submitsFor(context, p2.id);
  context.writeEvidence(
    'messaging-14-approve.json',
    JSON.stringify({ foreign, approveAnswer, afterApprove, submitsAfterApprove }),
  );
  const repeated = await telegram.tapButton({
    user: enrolledUser.name,
    message: keyOf(withButtons),
    button: 'Approve',
  });
  const repeatAnswer = await answerOf(context, telegram, repeated.callbackQueryId);
  const afterRepeat = await readActionDetail(session, p2.id);
  const repeat = {
    answer: repeatAnswer,
    submits: await submitsFor(context, p2.id),
    stateUnchanged:
      afterRepeat.state === afterApprove.state && afterRepeat.version === afterApprove.version,
  };
  context.writeEvidence('messaging-15-repeat.json', JSON.stringify(repeat));
  const p3 = acceptedAction(
    'messaging P3',
    await propose(
      session,
      await planBuy(session, { quantity: '10', limitPrice: '200' }),
      freshIdentity('messaging-p3'),
    ),
  );
  const aboveCapMessage = await messageAfter(
    context,
    telegram,
    withButtons.messageId,
    (message) => message.buttons.length > 0,
  );
  let aboveCapAnswer: string | null = null;
  if (aboveCapMessage !== null) {
    const rejected = await telegram.tapButton({
      user: enrolledUser.name,
      message: keyOf(aboveCapMessage),
      button: 'Reject',
    });
    aboveCapAnswer = await answerOf(context, telegram, rejected.callbackQueryId);
  }
  const afterReject = await actionSettledIn(context, session, p3.id, ['denied']);
  const aboveCap = {
    notice: noticeOf(aboveCapMessage ?? undefined),
    answer: aboveCapAnswer,
    state: afterReject.state,
    terminalCause: afterReject.terminalCause,
  };
  context.writeEvidence('messaging-16-above-cap.json', JSON.stringify(aboveCap));
  await waitForRefusedAudit(context);
  const audit = await exportedAudit(context);
  const decisionEvidence =
    audit.find(
      (record) =>
        record.eventType === 'authority.proposal-decision.decided' &&
        record.evidence.actionId === p2.id,
    )?.evidence ?? null;
  const refusedReasons = audit
    .filter((record) => record.eventType === 'messaging.tap.refused')
    .map((record) => String(record.evidence.reason))
    .sort();
  context.writeEvidence(
    'messaging-18-decision-audit.json',
    JSON.stringify({ decisionEvidence, refusedReasons }),
  );
  return {
    ...replacement,
    foreign: { ...foreign, refusedReasons },
    approve: {
      answer: approveAnswer,
      state: afterApprove.state,
      coverage: afterApprove.coverage.kind,
      submits: submitsAfterApprove,
      decisionEvidence,
      resultNotice: noticeOf(resultMessage ?? undefined),
    },
    repeat,
    aboveCap,
  };
};

const emptyRestart: MessagingRestartObservation = {
  noticeBeforeRestart: null,
  oldAnswer: null,
  stateAfterOldTap: null,
  oldNoticeAfterRestart: null,
  freshNotice: null,
  freshAnswer: null,
  state: null,
  terminalCause: null,
};

const restartSettleTimeoutMs = 180_000;

const decideAfterRestart = async (
  context: ScenarioContext,
  telegram: NonNullable<ScenarioContext['telegram']>,
  session: AgentSession | null,
): Promise<MessagingRestartObservation> => {
  if (session === null) return emptyRestart;
  const before = (await enrolledMessages(telegram)).at(-1)?.messageId ?? 0;
  const p4 = acceptedAction(
    'messaging P4',
    await propose(session, await planBuy(session, noticeBuy), freshIdentity('messaging-p4')),
  );
  const old = await messageAfter(
    context,
    telegram,
    before,
    (message) => message.buttons.length > 0,
  );
  const noticeBeforeRestart = noticeOf(old ?? undefined);
  context.writeEvidence('messaging-19-before-restart.json', JSON.stringify(noticeBeforeRestart));
  if (old === null) return emptyRestart;
  await context.restartDaemon();
  await waitForTrustedClock(session, trustedClockDeadlineMilliseconds);
  const fresh = await settle(
    context.signal,
    async () => {
      const latest = (await enrolledMessages(telegram)).at(-1);
      return latest !== undefined && latest.messageId > old.messageId && latest.buttons.length > 0
        ? latest
        : null;
    },
    restartSettleTimeoutMs,
  );
  const oldTap = await telegram.tapButton({
    user: enrolledUser.name,
    message: keyOf(old),
    button: 'Approve',
  });
  const oldAnswer = await answerOf(context, telegram, oldTap.callbackQueryId);
  const stateAfterOldTap = (await readActionDetail(session, p4.id)).state;
  const oldAfter = await messageNamed(
    context,
    telegram,
    old.messageId,
    (message) => message.editedAt !== null && message.buttons.length === 0,
  );
  let freshAnswer: string | null = null;
  if (fresh !== null) {
    const rejected = await telegram.tapButton({
      user: enrolledUser.name,
      message: keyOf(fresh),
      button: 'Reject',
    });
    freshAnswer = await answerOf(context, telegram, rejected.callbackQueryId);
  }
  const settled = await actionSettledIn(context, session, p4.id, ['denied']);
  const restart: MessagingRestartObservation = {
    noticeBeforeRestart,
    oldAnswer,
    stateAfterOldTap,
    oldNoticeAfterRestart: noticeOf(oldAfter ?? undefined),
    freshNotice: noticeOf(fresh ?? undefined),
    freshAnswer,
    state: settled.state,
    terminalCause: settled.terminalCause,
  };
  context.writeEvidence('messaging-20-restart.json', JSON.stringify(restart));
  return restart;
};

const emptyConflict: MessagingConflictObservation = {
  noticeBeforeConflict: null,
  oldNoticeAfterConflict: null,
  pausedNotice: null,
  conflictReason: null,
  afterWebhookDeleted: { conflictReason: null, noticesWithButtons: 0 },
  replaceExitCode: null,
  replaceKind: 'not run',
  conflictAfterReplace: null,
  freshNotice: null,
  freshAnswer: null,
  state: null,
  terminalCause: null,
};

const conflictReasonOf = (
  channel: Readonly<Record<string, unknown>> | null | typeof unparsed,
): string | null => {
  if (isUnparsed(channel)) return 'unparsed';
  if (channel?.conflict === undefined || channel.conflict === null) return null;
  const conflict = z
    .object({ kind: z.string(), reason: z.string().optional() })
    .loose()
    .safeParse(channel.conflict);
  if (!conflict.success) return 'unparsed';
  return conflict.data.kind === 'detected' ? (conflict.data.reason ?? null) : conflict.data.kind;
};

const channelState = (
  channel: Readonly<Record<string, unknown>> | null | typeof unparsed,
): string | null => {
  if (isUnparsed(channel)) return 'unparsed';
  return typeof channel?.state === 'string' ? channel.state : null;
};

const pausedObservationMilliseconds = 5_000;
const conflictWebhookUrl = 'https://hooks.example/verification-bot';

const pauseOnWebhookAndReplaceToken = async (
  context: ScenarioContext,
  telegram: NonNullable<ScenarioContext['telegram']>,
  session: AgentSession | null,
): Promise<MessagingConflictObservation> => {
  if (session === null) return emptyConflict;
  const before = (await enrolledMessages(telegram)).at(-1)?.messageId ?? 0;
  const p5 = acceptedAction(
    'messaging P5',
    await propose(session, await planBuy(session, noticeBuy), freshIdentity('messaging-p5')),
  );
  const withButtons = await messageAfter(
    context,
    telegram,
    before,
    (message) => message.buttons.length > 0,
  );
  const noticeBeforeConflict = noticeOf(withButtons ?? undefined);
  context.writeEvidence('messaging-21-before-webhook.json', JSON.stringify(noticeBeforeConflict));
  if (withButtons === null) return emptyConflict;
  const projection = createMessagingObserverProjection(context.writeEvidence);
  await telegram.setWebhook({ url: conflictWebhookUrl });
  const paused = await messageAfter(
    context,
    telegram,
    withButtons.messageId,
    (message) => message.text.includes(pausedLine),
    projection,
  );
  const oldAfter = await messageNamed(
    context,
    telegram,
    withButtons.messageId,
    (message) => message.editedAt !== null && message.buttons.length === 0,
  );
  const duringConflict = await messagingStatus(context);
  context.writeEvidence('messaging-22-status-during-conflict.json', duringConflict.evidence);
  await telegram.deleteWebhook();
  await delay(pausedObservationMilliseconds, context.signal);
  const afterDelete = await messagingStatus(context);
  context.writeEvidence('messaging-23-status-after-webhook-deleted.json', afterDelete.evidence);
  const pausedId = paused?.messageId ?? withButtons.messageId;
  const afterWebhookDeleted = {
    conflictReason: conflictReasonOf(afterDelete.channel),
    noticesWithButtons: (
      await enrolledMessages(telegram, {
        projection,
        previousMessageId: withButtons.messageId,
        phase: 'before_token_replace',
        channel: afterDelete.channel,
      })
    ).filter((message) => message.messageId > pausedId && message.buttons.length > 0).length,
  };
  const replaced = await context.startCli(
    ['messaging', 'telegram', 'token', 'replace', '--bot-token-fd', '3', '--automation'],
    { input: `${context.passphrase}\n`, inputDescriptor: `${replacementBotToken}\n` },
  ).result;
  context.writeEvidence('messaging-24-token-replace.json', commandEvidence(replaced));
  const fresh = await messageAfter(
    context,
    telegram,
    pausedId,
    (message) => message.buttons.length > 0,
  );
  const afterReplace = await messagingStatus(context);
  context.writeEvidence('messaging-25-status-after-replace.json', afterReplace.evidence);
  let freshAnswer: string | null = null;
  if (fresh !== null) {
    const rejected = await telegram.tapButton({
      user: enrolledUser.name,
      message: keyOf(fresh),
      button: 'Reject',
    });
    freshAnswer = await answerOf(context, telegram, rejected.callbackQueryId);
  }
  const settled = await actionSettledIn(context, session, p5.id, ['denied']);
  const conflict: MessagingConflictObservation = {
    noticeBeforeConflict,
    oldNoticeAfterConflict: noticeOf(oldAfter ?? undefined),
    pausedNotice: noticeOf(paused ?? undefined),
    conflictReason: conflictReasonOf(duringConflict.channel),
    afterWebhookDeleted,
    replaceExitCode: replaced.status,
    replaceKind: lastLineKind(replaced.stdout),
    conflictAfterReplace: conflictReasonOf(afterReplace.channel),
    freshNotice: noticeOf(fresh ?? undefined),
    freshAnswer,
    state: settled.state,
    terminalCause: settled.terminalCause,
  };
  context.writeEvidence('messaging-26-conflict.json', JSON.stringify(conflict));
  return conflict;
};

const emptyDisconnect: MessagingDisconnectObservation = {
  noticeBeforeDisconnect: null,
  disconnectExitCode: null,
  disconnectKind: 'not run',
  noticeAfterDisconnect: null,
  channelsAfter: null,
  handlesLeft: null,
  laterTapAnswered: false,
  stateAfterLaterTap: null,
  submitsAfterLaterTap: 0,
};

const unansweredWaitMilliseconds = 10_000;

const handlesLeftIn = (audit: Awaited<ReturnType<typeof exportedAudit>>): number => {
  const effects = (eventType: string, evidence: Readonly<Record<string, string>>) =>
    audit.filter(
      (record) =>
        record.eventType === eventType &&
        Object.entries(evidence).every(([field, value]) => record.evidence[field] === value),
    ).length;
  return (
    effects('messaging.secret-effect.intended', { kind: 'import' }) -
    effects('messaging.secret-effect.removed', {}) -
    effects('messaging.secret-effect.recovered', { state: 'removed' })
  );
};

const disconnectAndTapLater = async (
  context: ScenarioContext,
  telegram: NonNullable<ScenarioContext['telegram']>,
  session: AgentSession | null,
): Promise<MessagingDisconnectObservation> => {
  if (session === null) return emptyDisconnect;
  const before = (await enrolledMessages(telegram)).at(-1)?.messageId ?? 0;
  const p6 = acceptedAction(
    'messaging P6',
    await propose(session, await planBuy(session, noticeBuy), freshIdentity('messaging-p6')),
  );
  const withButtons = await messageAfter(
    context,
    telegram,
    before,
    (message) => message.buttons.length > 0,
  );
  const noticeBeforeDisconnect = noticeOf(withButtons ?? undefined);
  context.writeEvidence(
    'messaging-27-before-disconnect.json',
    JSON.stringify(noticeBeforeDisconnect),
  );
  if (withButtons === null) return emptyDisconnect;
  const disconnected = await runHuman(context, ['messaging', 'telegram', 'disconnect']);
  context.writeEvidence('messaging-28-disconnect.json', commandEvidence(disconnected.result));
  const edited = await messageNamed(context, telegram, withButtons.messageId, (message) =>
    message.text.includes(disconnectedHeading),
  );
  const { result, output } = await runHuman(context, ['messaging', 'status']);
  context.writeEvidence('messaging-29-status-after-disconnect.json', commandEvidence(result));
  const channels = channelsSchema.safeParse(output);
  const laterTap = await telegram.tapButton({
    user: enrolledUser.name,
    message: keyOf(withButtons),
    button: 'Approve',
  });
  const laterAnswer = await settle(
    context.signal,
    async () =>
      (await telegram.readRecord()).callbackQueries.find(
        (entry) => entry.callbackQueryId === laterTap.callbackQueryId && entry.answered,
      ) ?? null,
    unansweredWaitMilliseconds,
  );
  const stateAfterLaterTap = (await readActionDetail(session, p6.id)).state;
  const audit = await exportedAudit(context, 'messaging-30-audit-after-disconnect.json');
  const disconnect: MessagingDisconnectObservation = {
    noticeBeforeDisconnect,
    disconnectExitCode: disconnected.result.status,
    disconnectKind: commandOutputKind(disconnected) ?? 'unparsed',
    noticeAfterDisconnect: noticeOf(edited ?? undefined),
    channelsAfter: channels.success ? channels.data.channels.length : unparsed,
    handlesLeft: audit.some((record) => record.eventType === 'messaging.channel.disconnected')
      ? handlesLeftIn(audit)
      : null,
    laterTapAnswered: laterAnswer !== null,
    stateAfterLaterTap,
    submitsAfterLaterTap: await submitsFor(context, p6.id),
  };
  context.writeEvidence('messaging-31-disconnect.json', JSON.stringify(disconnect));
  return disconnect;
};

const runMessagingDecision = async (
  context: ScenarioContext,
): Promise<readonly InvariantResult[]> => {
  const telegram = context.telegram;
  if (telegram === undefined)
    throw new Error('the messaging-decision scenario needs the Bot API fixture');
  context.rememberSecret(verificationBotToken);
  context.rememberSecret(replacementBotToken);
  context.writeEvidence('messaging-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'messaging-audit-initial.json',
    JSON.stringify({ verified: initialAuditVerified }),
  );
  const connect = context.startCli(
    [
      'messaging',
      'telegram',
      'connect',
      '--bot-token-fd',
      '3',
      '--confirm-account',
      String(enrolledUser.id),
      '--automation',
    ],
    { input: `${context.passphrase}\n`, inputDescriptor: `${verificationBotToken}\n` },
  );
  const startLink = await settle(context.signal, () => startLinkIn(connect.stdout()));
  let stranger: MessagingDecisionObservation['stranger'] = {
    updateConfirmed: false,
    stateAfter: null,
  };
  if (startLink !== null) {
    const { updateId } = await telegram.sendStart({
      user: strangerUser.name,
      payload: wrongCode(startLink.code),
    });
    const confirmed = await settle(context.signal, async () =>
      (await telegram.readRecord()).updates.some(
        (update) => update.updateId === updateId && update.confirmed,
      )
        ? true
        : null,
    );
    const afterStranger = await messagingStatus(context);
    context.writeEvidence('messaging-02-status-after-stranger.json', afterStranger.evidence);
    stranger = {
      updateConfirmed: confirmed === true,
      stateAfter: channelState(afterStranger.channel),
    };
    await telegram.sendStart({ user: enrolledUser.name, payload: startLink.code });
  }
  const connected = await connect.result;
  context.writeEvidence('messaging-03-connect.json', commandEvidence(connected));
  const afterConfirm = await messagingStatus(context);
  context.writeEvidence('messaging-04-status-after-confirm.json', afterConfirm.evidence);
  const record = await telegram.readRecord();
  context.writeEvidence(
    'messaging-05-fixture-requests.json',
    JSON.stringify(record.requests.map((request) => request.method)),
  );
  const repliesSent = record.counters.sendMessage ?? 0;
  const proposed = await proposeAndDecide(context, telegram, channelState(afterConfirm.channel));
  const decisions = await decideFromTelegram(context, telegram, proposed.session);
  const restart = await decideAfterRestart(context, telegram, proposed.session);
  const conflict = await pauseOnWebhookAndReplaceToken(context, telegram, proposed.session);
  const disconnect = await disconnectAndTapLater(context, telegram, proposed.session);
  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'messaging-audit-final.json',
    JSON.stringify({ verified: finalAuditVerified }),
  );
  return messagingDecisionInvariants({
    initialAuditVerified,
    startLink,
    stranger,
    connectExitCode: connected.status,
    connectFinalKind: lastLineKind(connected.stdout),
    statusAfterConfirm: {
      state: channelState(afterConfirm.channel),
      lastSuccessfulPollAt: isUnparsed(afterConfirm.channel)
        ? 'unparsed'
        : (afterConfirm.channel?.lastSuccessfulPollAt ?? null),
    },
    repliesSent,
    proposalNotice: proposed.notice,
    decisions,
    restart,
    conflict,
    disconnect,
    finalAuditVerified,
  });
};

export const messagingDecisionScenario: ScenarioModule = {
  name: 'messaging-decision',
  invariantIds: [
    'messaging-audit-initial-chain',
    'messaging-connect-prints-start-link',
    'messaging-stranger-code-changes-nothing',
    'messaging-enrolled-start-activates-channel',
    'messaging-proposal-notice-without-buttons',
    'messaging-cli-decision-edits-notice',
    'messaging-decisions-replace-notice-with-buttons',
    'messaging-foreign-taps-refused-and-audited',
    'messaging-tap-approve-executes-once',
    'messaging-repeated-tap-changes-nothing',
    'messaging-above-cap-reject-only',
    'messaging-restart-retires-old-buttons',
    'messaging-webhook-conflict-pauses-until-token-replace',
    'messaging-disconnect-leaves-no-handle-and-refuses-later-tap',
    'messaging-audit-final-chain',
  ],
  prerequisites: [],
  entrypoints: [builtVerificationDaemonEntry, builtCliEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'workspace',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    'messaging-01-enrollment.json',
    'messaging-audit-initial.json',
    'messaging-02-status-after-stranger.json',
    'messaging-03-connect.json',
    'messaging-04-status-after-confirm.json',
    'messaging-05-fixture-requests.json',
    'messaging-06-standing-authorization.json',
    'messaging-07-propose.json',
    'messaging-08-notice.json',
    'messaging-09-decide.json',
    'messaging-10-notice-after-decision.json',
    'messaging-11-plain-notice.json',
    'messaging-12-decisions.json',
    'messaging-13-replaced-notice.json',
    'messaging-14-approve.json',
    'messaging-15-repeat.json',
    'messaging-16-above-cap.json',
    'messaging-17-audit-export.json',
    'messaging-18-decision-audit.json',
    'messaging-19-before-restart.json',
    'messaging-20-restart.json',
    'messaging-21-before-webhook.json',
    'messaging-22-status-during-conflict.json',
    'messaging-23-status-after-webhook-deleted.json',
    'messaging-24-token-replace.json',
    'messaging-25-status-after-replace.json',
    'messaging-26-conflict.json',
    'messaging-webhook-before_token_replace.json',
    'messaging-27-before-disconnect.json',
    'messaging-28-disconnect.json',
    'messaging-29-status-after-disconnect.json',
    'messaging-30-audit-after-disconnect.json',
    'messaging-31-disconnect.json',
    'messaging-audit-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: {
    kind: 'verification-entry',
    venueConfiguration: baseVenueConfiguration(),
    telegramConfiguration: {
      bot: {
        id: botId,
        firstName: 'Stendar verification',
        username: botUsername,
        tokenSha256: [verificationBotToken, replacementBotToken].map((token) =>
          createHash('sha256').update(token).digest('hex'),
        ),
      },
      users: [enrolledUser, strangerUser],
    },
  },
  phases: { mutation: runMessagingDecision },
};
