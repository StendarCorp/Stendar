import {
  markerConfirmationPhrase,
  markerConfirmationPrompt,
} from '../src/integration/login-passphrase.js';
import { reviewPrompt } from '../src/integration/proposal-terms.js';
import type { TerminalSize, TypedAnswer } from './pty-driver.js';

export const acceptRequest = 'Accept this request? Type yes to continue: ';
const approveProposal = 'Approve this proposal? Type yes to continue: ';
const typeEnable = 'Type enable to continue: ';
const noPerActionLimit = 'Type no per-action limit to allow it: ';
const routeChoice = 'Route otherwise unmatched approvals to this human? [global/decline] ';
const recoveryChoice = 'Create recovery codes? [create/decline] ';
const attendanceChoice = '[watched/unattended] (Enter for unattended) ';
const settlementChoice = 'Settlement asset for USD markets (USD, USDC, or detect) [detect]: ';
const offerAssociation = 'Offer this association to the agent? Type yes to continue: ';
const confirmOwnerAsk = 'Run this as your own decision? Type yes to continue: ';
const noExpiry =
  'This association never ends by itself. It lasts until you revoke it. Type no expiry to allow it: ';

export type Size = TerminalSize;

export const tooSmall = 'The terminal is too small to show';

export const choicePromptSites: ReadonlySet<string> = new Set([
  'setup-route',
  'setup-recovery-codes',
  'mcp-setup-attendance',
  'coinbase-settlement',
]);

export interface ConsentSiteCase {
  readonly site: string;
  readonly row: string;
  readonly answers: readonly TypedAnswer[];
  readonly consented: readonly string[];
  readonly shortTerminal: Size;
  readonly echoTerminal: Size;
  readonly saysTheAnswerWasCancelled?: true;
  readonly provesThePromptReader?: true;
}

const decided = ['authority.decision.begin', 'authority.decision.accept'];

const requestAccept = (
  site: string,
  row: string,
  sizes: { readonly shortRows: number; readonly echoTerminal: Size },
): ConsentSiteCase => ({
  site,
  row,
  answers: [{ after: acceptRequest, type: 'yes\r' }],
  consented: decided,
  shortTerminal: { rows: sizes.shortRows, columns: 80 },
  echoTerminal: sizes.echoTerminal,
});

export const consentTerminalSites: readonly ConsentSiteCase[] = [
  {
    ...requestAccept('emergency', 'A1', { shortRows: 6, echoTerminal: { rows: 11, columns: 46 } }),
    provesThePromptReader: true,
  },
  requestAccept('policy', 'A2', { shortRows: 6, echoTerminal: { rows: 18, columns: 46 } }),
  requestAccept('credential-issue', 'A3', {
    shortRows: 6,
    echoTerminal: { rows: 15, columns: 46 },
  }),
  requestAccept('credential-scopes', 'A4', {
    shortRows: 6,
    echoTerminal: { rows: 13, columns: 46 },
  }),
  requestAccept('route-management', 'A5', { shortRows: 4, echoTerminal: { rows: 9, columns: 46 } }),
  {
    site: 'capability-controls-accept',
    row: 'A6',
    answers: [{ after: typeEnable, type: 'enable\r' }],
    consented: decided,
    shortTerminal: { rows: 6, columns: 80 },
    echoTerminal: { rows: 28, columns: 31 },
  },
  {
    site: 'capability-controls-enable-live',
    row: 'A7',
    answers: [{ after: typeEnable, type: 'enable\r' }],
    consented: ['authority.control-change.create', ...decided],
    shortTerminal: { rows: 3, columns: 80 },
    echoTerminal: { rows: 10, columns: 31 },
  },
  requestAccept('valuation', 'A8', { shortRows: 6, echoTerminal: { rows: 13, columns: 46 } }),
  {
    site: 'standing-authorization-accept',
    row: 'A9',
    answers: [
      { after: noPerActionLimit, type: 'no per-action limit\r' },
      { after: 'Accept this standing authorization? Type yes to continue: ', type: 'yes\r' },
    ],
    consented: decided,
    shortTerminal: { rows: 10, columns: 80 },
    echoTerminal: { rows: 20, columns: 61 },
  },
  {
    site: 'standing-authorization-request',
    row: 'A10',
    answers: [
      { after: noPerActionLimit, type: 'no per-action limit\r' },
      { after: 'Create this standing authorization? Type yes to continue: ', type: 'yes\r' },
    ],
    consented: ['authority.control-change.create', ...decided],
    shortTerminal: { rows: 10, columns: 80 },
    echoTerminal: { rows: 18, columns: 61 },
  },
  {
    site: 'telegram-connect',
    row: 'A11',
    answers: [{ after: '? [y/N] ', type: 'y\r' }],
    consented: ['messaging.channel.confirm'],
    shortTerminal: { rows: 2, columns: 20 },
    echoTerminal: { rows: 1, columns: 67 },
  },
  {
    site: 'telegram-decisions',
    row: 'A12',
    answers: [
      { after: 'Turn on these Telegram decisions? [y/N] ', type: 'y\r' },
      { after: noPerActionLimit, type: 'no per-action limit\r' },
    ],
    consented: ['messaging.channel.decision-settings.change'],
    shortTerminal: { rows: 3, columns: 80 },
    echoTerminal: { rows: 15, columns: 41 },
  },
  {
    site: 'relay-decisions',
    row: 'A12',
    answers: [
      { after: 'Turn on these phone decisions? [y/N] ', type: 'y\r' },
      { after: noPerActionLimit, type: 'no per-action limit\r' },
    ],
    consented: ['messaging.channel.decision-settings.change'],
    shortTerminal: { rows: 3, columns: 80 },
    echoTerminal: { rows: 27, columns: 41 },
  },
  {
    site: 'login-marker',
    saysTheAnswerWasCancelled: true,
    provesThePromptReader: true,
    row: 'A13',
    answers: [{ after: markerConfirmationPrompt, type: `${markerConfirmationPhrase}\r` }],
    consented: ['login.marker.confirmed'],
    shortTerminal: { rows: 1, columns: 80 },
    echoTerminal: { rows: 2, columns: 55 },
  },
  {
    site: 'setup-route',
    saysTheAnswerWasCancelled: true,
    row: 'A14',
    answers: [{ after: routeChoice, type: 'global\r' }],
    consented: ['setup.choice.taken'],
    shortTerminal: { rows: 1, columns: 40 },
    echoTerminal: { rows: 1, columns: 75 },
  },
  {
    site: 'setup-recovery-codes',
    saysTheAnswerWasCancelled: true,
    row: 'A14',
    answers: [{ after: recoveryChoice, type: 'decline\r' }],
    consented: ['setup.choice.taken'],
    shortTerminal: { rows: 1, columns: 20 },
    echoTerminal: { rows: 1, columns: 47 },
  },
  {
    site: 'mcp-setup-attendance',
    saysTheAnswerWasCancelled: true,
    row: 'A17',
    answers: [{ after: attendanceChoice, type: 'watched\r' }],
    consented: ['authority.control-change.create'],
    shortTerminal: { rows: 1, columns: 40 },
    echoTerminal: { rows: 2, columns: 80 },
  },
  {
    site: 'coinbase-settlement',
    saysTheAnswerWasCancelled: true,
    row: 'A15',
    answers: [{ after: settlementChoice, type: 'USDC\r' }],
    consented: ['connections.enrollment-request.create'],
    shortTerminal: { rows: 1, columns: 40 },
    echoTerminal: { rows: 1, columns: 72 },
  },
  {
    site: 'proposal-approve',
    row: 'A16',
    answers: [{ after: approveProposal, type: 'yes\r' }],
    consented: ['authority.proposal-decision.approve'],
    shortTerminal: { rows: 4, columns: 80 },
    echoTerminal: { rows: 7, columns: 46 },
  },
  {
    site: 'owner-association-offer',
    row: 'A19',
    answers: [{ after: offerAssociation, type: 'yes\r' }],
    consented: ['identity.owner.association.offer.create'],
    shortTerminal: { rows: 4, columns: 80 },
    echoTerminal: { rows: 8, columns: 46 },
  },
  {
    site: 'owner-association-no-expiry',
    row: 'A19',
    answers: [
      { after: noExpiry, type: 'no expiry\r' },
      { after: offerAssociation, type: 'yes\r' },
    ],
    consented: ['identity.owner.association.offer.create'],
    shortTerminal: { rows: 2, columns: 40 },
    echoTerminal: { rows: 8, columns: 46 },
  },
  {
    site: 'owner-confirmation-confirm',
    row: 'A20',
    answers: [{ after: confirmOwnerAsk, type: 'yes\r' }],
    consented: ['identity.owner.confirmation.confirm'],
    shortTerminal: { rows: 4, columns: 80 },
    echoTerminal: { rows: 12, columns: 54 },
  },
  {
    site: 'proposal-review',
    row: 'A16',
    answers: [{ after: reviewPrompt, type: 'yes\r' }],
    consented: ['authority.proposal-decision.approve'],
    shortTerminal: { rows: 4, columns: 80 },
    echoTerminal: { rows: 8, columns: 46 },
  },
];
