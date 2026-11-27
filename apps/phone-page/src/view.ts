import type { DecisionMaterial, WaitingProposalSummary } from '@stendar/paired-phone-protocol';

import type { LinkStatus } from './paired-link.js';
import type { PairingFailure, PairingProgress } from './pairing.js';
import type { PasskeyCreation } from './passkey.js';
import { proposalTerms, waitingProposalRow } from './terms.js';

const LEGAL_LINKS = [
  { label: 'Privacy policy', href: 'https://stendar.com/legal/privacy' },
  { label: 'Terms', href: 'https://stendar.com/legal/terms' },
] as const;

export type StoredState = 'none' | 'unusable' | 'paired';

export type LinkProblem = 'none' | 'invalid' | 'unsupported';

export type LinkOffer =
  | { readonly kind: 'new-pairing' }
  | { readonly kind: 'other-relay'; readonly relayHost: string };

export type ProposalList =
  | { readonly kind: 'loading' | 'refused' }
  | { readonly kind: 'listed'; readonly proposals: readonly WaitingProposalSummary[] };

export type PasskeyFailure =
  | Extract<PasskeyCreation, { readonly kind: 'failed' }>['reason']
  | 'already-registered'
  | 'refused'
  | 'unanswered';

export type PasskeyView =
  | { readonly kind: 'missing' | 'registering' | 'registered' }
  | { readonly kind: 'failed'; readonly reason: PasskeyFailure };

export type OpenedProposal =
  | {
      readonly kind: 'reading' | 'gone' | 'unanswered' | 'unreadable';
      readonly actionId: string;
    }
  | { readonly kind: 'shown'; readonly actionId: string; readonly material: DecisionMaterial };

export interface PairedView {
  readonly link: LinkStatus;
  readonly storageKept: boolean | null;
  readonly passkey: PasskeyView;
  readonly proposals: ProposalList;
  readonly opened: OpenedProposal | null;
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
      readonly digitsShown: boolean;
      readonly stored: StoredState;
    }
  | { readonly kind: 'paired'; readonly view: PairedView }
  | { readonly kind: 'broken'; readonly message: string; readonly revoke: boolean };

export interface Actions {
  readonly useLink: (text: string) => void;
  readonly pair: () => void;
  readonly pairNewLink: () => void;
  readonly resume: () => void;
  readonly registerPasskey: () => void;
  readonly refresh: () => void;
  readonly openProposal: (actionId: string) => void;
  readonly closeProposal: () => void;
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

const pairingInstructions = (actions: Actions): readonly Node[] => {
  const input = element('input', {
    id: 'pairing-link',
    type: 'url',
    autocomplete: 'off',
    'aria-label': 'Pairing link',
    placeholder: 'Pairing link',
  });
  return [
    paragraph(
      'To pair, run ',
      command('stendar relay pair'),
      ' at the terminal and open the link it shows on this phone. You can also paste the link here.',
    ),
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

const pairingProgress = (progress: PairingProgress): readonly Node[] => {
  switch (progress.kind) {
    case 'connecting':
      return [heading('Pairing'), paragraph('Connecting to the relay.')];
    case 'waiting-for-stendar':
      return [heading('Pairing'), paragraph('Waiting for Stendar to reach the relay.')];
    case 'compare-digits':
      return [
        heading('Compare the digits'),
        element(
          'p',
          { class: 'digits', 'aria-label': progress.sas.split('').join(' ') },
          `${progress.sas.slice(0, 3)} ${progress.sas.slice(3)}`,
        ),
        paragraph(
          'Check that the terminal shows the same six digits, then confirm there. If they differ, answer no at the terminal.',
        ),
        notice('Waiting for your answer at the terminal.'),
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
  'no-answer': () => [paragraph('Stendar did not answer the pairing.')],
  'ended-by-stendar': () => [
    paragraph(
      'Stendar ended the pairing. If the digits differed, someone else may have tried to pair in your place.',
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
  digitsShown: boolean,
  stored: StoredState,
): readonly Node[] => {
  if (reason === 'not-stored') return [];
  if (digitsShown && reason === 'ended-by-stendar') {
    return [
      paragraph(
        'If you confirmed at the terminal, Stendar may count this phone as paired already.',
      ),
      revokeAndPairAgain(),
    ];
  }
  if (digitsShown) return maybePairedAlready();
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

const openedProposal = (opened: OpenedProposal, actions: Actions): readonly Node[] => {
  const shown = (): readonly Node[] => {
    switch (opened.kind) {
      case 'reading':
        return [paragraph('Reading the terms.')];
      case 'gone':
        return [paragraph('This proposal no longer waits for your decision.')];
      case 'unanswered':
        return [paragraph('Stendar did not answer.'), retry()];
      case 'unreadable':
        return [paragraph('Stendar could not read this proposal.'), retry()];
      case 'shown':
        return [
          element(
            'dl',
            { class: 'terms' },
            ...proposalTerms(opened.actionId, opened.material).flatMap((row) => [
              element('dt', {}, row.label),
              element('dd', {}, row.value),
            ]),
          ),
        ];
    }
  };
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
        ? paragraph('No proposal waits for your decision.')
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
      : openedProposal(view.opened, actions)),
    notice(
      'This phone shows proposals and their terms only. Decide with ',
      command('stendar proposals decide'),
      " at the terminal, or in your agent's app.",
    ),
    ...passkeySection(view, actions),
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
      return pairingProgress(screen.progress);
    case 'pairing-failed':
      return [
        heading('Pairing did not finish'),
        ...pairingFailure[screen.reason](),
        ...pairingFailureAdvice(screen.reason, screen.digitsShown, screen.stored),
        paragraph('Run ', command('stendar relay pair'), ' again and open the new link.'),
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
