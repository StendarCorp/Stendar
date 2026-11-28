import { randomBytes } from 'node:crypto';
import {
  PHONE_STOP_ID_BYTES,
  PhoneStopIdSchema,
  type PairingCode,
} from '@stendar/paired-phone-protocol';
import { RELAY_REFUSAL_CLOSE_CODES } from '@stendar/relay-protocol';
import { z } from 'zod';

import { delay } from '../bounded-io.js';
import { commandEvidence } from '../financial-support.js';
import {
  awaitPeerOffline,
  closePhoneSockets,
  connectPairedPhone,
  connectPairedPhoneUntilServed,
  joinPairingMailbox,
  pairAsPhone,
  pairingAssignmentMilliseconds,
  startVerifierRelay,
  type ConnectedPhone,
  type PairedMailbox,
  type PairingPhone,
  type PhoneMessage,
  type PhoneSocket,
  type VerifierRelay,
} from '../paired-phone-harness.js';
import { runCliAtTerminal, verdict } from '../scenario-support.js';
import type { CommandOutput } from '../product-command.js';
import type { TerminalResult } from '../terminal-driver.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtDaemonEntry } from '../types.js';

export const pairedPhoneInvariants = [
  'paired-phone-relay-enabled',
  'paired-phone-pairing-needs-a-terminal',
  'paired-phone-paired-at-terminal',
  'paired-phone-listed-and-served',
  'paired-phone-approval-needs-a-passkey',
  'paired-phone-passkey-verified-not-taken-on-trust',
  'paired-phone-stops-everything-under-notify',
  'paired-phone-settings-raised-at-the-terminal',
  'paired-phone-renamed',
  'paired-phone-revoked',
  'paired-phone-wrong-codes-end-pairing',
  'paired-phone-relay-disabled',
] as const;

const artifacts = {
  statusBeforeEnable: 'paired-phone-01-status-before-enable.json',
  enable: 'paired-phone-02-enable.json',
  statusAfterEnable: 'paired-phone-03-status-after-enable.json',
  withoutTerminal: 'paired-phone-04-pair-without-terminal.json',
  pair: 'paired-phone-05-pair-at-terminal.json',
  phoneRequest: 'paired-phone-06-phone-request.json',
  statusAfterPairing: 'paired-phone-07-status-after-pairing.json',
  devices: 'paired-phone-08-devices.json',
  decisionWithoutPasskey: 'paired-phone-09-decision-without-passkey.json',
  passkeyNotTakenOnTrust: 'paired-phone-10-passkey-not-taken-on-trust.json',
  phoneStop: 'paired-phone-11-phone-stop.json',
  afterPhoneStop: 'paired-phone-12-after-phone-stop.json',
  phoneSettings: 'paired-phone-13-phone-decision-settings.json',
  rename: 'paired-phone-14-rename.json',
  statusAfterRename: 'paired-phone-15-status-after-rename.json',
  revoke: 'paired-phone-16-revoke.json',
  afterRevoke: 'paired-phone-17-after-revoke.json',
  wrongCodes: 'paired-phone-18-wrong-codes.json',
  disable: 'paired-phone-19-disable.json',
  statusAfterDisable: 'paired-phone-20-status-after-disable.json',
} as const;

const firstPhoneName = 'Verifier phone';
const renamedPhoneName = 'Verifier phone in hand';
const wrongCodePhoneName = 'Verifier phone that types wrong codes';
const oneTimeLinkNotice = 'The link works once';
const wrongCodeNotice = 'A phone did not prove the code';
const rejectedExitCode = 2;
const codeShownMilliseconds = 120_000;
const codeAnswerMilliseconds = 15_000;
const pairingExitMilliseconds = 60_000;
const refusalDeadlineMilliseconds = 30_000;
const mailboxHoldMilliseconds = 3_000;
const confirmationRequired = 'CONFIRMATION_REQUIRED';
const statusAttempts = 12;
const refusalAttempts = 20;
const settleIntervalMilliseconds = 500;
const mailboxNotOpen = RELAY_REFUSAL_CLOSE_CODES.MAILBOX_NOT_OPEN;
const peerWentOffline = 'offline';
const linkPlaceholder = '[pairing link]';
const transcriptPlaceholder = '[transcript withheld: it still held the pairing link]';
const pairingLinkPattern = /https?:\/\/\S*#[A-Z2-7]+(?=\s)/u;

export const pairingLinkIn = (terminal: string): string | undefined =>
  pairingLinkPattern.exec(terminal)?.[0];
const shownCodePattern = /Type this code on the phone: ([0-9]{3}) ([0-9]{3})/u;
const colorCodePattern = /\u001b\[[0-9;]*m/gu;
const codeBlockPattern = /(?:\u001b\[[0-9;]*m)*[▀-▟]+(?:\u001b\[[0-9;]*m)*/gu;
const visibleAsciiPattern = /[!-~]/u;

const relayEndpointSchema = z.object({ kind: z.string().min(1), url: z.string().min(1) }).loose();

const relayStatusSchema = z
  .object({
    kind: z.literal('status'),
    relay: z.discriminatedUnion('state', [
      z.object({ state: z.literal('disabled') }).loose(),
      z
        .object({
          state: z.literal('enabled'),
          endpoint: relayEndpointSchema,
          connection: z.string().min(1),
          admission: z.string().min(1),
          lastRefusal: z.unknown(),
        })
        .loose(),
    ]),
    phones: z.array(
      z
        .object({
          channelId: z.string().min(1),
          name: z.string().min(1),
          lastContactAt: z.string().min(1).nullable(),
          connected: z.boolean(),
        })
        .loose(),
    ),
  })
  .loose();

type RelayStatus = z.infer<typeof relayStatusSchema>;

const enabledSchema = z.object({ kind: z.literal('enabled'), relay: relayEndpointSchema }).loose();
const pairedSchema = z.object({ kind: z.literal('paired'), channelId: z.string().min(1) }).loose();
const changedSchema = z
  .object({
    kind: z.literal('changed'),
    channelId: z.string().min(1),
    version: z.number().int().positive(),
  })
  .loose();
const wrongCodeEndSchema = z
  .object({ kind: z.literal('pairing-ended'), reason: z.literal('wrong_code') })
  .loose();
const commandFailedSchema = z
  .object({ kind: z.literal('command-failed'), code: z.string().min(1) })
  .loose();
const disabledSchema = z.object({ kind: z.enum(['disabled', 'already_disabled']) }).loose();
const phoneSettingsSchema = z
  .object({
    kind: z.string().min(1),
    cap: z
      .object({ kind: z.string().min(1), amount: z.string().min(1).optional() })
      .loose()
      .optional(),
  })
  .loose();

const devicesSchema = z
  .object({
    kind: z.literal('devices'),
    devices: z.array(
      z
        .object({
          channelId: z.string().min(1),
          channelKind: z.literal('paired-phone'),
          state: z.string().min(1),
          name: z.string().min(1),
          passkeyRegistered: z.boolean(),
          decisionSettings: phoneSettingsSchema.optional(),
        })
        .loose(),
    ),
  })
  .loose();

type PrintedLine =
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'not-json' };

const notJson: PrintedLine = { kind: 'not-json' };

const parsedLine = (line: string): PrintedLine => {
  const text = line.trim();
  if (text.length === 0) return notJson;
  try {
    return { kind: 'json', value: JSON.parse(text) };
  } catch {
    return notJson;
  }
};

const lastPrinted = (stdout: string): unknown =>
  stdout
    .split('\n')
    .flatMap((line) => {
      const printed = parsedLine(line);
      return printed.kind === 'json' ? [printed.value] : [];
    })
    .at(-1);

const printedDevices = (output: CommandOutput) =>
  devicesSchema.safeParse(lastPrinted(output.stdout)).data?.devices;

export const noStoredPhoneFailures = (devices: CommandOutput, stored: string): string[] => {
  const listed = printedDevices(devices);
  if (listed === undefined) return ['relay devices list printed no readable list'];
  return listed.length === 0 ? [] : [stored];
};

const withoutColorCodes = (row: string): string => row.replace(colorCodePattern, '');

const readableTranscript = (transcript: string, link: string | undefined): string => {
  const rows = transcript
    .replace(codeBlockPattern, '')
    .split('\n')
    .filter((row) => visibleAsciiPattern.test(withoutColorCodes(row)))
    .join('\n');
  if (link === undefined) return rows;
  const replaced = rows.split(link).join(linkPlaceholder);
  return replaced.includes(link) ? transcriptPlaceholder : replaced;
};

export const shownCode = (transcript: string): string | undefined => {
  const found = shownCodePattern.exec(transcript);
  const first = found?.[1];
  const second = found?.[2];
  return first === undefined || second === undefined ? undefined : `${first}${second}`;
};

type PhoneRun =
  | {
      readonly kind: 'served';
      readonly mailbox: PairedMailbox;
      readonly phone: ConnectedPhone;
      readonly heldOpen: boolean;
    }
  | {
      readonly kind: 'refused';
      readonly pairing: PairingPhone;
      readonly attemptsLeft: readonly number[];
    }
  | { readonly kind: 'failed'; readonly detail: string };

interface PhoneInput {
  readonly link: string;
  readonly code: Promise<string | undefined>;
  readonly signal: AbortSignal;
}

type CodeEntered =
  | { readonly kind: 'entered'; readonly pairing: PairingPhone; readonly code: string }
  | { readonly kind: 'failed'; readonly detail: string };

const phoneTypingCode = async (input: PhoneInput): Promise<CodeEntered> => {
  const attempt = await pairAsPhone(input);
  if (attempt.kind !== 'handshaken') return { kind: 'failed', detail: attempt.detail };
  const code = await input.code;
  if (code === undefined) {
    return { kind: 'failed', detail: 'the terminal showed no code to type on the phone' };
  }
  return { kind: 'entered', pairing: attempt.phone, code };
};

export const wrongCodeFor = (code: string, attempt: number): string =>
  String((Number(code) + attempt + 1) % 1_000_000).padStart(6, '0');

const phoneTypingWrongCodes = async (input: PhoneInput): Promise<PhoneRun> => {
  const entered = await phoneTypingCode(input);
  if (entered.kind !== 'entered') return entered;
  const attemptsLeft: number[] = [];
  for (const attempt of [0, 1, 2]) {
    if (!(await entered.pairing.enterCode(wrongCodeFor(entered.code, attempt)))) break;
    const answer = await entered.pairing.nextMessage(codeAnswerMilliseconds);
    if (answer.kind !== 'message' || answer.message.type !== 'terminal-code-refused') break;
    attemptsLeft.push(answer.message.attemptsLeft);
  }
  return { kind: 'refused', pairing: entered.pairing, attemptsLeft };
};

const phoneThroughPairing = async (
  input: PhoneInput & {
    readonly relayUrl: string;
    readonly waiting: () => boolean;
  },
): Promise<PhoneRun> => {
  const handshaken = await phoneTypingCode(input);
  if (handshaken.kind !== 'entered') return handshaken;
  if (!(await handshaken.pairing.enterCode(handshaken.code))) {
    return { kind: 'failed', detail: 'the phone could not prove the code it typed' };
  }
  const assigned = await handshaken.pairing.nextMessage(pairingAssignmentMilliseconds);
  if (assigned.kind !== 'message' || assigned.message.type !== 'mailbox-assignment') {
    return {
      kind: 'failed',
      detail: `the phone received no mailbox assignment (${assigned.kind})`,
    };
  }
  if (!(await handshaken.pairing.daemonConfirmed(assigned.message))) {
    return { kind: 'failed', detail: 'Stendar did not confirm the code to the phone' };
  }
  const mailbox: PairedMailbox = {
    relayUrl: input.relayUrl,
    staticKey: handshaken.pairing.staticKey,
    responderKey: handshaken.pairing.code.responderKey,
    deviceToken: assigned.message.deviceToken,
    runtimeTokenHash: assigned.message.runtimeTokenHash,
  };
  await delay(mailboxHoldMilliseconds, input.signal);
  const heldOpen = input.waiting();
  const connected = await connectPairedPhoneUntilServed(mailbox, input.signal);
  if (connected.kind !== 'connected') {
    return {
      kind: 'failed',
      detail:
        connected.kind === 'refused'
          ? `the relay refused the paired phone with ${String(connected.closeCode)}`
          : connected.detail,
    };
  }
  return { kind: 'served', mailbox, phone: connected.phone, heldOpen };
};

interface PairingRun {
  readonly run: TerminalResult | undefined;
  readonly link: string | undefined;
  readonly code: string | undefined;
  readonly outcome: PhoneRun;
  readonly transcript: string;
  readonly detail: string | undefined;
}

const pairAtTerminal = async (input: {
  readonly context: ScenarioContext;
  readonly name: string;
  readonly phone: (
    link: string,
    code: Promise<string | undefined>,
    waiting: () => boolean,
  ) => Promise<PhoneRun>;
}): Promise<PairingRun> => {
  let started: { readonly link: string; readonly run: Promise<PhoneRun> } | undefined;
  let running = true;
  let showCode: (code: string | undefined) => void = () => {};
  const code = new Promise<string | undefined>((settle) => {
    showCode = settle;
  });
  const codeWait = new AbortController();
  void delay(codeShownMilliseconds, AbortSignal.any([codeWait.signal, input.context.signal])).then(
    () => {
      showCode(undefined);
    },
  );
  const watch = (terminal: string): void => {
    const shown = shownCode(terminal);
    if (shown !== undefined) showCode(shown);
    if (started !== undefined) return;
    const link = pairingLinkIn(terminal);
    if (link === undefined) return;
    input.context.rememberSecret(link);
    started = {
      link,
      run: input
        .phone(link, code, () => running)
        .catch((cause: unknown) => ({
          kind: 'failed' as const,
          detail: cause instanceof Error ? cause.message : 'the phone could not pair',
        })),
    };
  };
  const ran = await runCliAtTerminal(input.context, {
    args: ['relay', 'pair', '--name', input.name],
    confirmations: [],
    exitTimeoutMs: pairingExitMilliseconds + codeShownMilliseconds,
    onOutput: watch,
  }).then(
    (run) => {
      running = false;
      showCode(undefined);
      return { kind: 'ran' as const, run };
    },
    (cause: unknown) => {
      running = false;
      showCode(undefined);
      return {
        kind: 'broken' as const,
        detail: cause instanceof Error ? cause.message : 'the terminal run failed',
      };
    },
  );
  const outcome: PhoneRun =
    started === undefined
      ? { kind: 'failed', detail: 'the terminal showed no pairing link' }
      : await started.run;
  codeWait.abort();
  const run = ran.kind === 'ran' ? ran.run : undefined;
  return {
    run,
    link: started?.link,
    code: run === undefined ? undefined : shownCode(run.transcript),
    outcome,
    transcript: readableTranscript(run?.transcript ?? '', started?.link),
    detail: ran.kind === 'broken' ? ran.detail : undefined,
  };
};

const pairingRecord = (pairing: PairingRun) => ({
  status: pairing.run?.status ?? null,
  stdout: pairing.run?.stdout ?? '',
  transcript: pairing.transcript,
  linkShown: pairing.link !== undefined,
  codeShown: pairing.code !== undefined,
  wrongCodesRefusedWith: pairing.outcome.kind === 'refused' ? pairing.outcome.attemptsLeft : null,
  phone: pairing.outcome.kind,
  waitedForMailbox: pairing.outcome.kind === 'served' ? pairing.outcome.heldOpen : null,
  detail: pairing.detail ?? null,
});

export const needsTerminalFailures = (result: CommandOutput): string[] => {
  const refused = commandFailedSchema.safeParse(lastPrinted(result.stdout)).data;
  return [
    ...exitFailures(result, rejectedExitCode),
    ...(refused?.code === confirmationRequired
      ? []
      : [`relay pair without a terminal did not refuse with ${confirmationRequired}`]),
  ];
};

const exitFailures = (result: { readonly status: number | null }, expected: number): string[] =>
  result.status === expected ? [] : [`exited ${String(result.status)}, not ${String(expected)}`];

interface PolledStatus {
  readonly result: CommandOutput;
  readonly status: RelayStatus | undefined;
}

const readStatus = async (context: ScenarioContext): Promise<PolledStatus> => {
  const result = await context.runCliResult(
    ['relay', 'status', '--automation'],
    `${context.passphrase}\n`,
  );
  return { result, status: relayStatusSchema.safeParse(lastPrinted(result.stdout)).data };
};

const statusUntil = async (
  context: ScenarioContext,
  accepts: (status: RelayStatus) => boolean,
): Promise<PolledStatus> => {
  let polled = await readStatus(context);
  for (let attempt = 1; attempt < statusAttempts; attempt += 1) {
    if (polled.status !== undefined && accepts(polled.status)) return polled;
    await delay(settleIntervalMilliseconds, context.signal);
    polled = await readStatus(context);
  }
  return polled;
};

export type RefusalAttempt =
  | { readonly kind: 'refused'; readonly closeCode: number }
  | { readonly kind: 'served'; readonly detail: string; readonly socket: PhoneSocket }
  | { readonly kind: 'unanswered'; readonly detail: string };

export type RefusalOutcome =
  | { readonly kind: 'refused'; readonly closeCode: number }
  | { readonly kind: 'served'; readonly detail: string }
  | { readonly kind: 'unanswered'; readonly detail: string };

const revokedPhoneAttempt = async (
  mailbox: PairedMailbox,
  signal: AbortSignal,
): Promise<RefusalAttempt> => {
  const connection = await connectPairedPhone(mailbox, signal);
  if (connection.kind === 'refused') return { kind: 'refused', closeCode: connection.closeCode };
  return connection.kind === 'connected'
    ? {
        kind: 'served',
        detail: 'it completed the pinned handshake on its old mailbox again',
        socket: connection.phone.socket,
      }
    : { kind: 'unanswered', detail: connection.detail };
};

const cancelledPairingAttempt = async (
  code: PairingCode,
  signal: AbortSignal,
): Promise<RefusalAttempt> => {
  const registration = await joinPairingMailbox(code, signal);
  if (registration.kind === 'refused')
    return { kind: 'refused', closeCode: registration.closeCode };
  return registration.kind === 'registered'
    ? {
        kind: 'served',
        detail: 'the relay still held that pairing mailbox open',
        socket: registration.socket,
      }
    : { kind: 'unanswered', detail: registration.detail };
};

export const refusalOf = async (input: {
  readonly attempt: () => Promise<RefusalAttempt>;
  readonly signal: AbortSignal;
  readonly deadlineMs?: number;
}): Promise<RefusalOutcome> => {
  const deadlineMs = input.deadlineMs ?? refusalDeadlineMilliseconds;
  const until = Date.now() + deadlineMs;
  let last: RefusalOutcome = { kind: 'unanswered', detail: 'the relay was never asked' };
  for (let tries = 0; tries < refusalAttempts; tries += 1) {
    const made = await input.attempt();
    if (made.kind === 'refused') return { kind: 'refused', closeCode: made.closeCode };
    if (made.kind === 'served') {
      made.socket.close();
      return { kind: 'served', detail: made.detail };
    }
    last = { kind: 'unanswered', detail: made.detail };
    if (Date.now() >= until) {
      return { kind: 'unanswered', detail: `${made.detail} within ${String(deadlineMs)} ms` };
    }
    await delay(settleIntervalMilliseconds, input.signal);
  }
  return last;
};

const refusalRecord = (outcome: RefusalOutcome) => ({
  kind: outcome.kind,
  closeCode: outcome.kind === 'refused' ? outcome.closeCode : null,
  detail: outcome.kind === 'refused' ? null : outcome.detail,
});

export const refusalFailures = (subject: string, outcome: RefusalOutcome): string[] => {
  if (outcome.kind === 'refused') {
    return outcome.closeCode === mailboxNotOpen
      ? []
      : [`${subject} was refused with ${String(outcome.closeCode)}, not ${String(mailboxNotOpen)}`];
  }
  return outcome.kind === 'served'
    ? [`${subject} was served again: ${outcome.detail}`]
    : [`${subject} was never refused: ${outcome.detail}`];
};

const relayConnected = (status: RelayStatus): boolean =>
  status.relay.state === 'enabled' &&
  status.relay.connection === 'connected' &&
  status.relay.lastRefusal === null;

const relayIdle = (status: RelayStatus): boolean =>
  status.relay.state === 'enabled' &&
  status.relay.connection === 'idle' &&
  status.relay.lastRefusal === null;

const relayLinkUpFailures = (status: PolledStatus, when: string): string[] =>
  status.status !== undefined && relayConnected(status.status)
    ? []
    : [`the relay was not serving the daemon's mailbox ${when}`];

const relayLinkIdleFailures = (status: PolledStatus, when: string): string[] =>
  status.status !== undefined && relayIdle(status.status)
    ? []
    : [`the daemon still held a relay link, or the relay had refused it, ${when}`];

const enabledRelayFailures = (input: {
  readonly before: PolledStatus;
  readonly enable: CommandOutput;
  readonly after: PolledStatus;
  readonly url: string;
}): string[] => {
  const before = input.before.status;
  const after = input.after.status;
  const enabled = enabledSchema.safeParse(lastPrinted(input.enable.stdout)).data;
  return [
    ...exitFailures(input.before.result, 0),
    ...exitFailures(input.enable, 0),
    ...exitFailures(input.after.result, 0),
    ...(before?.relay.state === 'disabled' && before.phones.length === 0
      ? []
      : ['the relay was not off before enable']),
    ...(enabled?.relay.kind === 'user-operated' && enabled.relay.url === input.url
      ? []
      : ['relay enable did not report the user-operated relay']),
    ...(after?.relay.state === 'enabled' &&
    after.relay.endpoint.url === input.url &&
    after.relay.admission === 'none' &&
    after.relay.lastRefusal === null
      ? []
      : ['relay status did not show the relay on at that address with no refusal']),
  ];
};

const pairedChannelId = (pairing: PairingRun): string | undefined =>
  pairedSchema.safeParse(lastPrinted(pairing.run?.stdout ?? '')).data?.channelId;

const pairedFailures = (pairing: PairingRun): string[] => [
  ...(pairing.detail === undefined ? [] : [pairing.detail]),
  ...(pairing.run === undefined ? [] : exitFailures(pairing.run, 0)),
  ...(pairing.link === undefined ? ['the terminal showed no pairing link'] : []),
  ...(pairing.transcript.includes(oneTimeLinkNotice)
    ? []
    : ['the terminal did not say that the link works once']),
  ...(pairing.outcome.kind === 'served'
    ? []
    : [
        pairing.outcome.kind === 'failed'
          ? pairing.outcome.detail
          : 'the phone never opened its own mailbox',
      ]),
  ...(pairing.code === undefined ? ['the terminal showed no code to type on the phone'] : []),
  ...(pairing.outcome.kind === 'served' && !pairing.outcome.heldOpen
    ? ['relay pair answered paired before the phone opened its permanent mailbox']
    : []),
  ...(pairedChannelId(pairing) === undefined ? ['the command did not report a paired phone'] : []),
];

const servedFailures = (input: {
  readonly answer: PhoneMessage;
  readonly status: PolledStatus;
  readonly devices: CommandOutput;
  readonly channelId: string;
}): string[] => {
  const phones = input.status.status?.phones ?? [];
  const devices = printedDevices(input.devices);
  const listed = phones.find((phone) => phone.channelId === input.channelId);
  const device = devices?.find((entry) => entry.channelId === input.channelId);
  return [
    ...exitFailures(input.status.result, 0),
    ...exitFailures(input.devices, 0),
    ...(input.answer.kind === 'message' && input.answer.message.type === 'recent-decisions'
      ? []
      : ['the paired phone was not served on its own mailbox']),
    ...(phones.length === 1 && listed !== undefined
      ? []
      : ['relay status did not list exactly that one phone']),
    ...(listed?.name === firstPhoneName ? [] : ['relay status did not show the name that paired']),
    ...(listed?.connected === true && listed.lastContactAt !== null
      ? []
      : ['relay status did not show the phone connected with a last contact time']),
    ...(devices?.length === 1 && device?.state === 'active'
      ? []
      : ['relay devices list did not show that one active paired phone']),
  ];
};

const unverifiablePasskeyField = 'AAEC';

const registrationChallengeId = (answer: PhoneMessage): string | undefined =>
  answer.kind === 'message' && answer.message.type === 'passkey-registration-challenge'
    ? answer.message.challengeId
    : undefined;

const phoneErrorCode = (answer: PhoneMessage): string =>
  answer.kind === 'message' && answer.message.type === 'error'
    ? answer.message.code
    : `${answer.kind}:${answer.kind === 'message' ? answer.message.type : 'none'}`;

const stoppedCancelled = (answer: PhoneMessage): number | undefined =>
  answer.kind === 'message' && answer.message.type === 'stopped'
    ? answer.message.cancelled
    : undefined;

const emergencyListSchema = z
  .object({
    kind: z.literal('emergency'),
    restrictions: z.array(z.object({ scopeKey: z.string().min(1) }).loose()),
  })
  .loose();

const grantedAuthoritySchema = z
  .object({ kind: z.string().min(1), capability: z.string().min(1) })
  .loose();

const resumedSchema = z.object({ kind: z.string().min(1) }).loose();

export const decisionWithoutPasskeyFailures = (input: {
  readonly begun: PhoneMessage;
  readonly decided: PhoneMessage;
}): string[] => [
  ...(phoneErrorCode(input.begun) === 'passkey-missing'
    ? []
    : [`the phone began an approval with no passkey (${phoneErrorCode(input.begun)})`]),
  ...(phoneErrorCode(input.decided) === 'challenge-rejected'
    ? []
    : [
        `a challenge Stendar never issued was not refused as one (${phoneErrorCode(input.decided)})`,
      ]),
];

export const passkeyNotTakenOnTrustFailures = (input: {
  readonly registered: PhoneMessage;
  readonly devices: CommandOutput;
  readonly channelId: string;
}): string[] => {
  const devices = printedDevices(input.devices);
  if (devices === undefined)
    return [...exitFailures(input.devices, 0), 'relay devices list printed no readable list'];
  const held = devices.find((entry) => entry.channelId === input.channelId)?.passkeyRegistered;
  return [
    ...exitFailures(input.devices, 0),
    ...(phoneErrorCode(input.registered) === 'assertion-rejected'
      ? []
      : [`Stendar took a passkey it could not verify (${phoneErrorCode(input.registered)})`]),
    ...(held === false
      ? []
      : [`relay devices list shows a passkey on that phone (${String(held)})`]),
  ];
};

const verifierStopId = () =>
  PhoneStopIdSchema.parse(randomBytes(PHONE_STOP_ID_BYTES).toString('base64url'));

const phoneApprovalCap = '100';
const phoneStatementOpening = 'Phone decisions are weaker than the CLI.';

export const phoneSettingsFailures = (input: {
  readonly changed: CommandOutput;
  readonly devices: CommandOutput;
  readonly channelId: string;
}): string[] => {
  const changed = changedSchema.safeParse(lastPrinted(input.changed.stdout)).data;
  const devices = printedDevices(input.devices);
  const settings = devices?.find((entry) => entry.channelId === input.channelId)?.decisionSettings;
  return [
    ...exitFailures(input.changed, 0),
    ...exitFailures(input.devices, 0),
    ...(devices === undefined ? ['relay devices list printed no readable list'] : []),
    ...(input.changed.stderr.includes(phoneStatementOpening)
      ? []
      : ['relay devices decisions showed no weakness statement for a phone']),
    ...(changed?.kind === 'changed'
      ? []
      : [`relay devices decisions printed ${JSON.stringify(lastPrinted(input.changed.stdout))}`]),
    ...(settings?.kind === 'approve_and_reject' && settings.cap?.amount === phoneApprovalCap
      ? []
      : [`relay devices list shows the settings ${JSON.stringify(settings)}`]),
  ];
};

export const phoneStopFailures = (input: {
  readonly stopped: PhoneMessage;
  readonly listed: CommandOutput;
  readonly authority: CommandOutput;
  readonly resumed: CommandOutput;
  readonly afterResume: CommandOutput;
}): string[] => {
  const cancelled = stoppedCancelled(input.stopped);
  const stoppedScopes = emergencyListSchema
    .safeParse(lastPrinted(input.listed.stdout))
    .data?.restrictions.map((restriction) => restriction.scopeKey);
  const granted = grantedAuthoritySchema.safeParse(lastPrinted(input.authority.stdout)).data;
  const resumed = resumedSchema.safeParse(lastPrinted(input.resumed.stdout)).data;
  const afterResume = emergencyListSchema.safeParse(lastPrinted(input.afterResume.stdout)).data
    ?.restrictions;
  return [
    ...exitFailures(input.listed, 0),
    ...exitFailures(input.authority, 0),
    ...exitFailures(input.resumed, 0),
    ...exitFailures(input.afterResume, 0),
    ...(cancelled === undefined
      ? [`the phone did not stop everything (${phoneErrorCode(input.stopped)})`]
      : cancelled === 0
        ? []
        : [`the phone stop cancelled ${String(cancelled)} actions where none waits`]),
    ...(stoppedScopes?.includes('global') === true
      ? []
      : [`emergency list did not hold the global stop (${JSON.stringify(stoppedScopes)})`]),
    ...(granted?.kind === 'emergency-authority-granted' && granted.capability === 'resume'
      ? []
      : ['emergency authority did not grant resume']),
    ...(resumed?.kind === 'resumed' ? [] : [`emergency resume printed ${String(resumed?.kind)}`]),
    ...(afterResume?.length === 0
      ? []
      : [`emergency list still holds a restriction (${JSON.stringify(afterResume)})`]),
  ];
};

const renamedFailures = (input: {
  readonly rename: CommandOutput;
  readonly status: PolledStatus;
  readonly channelId: string;
}): string[] => {
  const changed = changedSchema.safeParse(lastPrinted(input.rename.stdout)).data;
  const phones = input.status.status?.phones ?? [];
  return [
    ...exitFailures(input.rename, 0),
    ...exitFailures(input.status.result, 0),
    ...(changed?.channelId === input.channelId
      ? []
      : ['relay devices rename did not report the change']),
    ...(phones.some(
      (phone) => phone.channelId === input.channelId && phone.name === renamedPhoneName,
    )
      ? []
      : ['relay status did not show the new name']),
  ];
};

interface RevokeObservation {
  readonly revoke: CommandOutput;
  readonly notice: string;
  readonly refused: RefusalOutcome;
  readonly beforeRefusal: PolledStatus;
  readonly status: PolledStatus;
  readonly devices: CommandOutput;
}

const revokedFailures = (observation: RevokeObservation, channelId: string): string[] => {
  const changed = changedSchema.safeParse(lastPrinted(observation.revoke.stdout)).data;
  return [
    ...exitFailures(observation.revoke, 0),
    ...exitFailures(observation.beforeRefusal.result, 0),
    ...exitFailures(observation.status.result, 0),
    ...exitFailures(observation.devices, 0),
    ...(changed?.channelId === channelId ? [] : ['relay devices revoke did not report the change']),
    ...(observation.notice === peerWentOffline
      ? []
      : [`the revoked phone saw ${observation.notice}, not an offline peer`]),
    ...refusalFailures('the revoked phone', observation.refused),
    ...relayLinkUpFailures(observation.beforeRefusal, 'while that phone was still paired'),
    ...relayLinkIdleFailures(observation.status, 'once the revoked phone had been refused'),
    ...(observation.status.status?.phones.length === 0
      ? []
      : ['relay status still lists a paired phone']),
    ...noStoredPhoneFailures(observation.devices, 'relay devices list still shows a paired phone'),
  ];
};

const wrongCodeFailures = (input: {
  readonly pairing: PairingRun;
  readonly notice: string;
  readonly rejoined: RefusalOutcome;
  readonly status: PolledStatus;
  readonly devices: CommandOutput;
}): string[] => {
  const ended = wrongCodeEndSchema.safeParse(lastPrinted(input.pairing.run?.stdout ?? '')).data;
  const { outcome } = input.pairing;
  return [
    ...(input.pairing.detail === undefined ? [] : [input.pairing.detail]),
    ...(input.pairing.run === undefined ? [] : exitFailures(input.pairing.run, rejectedExitCode)),
    ...(input.pairing.code === undefined
      ? ['the terminal showed no code to type on the phone']
      : []),
    ...(outcome.kind === 'failed' ? [outcome.detail] : []),
    ...(outcome.kind === 'refused' && outcome.attemptsLeft.join(',') === '2,1,0'
      ? []
      : ['Stendar did not refuse three wrong codes with 2, 1 and then 0 tries left']),
    ...(input.pairing.transcript.includes(wrongCodeNotice)
      ? []
      : ['the terminal did not say that a phone did not prove the code']),
    ...(ended === undefined ? ['relay pair did not report the pairing ended on wrong codes'] : []),
    ...(input.notice === peerWentOffline
      ? []
      : [`the phone that typed wrong codes saw ${input.notice}, not an offline peer`]),
    ...refusalFailures('the pairing code that wrong codes ended', input.rejoined),
    ...relayLinkIdleFailures(input.status, 'once the ended pairing code had been refused'),
    ...exitFailures(input.status.result, 0),
    ...noStoredPhoneFailures(input.devices, 'a pairing that wrong codes ended stored a phone'),
  ];
};

const disabledFailures = (input: {
  readonly disable: CommandOutput;
  readonly again: CommandOutput;
  readonly status: PolledStatus;
}): string[] => {
  const disabled = disabledSchema.safeParse(lastPrinted(input.disable.stdout)).data;
  const again = disabledSchema.safeParse(lastPrinted(input.again.stdout)).data;
  return [
    ...exitFailures(input.disable, 0),
    ...exitFailures(input.again, 0),
    ...exitFailures(input.status.result, 0),
    ...(disabled?.kind === 'disabled' ? [] : ['relay disable did not turn the relay off']),
    ...(again?.kind === 'already_disabled'
      ? []
      : ['a second relay disable did not report the relay already off']),
    ...(input.status.status?.relay.state === 'disabled'
      ? []
      : ['relay status did not show the relay off']),
  ];
};

const phoneSocketOf = (outcome: PhoneRun): PhoneSocket | undefined => {
  if (outcome.kind === 'served') return outcome.phone.socket;
  return outcome.kind === 'refused' ? outcome.pairing.socket : undefined;
};

const peerStateFor = async (outcome: PhoneRun, signal: AbortSignal): Promise<string> => {
  const socket = phoneSocketOf(outcome);
  return socket === undefined ? 'none' : awaitPeerOffline(socket, signal);
};

interface RelayEnableAttempt {
  attempted: boolean;
}

export const leftRelayOff = (
  context: Pick<ScenarioContext, 'runCliResult' | 'passphrase'>,
): Promise<boolean> =>
  context.runCliResult(['relay', 'disable', '--automation'], `${context.passphrase}\n`).then(
    (result) => result.status === 0,
    () => false,
  );

const drive = async (
  context: ScenarioContext,
  relay: VerifierRelay,
  enabling: RelayEnableAttempt,
): Promise<InvariantResult[]> => {
  const results: InvariantResult[] = [];
  const automation = `${context.passphrase}\n`;
  const run = (args: readonly string[]) =>
    context.runCliResult([...args, '--automation'], automation);

  const beforeEnable = await readStatus(context);
  context.writeEvidence(artifacts.statusBeforeEnable, commandEvidence(beforeEnable.result));
  enabling.attempted = true;
  const enable = await run(['relay', 'enable', '--url', relay.url]);
  context.writeEvidence(artifacts.enable, commandEvidence(enable));
  const afterEnable = await statusUntil(context, (status) => status.relay.state === 'enabled');
  context.writeEvidence(artifacts.statusAfterEnable, commandEvidence(afterEnable.result));
  results.push(
    verdict(
      'paired-phone-relay-enabled',
      enabledRelayFailures({ before: beforeEnable, enable, after: afterEnable, url: relay.url }),
    ),
  );
  const withoutTerminal = await run(['relay', 'pair', '--name', firstPhoneName]);
  context.writeEvidence(artifacts.withoutTerminal, commandEvidence(withoutTerminal));
  results.push(
    verdict('paired-phone-pairing-needs-a-terminal', needsTerminalFailures(withoutTerminal)),
  );
  if (results.some((result) => result.status === 'failed')) return results;

  const pairing = await pairAtTerminal({
    context,
    name: firstPhoneName,
    phone: (link, code, waiting) =>
      phoneThroughPairing({ link, code, relayUrl: relay.url, waiting, signal: context.signal }),
  });
  context.writeEvidence(artifacts.pair, JSON.stringify(pairingRecord(pairing)));
  results.push(verdict('paired-phone-paired-at-terminal', pairedFailures(pairing)));
  const channelId = pairedChannelId(pairing);
  const served = pairing.outcome;
  if (channelId === undefined || served.kind !== 'served') return results;

  const answer = await served.phone.request({
    version: 1,
    type: 'list-recent-decisions',
    requestId: 'verify-recent-decisions',
  });
  context.writeEvidence(artifacts.phoneRequest, JSON.stringify(answer));
  const afterPairing = await statusUntil(
    context,
    (status) =>
      status.phones.length === 1 &&
      status.phones.every((phone) => phone.connected && phone.lastContactAt !== null),
  );
  context.writeEvidence(artifacts.statusAfterPairing, commandEvidence(afterPairing.result));
  const devices = await run(['relay', 'devices', 'list']);
  context.writeEvidence(artifacts.devices, commandEvidence(devices));
  results.push(
    verdict(
      'paired-phone-listed-and-served',
      servedFailures({ answer, status: afterPairing, devices, channelId }),
    ),
  );

  const waitingAction = `act_${'0'.repeat(32)}`;
  const begunWithoutPasskey = await served.phone.request({
    version: 1,
    type: 'begin-decision',
    requestId: 'verify-begin-approve',
    actionId: waitingAction,
    outcome: 'approve',
  });
  const decidedWithoutPasskey = await served.phone.request({
    version: 1,
    type: 'decide',
    requestId: 'verify-decide',
    challengeId: `ppc_${'0'.repeat(32)}`,
    assertion: {
      credentialId: unverifiablePasskeyField,
      clientDataJSON: unverifiablePasskeyField,
      authenticatorData: unverifiablePasskeyField,
      signature: unverifiablePasskeyField,
    },
  });
  context.writeEvidence(
    artifacts.decisionWithoutPasskey,
    JSON.stringify({ begun: begunWithoutPasskey, decided: decidedWithoutPasskey }),
  );
  results.push(
    verdict(
      'paired-phone-approval-needs-a-passkey',
      decisionWithoutPasskeyFailures({
        begun: begunWithoutPasskey,
        decided: decidedWithoutPasskey,
      }),
    ),
  );

  const begunRegistration = await served.phone.request({
    version: 1,
    type: 'begin-passkey-registration',
    requestId: 'verify-begin-registration',
  });
  const challengeId = registrationChallengeId(begunRegistration);
  const registered = await served.phone.request({
    version: 1,
    type: 'register-passkey',
    requestId: 'verify-register-passkey',
    challengeId: challengeId ?? `ppc_${'0'.repeat(32)}`,
    credentialId: unverifiablePasskeyField,
    clientDataJSON: unverifiablePasskeyField,
    attestationObject: unverifiablePasskeyField,
  });
  const devicesAfterRegistration = await run(['relay', 'devices', 'list']);
  context.writeEvidence(
    artifacts.passkeyNotTakenOnTrust,
    JSON.stringify({
      begun: begunRegistration,
      registered,
      devices: commandEvidence(devicesAfterRegistration),
    }),
  );
  results.push(
    verdict('paired-phone-passkey-verified-not-taken-on-trust', [
      ...(challengeId === undefined ? ['Stendar issued no registration challenge'] : []),
      ...passkeyNotTakenOnTrustFailures({
        registered,
        devices: devicesAfterRegistration,
        channelId,
      }),
    ]),
  );

  const stopped = await served.phone.request({
    version: 1,
    type: 'emergency-stop',
    requestId: 'verify-emergency-stop',
    stopId: verifierStopId(),
  });
  const stopListed = await run(['emergency', 'list']);
  context.writeEvidence(
    artifacts.phoneStop,
    JSON.stringify({ stopped, listed: commandEvidence(stopListed) }),
  );
  const resumeAuthority = await run([
    'emergency',
    'authority',
    '--capability',
    'resume',
    '--scope',
    'global',
  ]);
  const resumed = await run(['emergency', 'resume', '--scope', 'global']);
  const afterResume = await run(['emergency', 'list']);
  context.writeEvidence(
    artifacts.afterPhoneStop,
    JSON.stringify({
      authority: commandEvidence(resumeAuthority),
      resumed: commandEvidence(resumed),
      listed: commandEvidence(afterResume),
    }),
  );
  results.push(
    verdict(
      'paired-phone-stops-everything-under-notify',
      phoneStopFailures({
        stopped,
        listed: stopListed,
        authority: resumeAuthority,
        resumed,
        afterResume,
      }),
    ),
  );

  const raised = await run([
    'relay',
    'devices',
    'decisions',
    channelId,
    '--mode',
    'approve-and-reject',
    '--cap',
    phoneApprovalCap,
    '--accept-weakness',
  ]);
  const devicesAfterRaise = await run(['relay', 'devices', 'list']);
  context.writeEvidence(
    artifacts.phoneSettings,
    JSON.stringify({
      changed: commandEvidence(raised),
      devices: commandEvidence(devicesAfterRaise),
    }),
  );
  results.push(
    verdict(
      'paired-phone-settings-raised-at-the-terminal',
      phoneSettingsFailures({ changed: raised, devices: devicesAfterRaise, channelId }),
    ),
  );

  const rename = await run(['relay', 'devices', 'rename', channelId, renamedPhoneName]);
  context.writeEvidence(artifacts.rename, commandEvidence(rename));
  const afterRename = await statusUntil(
    context,
    (status) =>
      status.phones.some((phone) => phone.name === renamedPhoneName) && relayConnected(status),
  );
  context.writeEvidence(artifacts.statusAfterRename, commandEvidence(afterRename.result));
  results.push(
    verdict('paired-phone-renamed', renamedFailures({ rename, status: afterRename, channelId })),
  );

  const revoke = await run(['relay', 'devices', 'revoke', channelId]);
  context.writeEvidence(artifacts.revoke, commandEvidence(revoke));
  const revokedNotice = await peerStateFor(served, context.signal);
  const refusedAfterRevoke = await refusalOf({
    attempt: () => revokedPhoneAttempt(served.mailbox, context.signal),
    signal: context.signal,
  });
  const afterRevoke = await statusUntil(
    context,
    (status) => status.phones.length === 0 && relayIdle(status),
  );
  const devicesAfterRevoke = await run(['relay', 'devices', 'list']);
  context.writeEvidence(
    artifacts.afterRevoke,
    JSON.stringify({
      notice: revokedNotice,
      refusal: refusalRecord(refusedAfterRevoke),
      statusWhilePaired: commandEvidence(afterRename.result),
      status: commandEvidence(afterRevoke.result),
      devices: commandEvidence(devicesAfterRevoke),
    }),
  );
  results.push(
    verdict(
      'paired-phone-revoked',
      revokedFailures(
        {
          revoke,
          notice: revokedNotice,
          refused: refusedAfterRevoke,
          beforeRefusal: afterRename,
          status: afterRevoke,
          devices: devicesAfterRevoke,
        },
        channelId,
      ),
    ),
  );

  const wrongCodePairing = await pairAtTerminal({
    context,
    name: wrongCodePhoneName,
    phone: (link, code) => phoneTypingWrongCodes({ link, code, signal: context.signal }),
  });
  const wrongCodePhone = wrongCodePairing.outcome;
  const wrongCodeNoticeSeen = await peerStateFor(wrongCodePhone, context.signal);
  const rejoined: RefusalOutcome =
    wrongCodePhone.kind === 'refused'
      ? await refusalOf({
          attempt: () => cancelledPairingAttempt(wrongCodePhone.pairing.code, context.signal),
          signal: context.signal,
        })
      : { kind: 'unanswered', detail: 'the phone never typed a code' };
  const afterWrongCodes = await statusUntil(context, relayIdle);
  const devicesAfterWrongCodes = await run(['relay', 'devices', 'list']);
  context.writeEvidence(
    artifacts.wrongCodes,
    JSON.stringify({
      pair: pairingRecord(wrongCodePairing),
      notice: wrongCodeNoticeSeen,
      rejoinedRefusal: refusalRecord(rejoined),
      status: commandEvidence(afterWrongCodes.result),
      devices: commandEvidence(devicesAfterWrongCodes),
    }),
  );
  results.push(
    verdict(
      'paired-phone-wrong-codes-end-pairing',
      wrongCodeFailures({
        pairing: wrongCodePairing,
        notice: wrongCodeNoticeSeen,
        rejoined,
        status: afterWrongCodes,
        devices: devicesAfterWrongCodes,
      }),
    ),
  );

  const disable = await run(['relay', 'disable']);
  context.writeEvidence(artifacts.disable, commandEvidence(disable));
  const again = await run(['relay', 'disable']);
  const afterDisable = await statusUntil(context, (status) => status.relay.state === 'disabled');
  context.writeEvidence(
    artifacts.statusAfterDisable,
    JSON.stringify({
      again: commandEvidence(again),
      status: commandEvidence(afterDisable.result),
    }),
  );
  results.push(
    verdict(
      'paired-phone-relay-disabled',
      disabledFailures({ disable, again, status: afterDisable }),
    ),
  );
  return results;
};

const observe = async (context: ScenarioContext): Promise<readonly InvariantResult[]> => {
  const relay = await startVerifierRelay();
  const enabling: RelayEnableAttempt = { attempted: false };
  try {
    return await drive(context, relay, enabling);
  } finally {
    closePhoneSockets();
    if (enabling.attempted) await leftRelayOff(context);
    await relay.stop();
  }
};

export const pairedPhoneScenario: ScenarioModule = {
  name: 'paired-phone',
  invariantIds: pairedPhoneInvariants,
  prerequisites: ['daemon-and-doctor'],
  entrypoints: [builtDaemonEntry, builtCliEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'workspace',
    platforms: ['linux'],
    terminal: 'pseudo-terminal',
  },
  artifacts: Object.values(artifacts),
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => observe(context),
  },
};
