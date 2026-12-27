import {
  HELD_ACTION_TEXT,
  newStopNeededText,
  stoppedText,
} from '@stendar/control/contracts/emergency-answers';
import {
  TERMINAL_CODE_ATTEMPTS,
  type DecisionMaterial,
  type PhoneDecisionOutcomes,
  type WaitingProposalSummary,
} from '@stendar/paired-phone-protocol';

import type { LinkStatus } from './paired-link.js';
import type { CodeEntry, PairingFailure, PairingProgress } from './pairing.js';
import type { NotificationsSupport, SubscribeFailure } from './notifications.js';
import type { PasskeyFailureReason } from './passkey.js';
import { proposalTerms, waitingProposalRow } from './terms.js';

const LEGAL_LINKS = [
  { label: 'Privacy policy', href: 'https://stendar.com/legal/privacy' },
  { label: 'Terms', href: 'https://stendar.com/legal/terms' },
] as const;

type StoredState = 'none' | 'unusable' | 'paired';

type LinkProblem = 'none' | 'invalid' | 'unsupported';

export type LinkOffer =
  | { readonly kind: 'new-pairing' }
  | { readonly kind: 'other-relay'; readonly relayHost: string };

type ProposalList =
  | { readonly kind: 'loading' | 'refused' }
  | {
      readonly kind: 'listed';
      readonly proposals: readonly WaitingProposalSummary[];
      readonly unreadable: number;
    };

export type PasskeyFailure =
  | PasskeyFailureReason
  | 'already-registered'
  | 'challenge-refused'
  | 'refused'
  | 'unanswered';

export type DecisionOutcome = 'approve' | 'reject';

export type DecisionFailure =
  | PasskeyFailureReason
  | 'passkey-missing'
  | 'not-allowed-here'
  | 'emergency-stop'
  | 'stale'
  | 'challenge-rejected'
  | 'assertion-rejected'
  | 'clock-uncertain'
  | 'refused'
  | 'unanswered';

type DecisionView =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'deciding';
      readonly actionId: string;
      readonly outcome: DecisionOutcome;
    }
  | {
      readonly kind: 'decided';
      readonly actionId: string;
      readonly outcome: 'approved_once' | 'rejected';
      readonly title: string;
    }
  | {
      readonly kind: 'failed';
      readonly actionId: string;
      readonly outcome: DecisionOutcome;
      readonly reason: DecisionFailure;
    };

type StopView =
  | { readonly kind: 'none' | 'asking' | 'stopping' | 'lifted' }
  | { readonly kind: 'stopped'; readonly cancelled: number | null }
  | { readonly kind: 'failed'; readonly reason: 'refused' | 'unanswered' };

type PasskeyView =
  | { readonly kind: 'missing' | 'registering' | 'registered' }
  | { readonly kind: 'failed'; readonly reason: PasskeyFailure };

type NotificationsProblem = SubscribeFailure | 'refused' | 'unanswered';

export type NotificationsView =
  | { readonly kind: 'reading' | 'changing' }
  | { readonly kind: 'unavailable'; readonly reason: Exclude<NotificationsSupport, 'supported'> }
  | { readonly kind: 'off' | 'on'; readonly problem: NotificationsProblem | null };

type WithheldApproval = 'emergency_stop' | 'unavailable';

export type OpenedProposal =
  | {
      readonly kind: 'gone' | 'stopped' | 'unreadable';
      readonly actionId: string;
    }
  | {
      readonly kind: 'reading' | 'unanswered';
      readonly actionId: string;
      readonly canReject: boolean;
    }
  | {
      readonly kind: 'shown';
      readonly actionId: string;
      readonly material: DecisionMaterial;
      readonly outcomes: PhoneDecisionOutcomes;
      readonly withheld: WithheldApproval | null;
    };

export interface PairedView {
  readonly link: LinkStatus;
  readonly storageKept: boolean | null;
  readonly passkey: PasskeyView;
  readonly notifications: NotificationsView;
  readonly proposals: ProposalList;
  readonly opened: OpenedProposal | null;
  readonly decision: DecisionView;
  readonly stop: StopView;
  readonly offer: LinkOffer | null;
}

export type Screen =
  | { readonly kind: 'opening' }
  | {
      readonly kind: 'unpaired';
      readonly stored: Exclude<StoredState, 'paired'>;
      readonly link: LinkProblem;
    }
  | { readonly kind: 'other-relay'; readonly relayHost: string }
  | {
      readonly kind: 'ready-to-pair';
      readonly relayHost: string;
      readonly stored: StoredState;
      readonly separateHomeScreenStorage: boolean;
    }
  | { readonly kind: 'pairing'; readonly progress: PairingProgress }
  | {
      readonly kind: 'pairing-failed';
      readonly reason: PairingFailure | 'not-stored';
      readonly codeSent: boolean;
      readonly stored: StoredState;
    }
  | { readonly kind: 'paired'; readonly view: PairedView }
  | { readonly kind: 'broken'; readonly message: string; readonly revoke: boolean };

export interface Actions {
  readonly useLink: (text: string) => void;
  readonly pair: () => void;
  readonly enterCode: (text: string) => void;
  readonly pairNewLink: () => void;
  readonly resume: () => void;
  readonly registerPasskey: () => void;
  readonly turnOnNotifications: () => void;
  readonly turnOffNotifications: () => void;
  readonly refresh: () => void;
  readonly openProposal: (actionId: string) => void;
  readonly closeProposal: () => void;
  readonly decide: (actionId: string, outcome: DecisionOutcome) => void;
  readonly askStop: () => void;
  readonly cancelStop: () => void;
  readonly stopEverything: () => void;
}

type Child = Node | string;

const element = <Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag,
  attributes: Readonly<Record<string, string>>,
  ...children: readonly Child[]
): HTMLElementTagNameMap[Tag] => {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
};

const heading = (text: string): HTMLElement => element('h2', {}, text);
const paragraph = (...children: readonly Child[]): HTMLElement => element('p', {}, ...children);
const notice = (...children: readonly Child[]): HTMLElement =>
  element('p', { class: 'notice' }, ...children);
const command = (text: string): HTMLElement => element('code', {}, text);

const button = (
  onClick: () => void,
  attributes: Readonly<Record<string, string>>,
  ...children: readonly Child[]
): HTMLButtonElement => {
  const node = element('button', { type: 'button', ...attributes }, ...children);
  node.addEventListener('click', onClick);
  return node;
};

const revokeAndPairAgain = (): HTMLElement =>
  paragraph(
    'At the terminal, revoke the old phone with ',
    command('stendar relay devices revoke <channel ID>'),
    ', then pair again.',
  );

const keyGoneIfPairedBefore = (): readonly Node[] => [
  paragraph(
    "If you paired this phone before, the browser cleared this page's storage and the key is gone.",
  ),
  revokeAndPairAgain(),
];

const keyUnusable = (): readonly Node[] => [
  paragraph('This page can no longer use the key it stored, so the key is gone.'),
  revokeAndPairAgain(),
];

const maybePairedAlready = (): readonly Node[] => [
  paragraph('Stendar may count this phone as paired already.'),
  revokeAndPairAgain(),
];

const pastedLinkEntry = (actions: Actions): readonly Node[] => {
  const input = element('input', {
    id: 'pairing-link',
    type: 'url',
    autocomplete: 'off',
    'aria-label': 'Pairing link',
    placeholder: 'Pairing link',
  });
  return [
    input,
    button(
      () => {
        actions.useLink(input.value);
      },
      { id: 'use-link' },
      'Use this link',
    ),
  ];
};

const pairingInstructions = (actions: Actions): readonly Node[] => [
  paragraph(
    'To pair, run ',
    command('stendar relay pair'),
    ' at the terminal and open the link it shows on this phone. You can also paste the link here.',
  ),
  ...pastedLinkEntry(actions),
];

const pairingAgainInstructions = (actions: Actions): readonly Node[] => [
  paragraph('Run ', command('stendar relay pair'), ' again and paste the new link here.'),
  ...pastedLinkEntry(actions),
];

const linkProblem: Readonly<Record<LinkProblem, () => readonly Node[]>> = {
  none: () => [],
  invalid: () => [
    paragraph(
      'This pairing link is not complete. Open the whole link that ',
      command('stendar relay pair'),
      ' shows.',
    ),
  ],
  unsupported: () => [
    paragraph('This page cannot read this pairing link. Another release of Stendar made it.'),
  ],
};

const unpairedNotice = (
  stored: Exclude<StoredState, 'paired'>,
  link: LinkProblem,
): readonly Node[] => [
  ...linkProblem[link](),
  ...(stored === 'unusable'
    ? keyUnusable()
    : link === 'none'
      ? [paragraph('This page holds no paired key.'), ...keyGoneIfPairedBefore()]
      : []),
];

const storedBeforePairing: Readonly<Record<StoredState, () => readonly Node[]>> = {
  none: keyGoneIfPairedBefore,
  unusable: keyUnusable,
  paired: () => [paragraph('This phone is paired already. Pairing again replaces that pairing.')],
};

const codeEntryNotice: Readonly<Record<CodeEntry, (tries: string) => readonly Node[]>> = {
  ready: (tries) => [paragraph(`You have ${tries}.`)],
  checking: () => [notice('Checking the code with Stendar.')],
  wrong: (tries) => [
    notice(
      `Stendar did not accept that code. Check it against the terminal. If it matches, this link may not have come from your terminal. You have ${tries} left.`,
    ),
  ],
};

const triesText = (attemptsLeft: number): string =>
  attemptsLeft === 1 ? '1 try' : `${String(attemptsLeft)} tries`;

const codeForm = (actions: Actions, checking: boolean): HTMLElement => {
  const input = element('input', {
    id: 'terminal-code',
    type: 'text',
    inputmode: 'numeric',
    autocomplete: 'one-time-code',
    pattern: '[0-9]{3} ?[0-9]{3}',
    maxlength: '7',
    required: '',
    'aria-label': 'Code from the terminal',
    placeholder: '000 000',
    ...(checking ? { disabled: '' } : {}),
  });
  const form = element(
    'form',
    { id: 'code-entry' },
    input,
    element('button', { type: 'submit', ...(checking ? { disabled: '' } : {}) }, 'Pair'),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (form.reportValidity()) actions.enterCode(input.value);
  });
  return form;
};

const pairingProgress = (progress: PairingProgress, actions: Actions): readonly Node[] => {
  switch (progress.kind) {
    case 'connecting':
      return [heading('Pairing'), paragraph('Connecting to the relay.')];
    case 'waiting-for-stendar':
      return [heading('Pairing'), paragraph('Waiting for Stendar to reach the relay.')];
    case 'enter-code':
      return [
        heading('Type the code from the terminal'),
        paragraph(
          'The terminal where you ran ',
          command('stendar relay pair'),
          ' now shows a six-digit code. Type it here.',
        ),
        codeForm(actions, progress.entry === 'checking'),
        ...codeEntryNotice[progress.entry](triesText(progress.attemptsLeft)),
        paragraph(
          'If no terminal shows you a code, you did not start this pairing. Close this page.',
        ),
      ];
  }
};

const pairingFailure: Readonly<Record<PairingFailure | 'not-stored', () => readonly Node[]>> = {
  'code-not-open': () => [
    paragraph(
      'The relay has no open pairing for this link. A link works once, for 10 minutes, while Stendar is connected to the relay.',
    ),
  ],
  'handshake-failed': () => [paragraph('Stendar did not prove that it made this link.')],
  'wrong-code': () => [
    paragraph(
      `Stendar did not accept the code ${String(TERMINAL_CODE_ATTEMPTS)} times, so it ended the pairing and stored no phone. If you typed the code the terminal showed, this link may not have come from your terminal. Start a new pairing at the terminal.`,
    ),
  ],
  'not-from-terminal': () => [
    paragraph(
      'Stendar did not confirm the code, so this link may not have come from your terminal. This phone stored nothing. Start a new pairing at the terminal.',
    ),
  ],
  'no-answer': () => [paragraph('Stendar did not answer the pairing.')],
  'ended-by-stendar': () => [
    paragraph(
      'Stendar ended the pairing. The link may have expired, or the pairing was stopped at the terminal.',
    ),
  ],
  'connection-lost': () => [
    paragraph('The connection to the relay closed before pairing finished.'),
  ],
  'relay-refused': () => [paragraph('The relay refused this phone.')],
  'not-stored': () => [
    paragraph(
      "Stendar paired this phone, but this browser did not store the phone's key, so the key is gone.",
    ),
    revokeAndPairAgain(),
  ],
};

const pairingFailureAdvice = (
  reason: PairingFailure | 'not-stored',
  codeSent: boolean,
  stored: StoredState,
): readonly Node[] => {
  if (reason === 'not-stored' || reason === 'wrong-code' || reason === 'not-from-terminal') {
    return [];
  }
  if (codeSent) return maybePairedAlready();
  return reason === 'code-not-open' && stored !== 'paired' ? keyGoneIfPairedBefore() : [];
};

const statusText: Readonly<Record<LinkStatus, string>> = {
  connecting: 'Connecting',
  'stendar-offline': 'Stendar is offline',
  handshaking: 'Connecting to Stendar',
  connected: 'Connected',
  'handshake-failed': 'Key check failed',
};

const linkNotice: Readonly<Record<LinkStatus, string | null>> = {
  connecting: null,
  handshaking: null,
  connected: null,
  'stendar-offline':
    'Stendar is not connected to the relay. It may be stopped or offline, or it may have revoked this phone. This page keeps trying.',
  'handshake-failed':
    'Stendar did not prove that it holds the key this phone paired with. If Stendar lost its keys, pair this phone again.',
};

const passkeyFailure: Readonly<Record<PasskeyFailure, string>> = {
  unsupported: 'This browser cannot make a passkey here.',
  'challenge-refused': 'Stendar did not offer a passkey registration.',
  'not-allowed': 'The phone did not make a passkey, or you cancelled it.',
  'not-verified':
    'The phone made the passkey without checking that it is you. Turn on Face ID, Touch ID, a fingerprint or a screen lock, then try again.',
  'already-registered':
    'Stendar already has a passkey for this phone, and it keeps one for each phone.',
  refused: 'Stendar did not accept the passkey.',
  unanswered:
    'Stendar did not answer. It may have stored the passkey anyway. Try again when the page shows Connected, and this page says so if Stendar already has one.',
};

const passkeySection = (view: PairedView, actions: Actions): readonly Node[] => {
  const { passkey } = view;
  const register = (label: string): HTMLButtonElement =>
    button(
      actions.registerPasskey,
      {
        id: 'register-passkey',
        ...(view.link === 'connected' ? {} : { disabled: '' }),
      },
      label,
    );
  switch (passkey.kind) {
    case 'registered':
      return [heading('Passkey'), paragraph('This phone has a passkey.')];
    case 'registering':
      return [heading('Passkey'), paragraph('Waiting for your phone.')];
    case 'missing':
      return [
        heading('Passkey'),
        paragraph(
          'Register a passkey for this phone. The phone checks that it is you with Face ID, Touch ID, a fingerprint or its screen lock.',
        ),
        register('Register a passkey'),
      ];
    case 'failed':
      return [
        heading('Passkey'),
        paragraph('No passkey was registered.'),
        paragraph(passkeyFailure[passkey.reason]),
        ...(passkey.reason === 'already-registered'
          ? [revokeAndPairAgain()]
          : [register('Try again')]),
      ];
  }
};

const notificationsProblem: Readonly<Record<NotificationsProblem, string>> = {
  denied:
    "The phone did not allow notifications. Allow them for this page in the phone's settings, then try again.",
  'not-subscribed': 'The browser did not set up notifications.',
  'push-service-unsupported':
    'This browser delivers notifications through a push service that Stendar does not send to. Stendar sends only to the push services of Apple, Google and Mozilla.',
  refused: 'Stendar did not accept the change.',
  unanswered:
    'Stendar did not answer, so it may have made the change anyway. Try again when the page shows Connected.',
};

const notificationsSection = (view: PairedView, actions: Actions): readonly Node[] => {
  const { notifications } = view;
  const disabledUnlessConnected = view.link === 'connected' ? {} : { disabled: '' };
  const problem =
    'problem' in notifications && notifications.problem !== null
      ? [paragraph(notificationsProblem[notifications.problem])]
      : [];
  switch (notifications.kind) {
    case 'reading':
      return [heading('Notifications'), paragraph('Checking with Stendar.')];
    case 'changing':
      return [heading('Notifications'), paragraph('Waiting for your phone and Stendar.')];
    case 'unavailable':
      return [
        heading('Notifications'),
        paragraph(
          notifications.reason === 'home-screen-needed'
            ? 'iPhone shows notifications only for a page opened from the home screen. Add this page with Share, then Add to Home Screen, and pair again from there, because the home screen copy keeps its own storage.'
            : 'This browser cannot show notifications for this page.',
        ),
      ];
    case 'off':
      return [
        heading('Notifications'),
        paragraph(
          'Stendar can notify this phone when a proposal starts waiting. The notification says only that a proposal is waiting. The push service of Apple, Google or Mozilla delivers it, and it sees when Stendar sends one.',
        ),
        ...problem,
        button(
          actions.turnOnNotifications,
          { id: 'turn-on-notifications', ...disabledUnlessConnected },
          'Notify me',
        ),
      ];
    case 'on':
      return [
        heading('Notifications'),
        paragraph('This phone gets a notification when a proposal starts waiting.'),
        ...problem,
        button(
          actions.turnOffNotifications,
          { id: 'turn-off-notifications', ...disabledUnlessConnected },
          'Stop notifications',
        ),
      ];
  }
};

const decisionFailure: Readonly<Record<DecisionFailure, string>> = {
  unsupported: 'This browser cannot use the passkey here.',
  'not-allowed': 'The phone did not confirm, or you cancelled it.',
  'not-verified':
    'The phone confirmed without checking that it is you. Turn on Face ID, Touch ID, a fingerprint or a screen lock, then try again.',
  'passkey-missing': 'This phone has no passkey registered with Stendar.',
  'not-allowed-here':
    'This phone may not decide this proposal. Its decision settings, the amount or your policy rule it out.',
  'emergency-stop': 'An emergency stop holds it.',
  stale: 'This proposal moved on, so this page reads it again.',
  'challenge-rejected': 'This confirmation ran out, or it was already used. Decide again.',
  'assertion-rejected': 'Stendar did not accept the confirmation from this phone.',
  'clock-uncertain': "Stendar's clock is uncertain, so it approves nothing right now.",
  refused: 'Stendar refused this decision.',
  unanswered: 'Stendar did not answer. Open the proposal again to see where it stands.',
};

const withheldApproval: Readonly<Record<WithheldApproval, string>> = {
  emergency_stop: HELD_ACTION_TEXT,
  unavailable: 'Stendar cannot read all it needs, so nobody can approve this proposal now.',
};

const decidedText: Readonly<Record<'approved_once' | 'rejected', string>> = {
  approved_once: 'Approved',
  rejected: 'Rejected',
};

const decisionNotice = (decision: DecisionView, actionId: string): readonly Node[] => {
  if (decision.kind === 'none' || decision.actionId !== actionId) return [];
  switch (decision.kind) {
    case 'deciding':
      return [notice('Waiting for your phone.')];
    case 'decided':
      return [notice(`${decidedText[decision.outcome]}: ${decision.title}`)];
    case 'failed':
      if (decision.reason === 'unanswered') return [paragraph(decisionFailure.unanswered)];
      return [
        paragraph(
          decision.outcome === 'approve'
            ? 'This proposal was not approved.'
            : 'This proposal was not rejected.',
        ),
        paragraph(decisionFailure[decision.reason]),
      ];
  }
};

const rejectAtTerminal = (actionId: string): string =>
  `Reject this proposal at the terminal with stendar proposals decide ${actionId} --reject.`;

const decisionButtons = (
  view: PairedView,
  opened: Pick<
    Extract<OpenedProposal, { readonly kind: 'shown' }>,
    'actionId' | 'outcomes' | 'withheld'
  >,
  actions: Actions,
): readonly Node[] => {
  const { actionId, outcomes, withheld } = opened;
  const decision = view.decision;
  if (decision.kind === 'decided' && decision.actionId === actionId) return [];
  if (outcomes.length === 0) {
    return [
      notice(
        withheld === null
          ? 'This phone decides nothing. Raise what it may decide with stendar relay devices decisions, or decide this proposal at the terminal.'
          : `This phone decides nothing. ${rejectAtTerminal(actionId)}`,
      ),
    ];
  }
  const waiting = decision.kind === 'deciding' && decision.actionId === actionId;
  const held = view.passkey.kind === 'registered';
  const decide = (outcome: DecisionOutcome, label: string, id: string): readonly Node[] =>
    outcomes.includes(outcome)
      ? [
          button(
            () => {
              actions.decide(actionId, outcome);
            },
            {
              id,
              ...(outcome === 'reject' ? { class: 'quiet' } : {}),
              ...(view.link === 'connected' && (held || outcome === 'reject') && !waiting
                ? {}
                : { disabled: '' }),
            },
            label,
          ),
        ]
      : [];
  return [
    ...(held || !outcomes.includes('approve')
      ? []
      : [
          notice(
            'Register a passkey for this phone to approve here. Rejecting needs no passkey, and the phone confirms each approval with Face ID, Touch ID, a fingerprint or its screen lock.',
          ),
        ]),
    ...decide('approve', 'Approve', 'approve'),
    ...decide('reject', 'Reject', 'reject'),
  ];
};

const stopSection = (view: PairedView, actions: Actions): readonly Node[] => {
  const { stop } = view;
  const offline = view.link !== 'connected';
  switch (stop.kind) {
    case 'none':
      return [
        heading('Emergency stop'),
        paragraph(
          'Stop everything: no action that waits now ever starts, and Stendar starts nothing new until you resume it at the terminal.',
        ),
        button(
          actions.askStop,
          { id: 'ask-stop', ...(offline ? { disabled: '' } : {}) },
          'Emergency stop',
        ),
      ];
    case 'asking':
      return [
        heading('Emergency stop'),
        paragraph(
          'Stop everything now? Resume it at the terminal with ',
          command('stendar emergency resume'),
          '.',
        ),
        button(
          actions.stopEverything,
          { id: 'stop', ...(offline ? { disabled: '' } : {}) },
          'Stop everything',
        ),
        button(actions.cancelStop, { id: 'keep-going', class: 'quiet' }, 'Keep going'),
      ];
    case 'stopping':
      return [heading('Emergency stop'), notice('Stopping.')];
    case 'stopped':
      return [
        heading('Emergency stop'),
        notice(
          stoppedText({
            scopeKey: 'global',
            cancelledActionCount: stop.cancelled,
            replayed: false,
          }),
        ),
        paragraph('Resume it at the terminal with ', command('stendar emergency resume'), '.'),
      ];
    case 'lifted':
      return [
        heading('Emergency stop'),
        notice(newStopNeededText({ scopeKey: 'global', reason: 'lifted' })),
        button(
          actions.askStop,
          { id: 'ask-stop', ...(offline ? { disabled: '' } : {}) },
          'Stop again',
        ),
      ];
    case 'failed':
      return [
        heading('Emergency stop'),
        paragraph(
          stop.reason === 'unanswered'
            ? 'Stendar did not confirm the stop, so this page does not know whether it holds. Try again to send a new stop.'
            : 'Stendar refused the stop.',
        ),
        button(
          actions.askStop,
          { id: 'ask-stop', ...(offline ? { disabled: '' } : {}) },
          'Try again',
        ),
      ];
  }
};

const openedProposal = (view: PairedView, actions: Actions): readonly Node[] => {
  const opened = view.opened;
  if (opened === null) return [];
  const shown = (): readonly Node[] => {
    switch (opened.kind) {
      case 'reading':
        return [paragraph('Reading the terms.'), ...rejectStill(opened)];
      case 'gone':
        return [paragraph('This proposal no longer waits for your decision.')];
      case 'stopped':
        return [paragraph(HELD_ACTION_TEXT)];
      case 'unanswered':
        return [paragraph('Stendar did not answer.'), retry(), ...rejectStill(opened)];
      case 'unreadable':
        return [
          paragraph('Stendar could not read this proposal.'),
          paragraph(rejectAtTerminal(opened.actionId)),
          retry(),
        ];
      case 'shown':
        return [
          ...(opened.withheld === null ? [] : [notice(withheldApproval[opened.withheld])]),
          element(
            'dl',
            { class: 'terms' },
            ...proposalTerms(opened.actionId, opened.material).flatMap((row) => [
              element('dt', {}, row.label),
              element('dd', {}, row.value),
            ]),
          ),
          ...decisionButtons(view, opened, actions),
        ];
    }
  };
  const rejectStill = ({
    actionId,
    canReject,
  }: {
    readonly actionId: string;
    readonly canReject: boolean;
  }): readonly Node[] =>
    canReject
      ? decisionButtons(view, { actionId, outcomes: ['reject'], withheld: null }, actions)
      : [];
  const retry = (): HTMLButtonElement =>
    button(
      () => {
        actions.openProposal(opened.actionId);
      },
      { id: 'retry' },
      'Try again',
    );
  return [
    heading('Proposed action'),
    ...decisionNotice(view.decision, opened.actionId),
    ...shown(),
    button(actions.closeProposal, { id: 'back', class: 'quiet' }, 'Back to waiting proposals'),
  ];
};

const proposalButton = (proposal: WaitingProposalSummary, actions: Actions): Node => {
  const row = waitingProposalRow(proposal);
  return element(
    'li',
    {},
    button(
      () => {
        actions.openProposal(proposal.actionId);
      },
      { 'data-action-id': proposal.actionId },
      element('span', {}, row.title),
      element('span', { class: 'when' }, row.expiry),
    ),
  );
};

const proposalList = (proposals: ProposalList, actions: Actions): Node => {
  switch (proposals.kind) {
    case 'loading':
      return paragraph('Waiting for Stendar.');
    case 'refused':
      return paragraph('Stendar could not list the waiting proposals.');
    case 'listed':
      return proposals.proposals.length === 0
        ? paragraph(
            proposals.unreadable === 0
              ? 'No proposal waits for your decision.'
              : 'Stendar cannot show a waiting proposal here.',
          )
        : element(
            'ul',
            { class: 'proposals' },
            ...proposals.proposals.map((proposal) => proposalButton(proposal, actions)),
          );
  }
};

const waitingProposals = (proposals: ProposalList, actions: Actions): readonly Node[] => [
  heading('Waiting proposals'),
  proposalList(proposals, actions),
  ...(proposals.kind === 'listed' && proposals.unreadable > 0
    ? [
        paragraph(
          'Stendar cannot read every waiting proposal. Run stendar proposals list at the terminal to see which.',
        ),
      ]
    : []),
  button(actions.refresh, { id: 'refresh', class: 'quiet' }, 'Refresh'),
];

const offeredLink = (offer: LinkOffer | null, actions: Actions): readonly Node[] => {
  if (offer === null) return [];
  switch (offer.kind) {
    case 'new-pairing':
      return [
        notice('This link is for a new pairing.'),
        button(actions.pairNewLink, { id: 'pair-new-link' }, 'Pair with this link instead'),
      ];
    case 'other-relay':
      return [
        notice(
          'This pairing link is for another relay, at ',
          element('strong', {}, offer.relayHost),
          '. Open the link itself, so that its relay serves this page.',
        ),
      ];
  }
};

const pairedContent = (view: PairedView, actions: Actions): readonly Node[] => {
  const shownNotice = linkNotice[view.link];
  return [
    ...(shownNotice === null ? [] : [notice(shownNotice)]),
    ...offeredLink(view.offer, actions),
    ...(view.opened === null
      ? waitingProposals(view.proposals, actions)
      : openedProposal(view, actions)),
    ...passkeySection(view, actions),
    ...notificationsSection(view, actions),
    ...stopSection(view, actions),
    ...(view.storageKept === false
      ? [
          notice(
            "This browser may clear this page's storage. If it does, the phone's key is gone and you pair again.",
          ),
        ]
      : []),
  ];
};

const mainContent = (screen: Screen, actions: Actions): readonly Node[] => {
  switch (screen.kind) {
    case 'opening':
      return [paragraph("Reading this page's storage.")];
    case 'unpaired':
      return [
        heading('Pair this phone'),
        ...unpairedNotice(screen.stored, screen.link),
        ...pairingInstructions(actions),
      ];
    case 'other-relay':
      return [
        heading('Open the link on its own relay'),
        paragraph(
          'This pairing link is for another relay, at ',
          element('strong', {}, screen.relayHost),
          '. Open the link itself, so that its relay serves this page.',
        ),
      ];
    case 'ready-to-pair':
      return [
        heading('Pair this phone'),
        paragraph(
          'This pairs the phone with the Stendar that showed you the link, through the relay at ',
          element('strong', {}, screen.relayHost),
          '.',
        ),
        ...storedBeforePairing[screen.stored](),
        ...(screen.separateHomeScreenStorage
          ? [
              paragraph(
                'On an iPhone or iPad, first add this page to the Home Screen from the Share menu, then pair from the Home Screen. Safari and the Home Screen keep separate storage, so a key made in Safari stays in Safari.',
              ),
            ]
          : []),
        button(actions.pair, { id: 'pair' }, 'Pair this phone'),
      ];
    case 'pairing':
      return pairingProgress(screen.progress, actions);
    case 'pairing-failed':
      return [
        heading('Pairing did not finish'),
        ...pairingFailure[screen.reason](),
        ...pairingFailureAdvice(screen.reason, screen.codeSent, screen.stored),
        ...pairingAgainInstructions(actions),
        ...(screen.stored === 'paired'
          ? [button(actions.resume, { id: 'resume' }, "Back to this phone's pairing")]
          : []),
      ];
    case 'paired':
      return pairedContent(screen.view, actions);
    case 'broken':
      return [
        heading('Something went wrong'),
        paragraph(screen.message),
        ...(screen.revoke ? maybePairedAlready() : []),
        paragraph('Reload the page to try again.'),
      ];
  }
};

export const render = (screen: Screen, actions: Actions): void => {
  document.body.replaceChildren(
    element(
      'header',
      {},
      element('h1', {}, 'Stendar'),
      element('p', { id: 'status' }, screen.kind === 'paired' ? statusText[screen.view.link] : ''),
    ),
    element('main', {}, ...mainContent(screen, actions)),
    element(
      'footer',
      {},
      ...LEGAL_LINKS.map((link) =>
        element('a', { href: link.href, target: '_blank', rel: 'noopener noreferrer' }, link.label),
      ),
    ),
  );
};
