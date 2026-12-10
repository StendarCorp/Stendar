import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as ts from 'typescript';
import { VerificationVenueConfigurationSchema } from '@stendar/verification-venue';
import { TelegramFixtureConfigurationSchema } from '@stendar/verification-venue/telegram';
import { CoinbaseFixtureConfigurationSchema } from '@stendar/verification-venue/coinbase';
import { describe, expect, it } from 'vitest';

import { baseVenueConfiguration } from '../src/financial-support.js';
import { requiredEndStates } from '../src/required-end-states.js';
import { scenarioDeclarationFailures, selectScenarios } from '../src/runner.js';
import {
  connectionCustodyInvariant,
  connectionEnrollmentObservationInvariants,
  connectionEnrollmentObservationScenario,
  type ConnectionEnrollmentObservation,
} from '../src/scenarios/connection-enrollment-observation.js';
import {
  messagingDecisionInvariants,
  messagingDecisionScenario,
  type MessagingDecisionsObservation,
  type MessagingDecisionObservation,
  type MessagingNoticeObservation,
} from '../src/scenarios/messaging-decision.js';
import { productionScenarios } from '../src/scenarios/registry.js';

const serializedEqual = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const scenariosDirectory = fileURLToPath(new URL('../src/scenarios/', import.meta.url));
const registryFile = 'registry.ts';

describe('verify-stendar scenario registry', () => {
  it('imports every other module in the scenarios directory', () => {
    const imported = new Set(
      ts
        .preProcessFile(readFileSync(join(scenariosDirectory, registryFile), 'utf8'))
        .importedFiles.map((file) => file.fileName),
    );
    const unregistered = readdirSync(scenariosDirectory)
      .filter((name) => name.endsWith('.ts') && name !== registryFile)
      .filter((name) => !imported.has(`./${name.replace(/\.ts$/u, '.js')}`));
    expect(unregistered).toEqual([]);
  });

  it('runs the financial fixture scenarios on the verification daemon', () => {
    expect(
      productionScenarios
        .filter((scenario) => scenario.daemon.kind === 'verification-entry')
        .map((scenario) => scenario.name)
        .toSorted(),
    ).toEqual([
      'approval-card',
      'coinbase-exchange-lifecycle',
      'coinbase-market-order',
      'connection-enrollment-observation',
      'emergency-stop',
      'exchange-lifecycle',
      'mcp-stdio-slice',
      'messaging-decision',
      'proposal-decision',
      'standing-authorization',
    ]);
  });

  it('matches the scenario lists in the verify-stendar skill', () => {
    const skill = readFileSync(
      fileURLToPath(new URL('../../../.agents/skills/verify-stendar/SKILL.md', import.meta.url)),
      'utf8',
    );
    const named = (pattern: RegExp) => {
      const match = pattern.exec(skill);
      expect(match, String(pattern)).not.toBeNull();
      return [...(match?.[1] ?? '').matchAll(/`([a-z-]+)`/gu)].map((name) => name[1]).sort();
    };
    const registered = (keep: (scenario: (typeof productionScenarios)[number]) => boolean) =>
      productionScenarios
        .filter(keep)
        .map((scenario) => scenario.name)
        .sort();

    expect(named(/Scenarios on the production entry are (.*?), plus /u)).toEqual(
      registered(
        (scenario) =>
          scenario.daemon.kind === 'production-entry' &&
          scenario.applicability.build !== 'installed',
      ),
    );
    expect(named(/, plus (.*?) on an installed build\./u)).toEqual(
      registered(
        (scenario) =>
          scenario.daemon.kind === 'production-entry' &&
          scenario.applicability.build === 'installed',
      ),
    );
    expect(named(/Scenarios on the verification entry are (.*?)\. /u)).toEqual(
      registered((scenario) => scenario.daemon.kind === 'verification-entry'),
    );
    expect(
      named(/launchers and its bundled Node, plus (.*?), which apply only to installed builds/u),
    ).toEqual(registered((scenario) => scenario.applicability.build === 'installed'));
  });

  it.each(['workspace', 'installed'] as const)(
    'schedules every required Linux end state for a %s CI run against its declared daemon',
    (build) => {
      const selection = selectScenarios({ context: 'ci', os: 'linux', build, root: '.' });
      const required = requiredEndStates.filter(
        (entry) => entry.builds.includes(build) && entry.platforms.includes('linux'),
      );
      expect(required.length).toBeGreaterThan(0);
      expect(scenarioDeclarationFailures(selection.registry)).toEqual([]);
      for (const entry of required) {
        const matching = selection.selected.filter((scenario) => scenario.name === entry.name);
        expect(matching, entry.name).toHaveLength(1);
        expect(matching[0]?.invariantIds.length, entry.name).toBeGreaterThan(0);
      }
    },
  );
});

const passingNotice: MessagingNoticeObservation = {
  text: 'Stendar: a proposal waits for your decision\nBuy 10 BTC-USD\nQuantity: 10\nPlan expires: 2026-10-25T12:15:00.000Z\nDecide with: stendar proposals list',
  buttonRows: 0,
  buttons: [],
  protectContent: true,
  linkPreviewDisabled: true,
  edited: false,
};

const passingEdit: MessagingNoticeObservation = {
  text: 'Stendar: this proposal no longer waits for your decision\nBuy 10 BTC-USD\nResult: Rejected',
  buttonRows: 0,
  buttons: [],
  protectContent: true,
  linkPreviewDisabled: true,
  edited: true,
};

const refusedAnswer = 'This button cannot decide anything.';

const passingDecisions: MessagingDecisionsObservation = {
  decisionsExitCode: 0,
  replacedNotice: {
    ...passingNotice,
    text: 'Stendar: a newer message replaces this one\nBuy 10 BTC-USD',
    edited: true,
  },
  buttonNotice: {
    ...passingNotice,
    text: passingNotice.text.replace(
      'Decide with: stendar proposals list',
      'Tap Approve or Reject, or decide with: stendar proposals list',
    ),
    buttonRows: 1,
    buttons: [['Approve', 'Reject']],
  },
  foreign: {
    strangerAnswer: refusedAnswer,
    otherMessageAnswer: refusedAnswer,
    stateAfter: 'awaiting_approval',
    refusedReasons: ['binding_mismatch', 'not_enrolled_user'],
  },
  approve: {
    answer: 'Approved.',
    state: 'succeeded',
    coverage: 'human_approval',
    submits: 1,
    decisionEvidence: {
      outcome: 'approved_once',
      methodClass: 'messaging-activation',
      channelKind: 'telegram',
      messagingChannelId: `mch_${'a'.repeat(32)}`,
    },
    resultNotice: {
      ...passingEdit,
      text: 'Stendar: this proposal no longer waits for your decision\nBuy 10 BTC-USD\nResult: Approved',
    },
  },
  repeat: {
    answer: 'This proposal was already decided. Nothing changed.',
    submits: 1,
    stateUnchanged: true,
  },
  aboveCap: {
    notice: {
      ...passingNotice,
      text: `${passingNotice.text}\nApprove is not offered here because this plan is above your Telegram approval cap.`,
      buttonRows: 1,
      buttons: [['Reject']],
    },
    answer: 'Rejected.',
    state: 'denied',
    terminalCause: 'rejected',
  },
};

const passingRestart: MessagingDecisionObservation['restart'] = {
  noticeBeforeRestart: passingDecisions.buttonNotice,
  oldAnswer: 'This button no longer works. Use the newest message or stendar proposals list.',
  stateAfterOldTap: 'awaiting_approval',
  oldNoticeAfterRestart: {
    ...passingNotice,
    text: 'Stendar: a newer message replaces this one\nBuy 10 BTC-USD',
    edited: true,
  },
  freshNotice: passingDecisions.buttonNotice,
  freshAnswer: 'Rejected.',
  state: 'denied',
  terminalCause: 'rejected',
};

const pausedText = [
  'Stendar: a proposal waits for your decision',
  'Buy 10 BTC-USD',
  "Telegram decisions are paused because someone else may hold this bot's token.",
  'Revoke the bot token in @BotFather, then run: stendar messaging telegram token replace',
  'Decide with: stendar proposals list',
].join('\n');

const passingConflict: MessagingDecisionObservation['conflict'] = {
  noticeBeforeConflict: passingDecisions.buttonNotice,
  oldNoticeAfterConflict: {
    ...passingNotice,
    text: 'Stendar: a newer message replaces this one\nBuy 10 BTC-USD',
    edited: true,
  },
  pausedNotice: { ...passingNotice, text: pausedText },
  conflictReason: 'webhook_set',
  afterWebhookDeleted: { conflictReason: 'webhook_set', noticesWithButtons: 0 },
  replaceExitCode: 0,
  replaceKind: 'replaced',
  conflictAfterReplace: 'none',
  freshNotice: passingDecisions.buttonNotice,
  freshAnswer: 'Rejected.',
  state: 'denied',
  terminalCause: 'rejected',
};

const passingDisconnect: MessagingDecisionObservation['disconnect'] = {
  noticeBeforeDisconnect: passingDecisions.buttonNotice,
  disconnectExitCode: 0,
  disconnectKind: 'disconnected',
  noticeAfterDisconnect: {
    ...passingNotice,
    text: 'Stendar: Telegram was disconnected, so this message has no buttons\nBuy 10 BTC-USD\nDecide with: stendar proposals list',
    edited: true,
  },
  channelsAfter: 0,
  handlesLeft: 0,
  laterTapAnswered: false,
  stateAfterLaterTap: 'awaiting_approval',
  submitsAfterLaterTap: 0,
};

const passingMessaging: MessagingDecisionObservation = {
  initialAuditVerified: true,
  startLink: {
    link: 'https://t.me/stendar_verify_bot?start=AbCdEfGhIjKlMnOpQrStUv',
    manualStart: '/start AbCdEfGhIjKlMnOpQrStUv',
    code: 'AbCdEfGhIjKlMnOpQrStUv',
    botUsername: 'stendar_verify_bot',
  },
  stranger: { updateConfirmed: true, stateAfter: 'awaiting_start' },
  connectExitCode: 0,
  connectFinalKind: 'confirmed',
  statusAfterConfirm: { state: 'active', lastSuccessfulPollAt: '2026-10-25T12:00:05.000Z' },
  repliesSent: 0,
  proposalNotice: {
    grantRequestKind: 'standing-authorization-created',
    proposedState: 'awaiting_approval',
    noticesAfterProposal: [passingNotice],
    decideExitCode: 0,
    noticesAfterDecision: [passingEdit],
  },
  decisions: passingDecisions,
  restart: passingRestart,
  conflict: passingConflict,
  disconnect: passingDisconnect,
  finalAuditVerified: true,
};

const withConflict = (
  change: Partial<MessagingDecisionObservation['conflict']>,
): MessagingDecisionObservation => ({
  ...passingMessaging,
  conflict: { ...passingConflict, ...change },
});

const withDisconnect = (
  change: Partial<MessagingDecisionObservation['disconnect']>,
): MessagingDecisionObservation => ({
  ...passingMessaging,
  disconnect: { ...passingDisconnect, ...change },
});

const withRestart = (
  change: Partial<MessagingDecisionObservation['restart']>,
): MessagingDecisionObservation => ({
  ...passingMessaging,
  restart: { ...passingRestart, ...change },
});

const withDecisions = <Key extends keyof MessagingDecisionsObservation>(
  key: Key,
  change: MessagingDecisionsObservation[Key],
): MessagingDecisionObservation => ({
  ...passingMessaging,
  decisions: { ...passingDecisions, [key]: change },
});

const withNotice = (
  change: Partial<MessagingDecisionObservation['proposalNotice']>,
): MessagingDecisionObservation => ({
  ...passingMessaging,
  proposalNotice: { ...passingMessaging.proposalNotice, ...change },
});

const statusOf = (results: ReturnType<typeof messagingDecisionInvariants>, id: string) =>
  results.find((result) => result.id === id)?.status;

describe('messaging-decision scenario', () => {
  it('declares a verification-entry scenario whose venue and Telegram fixture configurations the fixture schemas accept, that passes the runner declaration rules and runs before standing-authorization', () => {
    expect(scenarioDeclarationFailures([messagingDecisionScenario])).toEqual([]);
    expect(scenarioDeclarationFailures(productionScenarios)).toEqual([]);
    const { daemon } = messagingDecisionScenario;
    expect(daemon.kind).toBe('verification-entry');
    if (daemon.kind !== 'verification-entry') return;
    expect(VerificationVenueConfigurationSchema.safeParse(daemon.venueConfiguration).success).toBe(
      true,
    );
    const telegram = TelegramFixtureConfigurationSchema.safeParse(daemon.telegramConfiguration);
    expect(telegram.success).toBe(true);
    expect(telegram.data?.users.map((user) => user.name)).toEqual(['enrolled', 'stranger']);
    const names = productionScenarios.map((scenario) => scenario.name);
    expect(names).toContain('messaging-decision');
    expect(names.indexOf('messaging-decision')).toBeLessThan(
      names.indexOf('standing-authorization'),
    );
  });

  it('reports every declared invariant as passed for a passing observation, in declaration order', () => {
    const results = messagingDecisionInvariants(passingMessaging);
    expect(results.map((result) => result.id)).toEqual(messagingDecisionScenario.invariantIds);
    expect(results.every((result) => result.status === 'passed')).toBe(true);
  });

  it.each([
    {
      broken: 'a connect that printed no start link',
      observation: { ...passingMessaging, startLink: null },
      id: 'messaging-connect-prints-start-link',
    },
    {
      broken: 'a link that does not carry the start code',
      observation: {
        ...passingMessaging,
        startLink: { ...passingMessaging.startLink!, link: 'https://t.me/stendar_verify_bot' },
      },
      id: 'messaging-connect-prints-start-link',
    },
    {
      broken: "a stranger's code the poller never consumed",
      observation: {
        ...passingMessaging,
        stranger: { updateConfirmed: false, stateAfter: 'awaiting_start' },
      },
      id: 'messaging-stranger-code-changes-nothing',
    },
    {
      broken: "a stranger's code that moved the channel",
      observation: {
        ...passingMessaging,
        stranger: { updateConfirmed: true, stateAfter: 'awaiting_confirmation' },
      },
      id: 'messaging-stranger-code-changes-nothing',
    },
    {
      broken: 'a reply sent to anyone',
      observation: { ...passingMessaging, repliesSent: 1 },
      id: 'messaging-stranger-code-changes-nothing',
    },
    {
      broken: 'a connect that did not confirm',
      observation: {
        ...passingMessaging,
        connectExitCode: 2,
        connectFinalKind: 'account_mismatch',
      },
      id: 'messaging-enrolled-start-activates-channel',
    },
    {
      broken: 'a status that is not active after confirmation',
      observation: {
        ...passingMessaging,
        statusAfterConfirm: { state: 'awaiting_confirmation', lastSuccessfulPollAt: null },
      },
      id: 'messaging-enrolled-start-activates-channel',
    },
    {
      broken: 'a standing authorization that was not created',
      observation: withNotice({ grantRequestKind: 'exit 2' }),
      id: 'messaging-proposal-notice-without-buttons',
    },
    {
      broken: 'a proposal that did not wait for approval',
      observation: withNotice({ proposedState: 'scheduled' }),
      id: 'messaging-proposal-notice-without-buttons',
    },
    {
      broken: 'no notice for the waiting proposal',
      observation: withNotice({ noticesAfterProposal: [] }),
      id: 'messaging-proposal-notice-without-buttons',
    },
    {
      broken: 'two notices for one proposal',
      observation: withNotice({ noticesAfterProposal: [passingNotice, passingNotice] }),
      id: 'messaging-proposal-notice-without-buttons',
    },
    {
      broken: 'a notice with buttons',
      observation: withNotice({ noticesAfterProposal: [{ ...passingNotice, buttonRows: 1 }] }),
      id: 'messaging-proposal-notice-without-buttons',
    },
    {
      broken: 'a notice that does not name the list command',
      observation: withNotice({
        noticesAfterProposal: [{ ...passingNotice, text: 'Stendar: a proposal waits' }],
      }),
      id: 'messaging-proposal-notice-without-buttons',
    },
    {
      broken: 'a notice that shows the account identifier',
      observation: withNotice({
        noticesAfterProposal: [
          { ...passingNotice, text: `${passingNotice.text}\nAccount: acct-1` },
        ],
      }),
      id: 'messaging-proposal-notice-without-buttons',
    },
    {
      broken: 'a notice that is not protected',
      observation: withNotice({
        noticesAfterProposal: [{ ...passingNotice, protectContent: false }],
      }),
      id: 'messaging-proposal-notice-without-buttons',
    },
    {
      broken: 'a notice with link previews left on',
      observation: withNotice({
        noticesAfterProposal: [{ ...passingNotice, linkPreviewDisabled: null }],
      }),
      id: 'messaging-proposal-notice-without-buttons',
    },
    {
      broken: 'a CLI decision that failed',
      observation: withNotice({ decideExitCode: 2 }),
      id: 'messaging-cli-decision-edits-notice',
    },
    {
      broken: 'a notice left unedited after the decision',
      observation: withNotice({ noticesAfterDecision: [passingNotice] }),
      id: 'messaging-cli-decision-edits-notice',
    },
    {
      broken: 'an edit that does not show the rejection',
      observation: withNotice({
        noticesAfterDecision: [{ ...passingEdit, text: 'Stendar: this proposal ended' }],
      }),
      id: 'messaging-cli-decision-edits-notice',
    },
    {
      broken: 'a second message sent instead of an edit',
      observation: withNotice({ noticesAfterDecision: [passingNotice, passingEdit] }),
      id: 'messaging-cli-decision-edits-notice',
    },
    {
      broken: 'a decisions command that failed',
      observation: withDecisions('decisionsExitCode', 2),
      id: 'messaging-decisions-replace-notice-with-buttons',
    },
    {
      broken: 'a replacement notice without Approve',
      observation: withDecisions('buttonNotice', {
        ...passingNotice,
        buttonRows: 1,
        buttons: [['Reject']],
      }),
      id: 'messaging-decisions-replace-notice-with-buttons',
    },
    {
      broken: 'an old notice that keeps its buttons',
      observation: withDecisions('replacedNotice', {
        ...passingNotice,
        edited: true,
        buttonRows: 1,
        buttons: [['Approve', 'Reject']],
      }),
      id: 'messaging-decisions-replace-notice-with-buttons',
    },
    {
      broken: 'an old notice that was never edited',
      observation: withDecisions('replacedNotice', passingNotice),
      id: 'messaging-decisions-replace-notice-with-buttons',
    },
    {
      broken: "a stranger's tap answered with state",
      observation: withDecisions('foreign', {
        ...passingDecisions.foreign,
        strangerAnswer: 'This proposal was already decided. Nothing changed.',
      }),
      id: 'messaging-foreign-taps-refused-and-audited',
    },
    {
      broken: 'a tap on another message that decided the proposal',
      observation: withDecisions('foreign', {
        ...passingDecisions.foreign,
        stateAfter: 'scheduled',
      }),
      id: 'messaging-foreign-taps-refused-and-audited',
    },
    {
      broken: 'refused taps that were never audited',
      observation: withDecisions('foreign', {
        ...passingDecisions.foreign,
        refusedReasons: ['not_enrolled_user'],
      }),
      id: 'messaging-foreign-taps-refused-and-audited',
    },
    {
      broken: 'an approval that submitted twice',
      observation: withDecisions('approve', { ...passingDecisions.approve, submits: 2 }),
      id: 'messaging-tap-approve-executes-once',
    },
    {
      broken: 'an approval left waiting',
      observation: withDecisions('approve', {
        ...passingDecisions.approve,
        state: 'awaiting_approval',
      }),
      id: 'messaging-tap-approve-executes-once',
    },
    {
      broken: 'an approval audited with the session method class',
      observation: withDecisions('approve', {
        ...passingDecisions.approve,
        decisionEvidence: { outcome: 'approved_once', methodClass: 'secret-knowledge' },
      }),
      id: 'messaging-tap-approve-executes-once',
    },
    {
      broken: 'an approved message that keeps its buttons',
      observation: withDecisions('approve', {
        ...passingDecisions.approve,
        resultNotice: { ...passingEdit, buttonRows: 1, buttons: [['Approve', 'Reject']] },
      }),
      id: 'messaging-tap-approve-executes-once',
    },
    {
      broken: 'a repeated tap that submitted again',
      observation: withDecisions('repeat', { ...passingDecisions.repeat, submits: 2 }),
      id: 'messaging-repeated-tap-changes-nothing',
    },
    {
      broken: 'a repeated tap not reported as already decided',
      observation: withDecisions('repeat', { ...passingDecisions.repeat, answer: 'Approved.' }),
      id: 'messaging-repeated-tap-changes-nothing',
    },
    {
      broken: 'a plan above the cap offered Approve',
      observation: withDecisions('aboveCap', {
        ...passingDecisions.aboveCap,
        notice: { ...passingNotice, buttonRows: 1, buttons: [['Approve', 'Reject']] },
      }),
      id: 'messaging-above-cap-reject-only',
    },
    {
      broken: 'a Reject tap that left the plan waiting',
      observation: withDecisions('aboveCap', {
        ...passingDecisions.aboveCap,
        state: 'awaiting_approval',
        terminalCause: null,
      }),
      id: 'messaging-above-cap-reject-only',
    },
    {
      broken: 'no message with buttons before the restart',
      observation: withRestart({ noticeBeforeRestart: null }),
      id: 'messaging-restart-retires-old-buttons',
    },
    {
      broken: 'an old Approve tap that decided after the restart',
      observation: withRestart({ oldAnswer: 'Approved.', stateAfterOldTap: 'scheduled' }),
      id: 'messaging-restart-retires-old-buttons',
    },
    {
      broken: 'an old tap answered as retired that still moved the proposal',
      observation: withRestart({ stateAfterOldTap: 'scheduled' }),
      id: 'messaging-restart-retires-old-buttons',
    },
    {
      broken: 'an old message that kept its buttons after the restart',
      observation: withRestart({ oldNoticeAfterRestart: passingDecisions.buttonNotice }),
      id: 'messaging-restart-retires-old-buttons',
    },
    {
      broken: 'no fresh message with buttons after the restart',
      observation: withRestart({ freshNotice: null }),
      id: 'messaging-restart-retires-old-buttons',
    },
    {
      broken: 'a fresh Reject tap that did not decide',
      observation: withRestart({
        freshAnswer:
          'This button no longer works. Use the newest message or stendar proposals list.',
        state: 'awaiting_approval',
        terminalCause: null,
      }),
      id: 'messaging-restart-retires-old-buttons',
    },
    {
      broken: 'no message with buttons before the webhook was set',
      observation: withConflict({ noticeBeforeConflict: null }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'an old message that kept its buttons after the webhook was set',
      observation: withConflict({ oldNoticeAfterConflict: passingDecisions.buttonNotice }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'no paused message naming the token replace step',
      observation: withConflict({ pausedNotice: passingNotice }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'a paused message that carries buttons',
      observation: withConflict({
        pausedNotice: { ...passingDecisions.buttonNotice!, text: pausedText },
      }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'a status that shows no webhook conflict',
      observation: withConflict({ conflictReason: null }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'decisions that resumed when the webhook went away without a token replace',
      observation: withConflict({
        afterWebhookDeleted: { conflictReason: null, noticesWithButtons: 1 },
      }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'a token replace that failed',
      observation: withConflict({ replaceExitCode: 2, replaceKind: 'webhook_set' }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'a conflict that the token replace did not clear',
      observation: withConflict({ conflictAfterReplace: 'detected' }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'no fresh message with buttons after the token replace',
      observation: withConflict({ freshNotice: null }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'a fresh Reject tap that did not decide after the token replace',
      observation: withConflict({
        freshAnswer: null,
        state: 'awaiting_approval',
        terminalCause: null,
      }),
      id: 'messaging-webhook-conflict-pauses-until-token-replace',
    },
    {
      broken: 'a disconnect that failed',
      observation: withDisconnect({ disconnectExitCode: 2, disconnectKind: 'not_active' }),
      id: 'messaging-disconnect-leaves-no-handle-and-refuses-later-tap',
    },
    {
      broken: 'a message that kept its buttons after the disconnect',
      observation: withDisconnect({ noticeAfterDisconnect: passingDecisions.buttonNotice }),
      id: 'messaging-disconnect-leaves-no-handle-and-refuses-later-tap',
    },
    {
      broken: 'a channel still listed after the disconnect',
      observation: withDisconnect({ channelsAfter: 1 }),
      id: 'messaging-disconnect-leaves-no-handle-and-refuses-later-tap',
    },
    {
      broken: 'a custody handle left after the disconnect',
      observation: withDisconnect({ handlesLeft: 1 }),
      id: 'messaging-disconnect-leaves-no-handle-and-refuses-later-tap',
    },
    {
      broken: 'a later tap that was answered',
      observation: withDisconnect({ laterTapAnswered: true }),
      id: 'messaging-disconnect-leaves-no-handle-and-refuses-later-tap',
    },
    {
      broken: 'a later tap that decided the proposal',
      observation: withDisconnect({ stateAfterLaterTap: 'succeeded', submitsAfterLaterTap: 1 }),
      id: 'messaging-disconnect-leaves-no-handle-and-refuses-later-tap',
    },
    {
      broken: 'an audit chain that did not verify at the start',
      observation: { ...passingMessaging, initialAuditVerified: false },
      id: 'messaging-audit-initial-chain',
    },
    {
      broken: 'an audit chain that did not verify at the end',
      observation: { ...passingMessaging, finalAuditVerified: false },
      id: 'messaging-audit-final-chain',
    },
  ])('fails $id for $broken', ({ observation, id }) => {
    expect(statusOf(messagingDecisionInvariants(observation), id)).toBe('failed');
  });
});

const portfolioUuid = '3c9f1a52-7d4e-4b8a-9e61-2f0d8c4b7a13';
const balance = (asset: string, available: string, observationId: string) => ({
  asset,
  available,
  held: '0',
  executionPosture: 'verification_fixture',
  observationId,
});
const balancesA = [balance('BTC', '0.5', 'obs-btc-1'), balance('USD', '120.25', 'obs-usd-1')];
const balancesB = [balance('BTC', '0.75', 'obs-btc-2'), balance('USD', '120.25', 'obs-usd-1')];
const auditAfterEnrollment = [
  'connections.enrollment-request.created',
  'connections.fulfillment.committed',
  'books.connection-observation.published',
];

const passingConnection: ConnectionEnrollmentObservation = {
  initialAuditVerified: true,
  request: { kind: 'accepted', state: 'pending', humanConnections: 0 },
  transferRefusal: {
    exitCode: 2,
    kind: 'failed',
    reason: 'credential_can_transfer',
    requestState: 'pending',
    humanConnections: 0,
  },
  fulfillment: {
    exitCode: 0,
    kind: 'accepted',
    transferOverride: true,
    warnings: ['key_can_transfer', 'shared_key_risk'],
    connectionState: 'active',
    providerAccountRef: portfolioUuid,
    accountKind: 'DEFAULT',
    requestState: 'fulfilled',
    requestConnectionMatches: true,
  },
  enrollmentBalances: balancesA,
  idempotent: {
    refreshKind: 'accepted',
    balancesBefore: balancesA,
    balances: balancesA,
    auditBefore: auditAfterEnrollment,
    auditAfter: auditAfterEnrollment,
  },
  change: {
    refreshKind: 'accepted',
    balancesBefore: balancesA,
    balances: balancesB,
    auditBefore: auditAfterEnrollment,
    auditAfter: [...auditAfterEnrollment, 'books.connection-observation.published'],
  },
  agentView: {
    kind: 'visible',
    view: 'agent',
    fields: [
      'accountId',
      'accountKind',
      'blockedReason',
      'canTrade',
      'connectionId',
      'connectorId',
      'connectorRevision',
      'providerAccountRef',
      'rail',
      'settlementAsset',
      'state',
      'version',
    ],
  },
  disconnect: {
    kind: 'accepted',
    state: 'disconnected',
    requestsAtDisconnect: 8,
    requestsAfterSettle: 8,
  },
  finalAuditVerified: true,
};

describe('connection-enrollment-observation scenario', () => {
  it('declares a registered verification-entry scenario on the base venue with a Coinbase fixture for a key that can transfer funds, whose five snapshots are A, A, A, A, and a B that changes one asset, and one P-256 public key that the fixture schema accepts', () => {
    expect(scenarioDeclarationFailures([connectionEnrollmentObservationScenario])).toEqual([]);
    expect(productionScenarios).toContain(connectionEnrollmentObservationScenario);
    expect(connectionEnrollmentObservationScenario.applicability.build).toBe('any');
    const { daemon } = connectionEnrollmentObservationScenario;
    expect(daemon.kind).toBe('verification-entry');
    if (daemon.kind !== 'verification-entry') return;
    expect(daemon.venueConfiguration).toEqual(baseVenueConfiguration());
    const coinbase = CoinbaseFixtureConfigurationSchema.safeParse(daemon.coinbaseConfiguration);
    expect(coinbase.success).toBe(true);
    expect(coinbase.data?.keys).toHaveLength(1);
    expect(coinbase.data?.portfolio).toEqual({ uuid: portfolioUuid, type: 'DEFAULT' });
    expect(coinbase.data?.permissions.canTransfer).toBe(true);
    const [first, second, third, fourth, changed] = coinbase.data?.balances ?? [];
    expect(coinbase.data?.balances).toHaveLength(5);
    expect([second, third, fourth]).toEqual([first, first, first]);
    expect(
      changed?.filter((account, index) => serializedEqual(account, first?.[index]) === false),
    ).toHaveLength(1);
  });

  it('declares every end state 4 invariant ID in the ticket order, with the transfer refusal before the fulfillment, the transfer override after it, and the custody check last', () => {
    expect(connectionEnrollmentObservationScenario.invariantIds).toEqual([
      'connection-request-inert',
      'connection-transfer-key-refused',
      'connection-fulfillment-atomic',
      'connection-transfer-override-recorded',
      'connection-observation-coherent-snapshot',
      'connection-observation-idempotent',
      'connection-observation-change-publishes-once',
      'connection-agent-view-limited',
      'connection-disconnect-removes-key',
      'audit-intact',
      'connection-custody-empty',
    ]);
  });

  it('passes every mutation invariant, in declaration order, for the worked enrollment, refresh, agent read, and disconnect', () => {
    const results = connectionEnrollmentObservationInvariants(passingConnection);
    expect(results.map((result) => result.id)).toEqual(
      connectionEnrollmentObservationScenario.invariantIds.slice(0, -1),
    );
    expect(results.filter((result) => result.status !== 'passed')).toEqual([]);
  });

  it.each([
    {
      broken: 'a request that is not pending',
      observation: {
        ...passingConnection,
        request: { ...passingConnection.request, state: 'claimed' },
      },
      id: 'connection-request-inert',
    },
    {
      broken: 'a human list that already holds a connection',
      observation: {
        ...passingConnection,
        request: { ...passingConnection.request, humanConnections: 1 },
      },
      id: 'connection-request-inert',
    },
    {
      broken: 'a fulfillment without the override that connected the key that can transfer funds',
      observation: {
        ...passingConnection,
        transferRefusal: {
          ...passingConnection.transferRefusal,
          exitCode: 0,
          kind: 'accepted',
          reason: null,
        },
      },
      id: 'connection-transfer-key-refused',
    },
    {
      broken: 'a refusal for a reason other than the transfer permission',
      observation: {
        ...passingConnection,
        transferRefusal: { ...passingConnection.transferRefusal, reason: 'credential_rejected' },
      },
      id: 'connection-transfer-key-refused',
    },
    {
      broken: 'a refusal that left a connection behind',
      observation: {
        ...passingConnection,
        transferRefusal: { ...passingConnection.transferRefusal, humanConnections: 1 },
      },
      id: 'connection-transfer-key-refused',
    },
    {
      broken: 'a refusal that ended the request',
      observation: {
        ...passingConnection,
        transferRefusal: { ...passingConnection.transferRefusal, requestState: 'declined' },
      },
      id: 'connection-transfer-key-refused',
    },
    {
      broken: 'an override connection that does not record the transfer override',
      observation: {
        ...passingConnection,
        fulfillment: { ...passingConnection.fulfillment, transferOverride: false },
      },
      id: 'connection-transfer-override-recorded',
    },
    {
      broken: 'an override connection without the transfer warning',
      observation: {
        ...passingConnection,
        fulfillment: { ...passingConnection.fulfillment, warnings: ['shared_key_risk'] },
      },
      id: 'connection-transfer-override-recorded',
    },
    {
      broken: 'a fulfillment that left the connection inactive',
      observation: {
        ...passingConnection,
        fulfillment: { ...passingConnection.fulfillment, connectionState: 'blocked' },
      },
      id: 'connection-fulfillment-atomic',
    },
    {
      broken: 'a connection bound to another portfolio',
      observation: {
        ...passingConnection,
        fulfillment: {
          ...passingConnection.fulfillment,
          providerAccountRef: '9a7d2c1e-3b4f-4e8a-8c2d-1f0e9d8c7b6a',
        },
      },
      id: 'connection-fulfillment-atomic',
    },
    {
      broken: 'a request left pending after fulfillment',
      observation: {
        ...passingConnection,
        fulfillment: { ...passingConnection.fulfillment, requestState: 'pending' },
      },
      id: 'connection-fulfillment-atomic',
    },
    {
      broken: 'an enrollment snapshot missing a fixture balance',
      observation: { ...passingConnection, enrollmentBalances: balancesA.slice(0, 1) },
      id: 'connection-observation-coherent-snapshot',
    },
    {
      broken: 'an enrollment balance with paper posture',
      observation: {
        ...passingConnection,
        enrollmentBalances: [{ ...balancesA[0]!, executionPosture: 'paper' }, balancesA[1]!],
      },
      id: 'connection-observation-coherent-snapshot',
    },
    {
      broken: 'an unchanged refresh that wrote a new balance row',
      observation: {
        ...passingConnection,
        idempotent: {
          ...passingConnection.idempotent,
          balances: [balance('BTC', '0.5', 'obs-btc-9'), balancesA[1]!],
        },
      },
      id: 'connection-observation-idempotent',
    },
    {
      broken: 'an unchanged refresh that appended an audit record',
      observation: {
        ...passingConnection,
        idempotent: {
          ...passingConnection.idempotent,
          auditAfter: [...auditAfterEnrollment, 'books.connection-observation.published'],
        },
      },
      id: 'connection-observation-idempotent',
    },
    {
      broken: 'a change refresh that did not publish the changed balance',
      observation: {
        ...passingConnection,
        change: { ...passingConnection.change, balances: balancesA },
      },
      id: 'connection-observation-change-publishes-once',
    },
    {
      broken: 'a change refresh that republished the unchanged balance',
      observation: {
        ...passingConnection,
        change: {
          ...passingConnection.change,
          balances: [balancesB[0]!, balance('USD', '120.25', 'obs-usd-2')],
        },
      },
      id: 'connection-observation-change-publishes-once',
    },
    {
      broken: 'a change refresh that published twice',
      observation: {
        ...passingConnection,
        change: {
          ...passingConnection.change,
          auditAfter: [
            ...auditAfterEnrollment,
            'books.connection-observation.published',
            'books.connection-observation.published',
          ],
        },
      },
      id: 'connection-observation-change-publishes-once',
    },
    {
      broken: 'an agent read that returns the human view',
      observation: {
        ...passingConnection,
        agentView: { ...passingConnection.agentView, view: 'human' },
      },
      id: 'connection-agent-view-limited',
    },
    {
      broken: 'an agent view that carries the observation',
      observation: {
        ...passingConnection,
        agentView: {
          ...passingConnection.agentView,
          fields: [...passingConnection.agentView.fields, 'observation'],
        },
      },
      id: 'connection-agent-view-limited',
    },
    {
      broken: 'a disconnect that left the connection active',
      observation: {
        ...passingConnection,
        disconnect: { ...passingConnection.disconnect, state: 'active' },
      },
      id: 'connection-disconnect-removes-key',
    },
    {
      broken: 'a fixture request after the disconnect',
      observation: {
        ...passingConnection,
        disconnect: { ...passingConnection.disconnect, requestsAfterSettle: 10 },
      },
      id: 'connection-disconnect-removes-key',
    },
    {
      broken: 'a final audit chain that does not verify',
      observation: { ...passingConnection, finalAuditVerified: false },
      id: 'audit-intact',
    },
  ])('fails only $id for $broken', ({ observation, id }) => {
    const results = connectionEnrollmentObservationInvariants(observation);
    expect(
      results.filter((result) => result.status === 'failed').map((result) => result.id),
    ).toEqual([id]);
  });

  it('passes the custody check for no handle after stop and fails it naming the count otherwise, without naming a handle', () => {
    expect(connectionCustodyInvariant(0)).toEqual({
      id: 'connection-custody-empty',
      status: 'passed',
    });
    expect(connectionCustodyInvariant(1)).toEqual({
      id: 'connection-custody-empty',
      status: 'failed',
      detail: 'custody listed 1 provider-credential handles after stop, expected none',
    });
  });
});
