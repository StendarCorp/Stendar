import type { Writable } from 'node:stream';
import type { Command } from 'commander';
import { defectOnRejection } from '@stendar/control/resources';
import { exitingOnTermination } from '@stendar/control/resources/termination';
import { Effect } from 'effect';
import { encodeQR } from 'qr';
import {
  MESSAGING_CHANNELS_READ_OPERATION,
  MessagingChannelIdSchema,
  MessagingDecisionSettingsSchema,
  PairedPhoneNameSchema,
  RELAY_PAIRING_CANCEL_OPERATION,
  RELAY_PAIRING_READ_OPERATION,
  RELAY_PAIRING_CONFIRM_HANDSHAKE_MILLISECONDS,
  RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS,
  RELAY_STATUS_READ_OPERATION,
  RelayStatusViewSchema,
  RelayUrlSchema,
  TERMINAL_CODE_ATTEMPTS,
  TerminalCodeSchema,
  type MessagingChannelId,
  type MessagingDecisionSettings,
  type PairedPhoneName,
  type RelayPairingView,
} from '@stendar/control/authority/messaging';
import {
  relayDeviceRenameContract,
  relayDeviceRevokeContract,
  relayDisableContract,
  relayEnableContract,
  relayPairingStartContract,
  relayStatusReadContract,
} from '@stendar/control/authority/messaging/operations';
import type { ConsentOutcome } from './consent-prompt.js';
import {
  changeDecisionSettings,
  decisionSettingsOf,
  type DecisionSettingsChannel,
} from './decision-settings.js';
import {
  confirmedNoLimitFields,
  noLimitConfirmations,
  type NoLimitField,
} from './no-limit-confirmation.js';
import {
  changeState,
  containsSecretField,
  contractExitCode,
  type CuratedBinder,
  type CuratedConnection,
  descriptor,
  integer,
  record,
  type OutcomeContract,
  type ReadConnection,
  type RecordValue,
  reportingLostAnswersFor,
  secretFd,
  succeededOrReported,
  text,
} from './curated-support.js';
import { listedChannels, type MessagingConsentStep } from './curated-messaging.js';
import { checkState } from './outcome-unknown.js';
import { checkPhonePage, type PageFileFetch, type PhonePageCheck } from './phone-page-check.js';
import type { ExpectedPhonePage } from './release-stamp.js';
import type { SecretRead } from './secret-input.js';
import { integrationExitCodes } from './execute.js';
import { literal } from './terminal-terms.js';

type RelayAdmissionKind = 'shared-secret' | 'admission-token';

type RelayAdmissionInput =
  | { readonly kind: 'none' }
  | { readonly kind: 'read'; readonly fd: number | undefined };

export type RelayCommand =
  | {
      readonly kind: 'relay-enable';
      readonly relay:
        | { readonly kind: 'user-operated'; readonly url: string }
        | { readonly kind: 'stendar-operated' };
      readonly admission: RelayAdmissionInput;
    }
  | { readonly kind: 'relay-disable' }
  | { readonly kind: 'relay-status' }
  | { readonly kind: 'relay-check-page' }
  | { readonly kind: 'relay-pair'; readonly name: PairedPhoneName }
  | { readonly kind: 'relay-devices-list' }
  | {
      readonly kind: 'relay-devices-rename';
      readonly channelId: MessagingChannelId;
      readonly name: PairedPhoneName;
    }
  | { readonly kind: 'relay-devices-revoke'; readonly channelId: MessagingChannelId }
  | {
      readonly kind: 'relay-devices-decisions';
      readonly channelId: MessagingChannelId;
      readonly settings: MessagingDecisionSettings;
      readonly acceptWeakness: boolean;
      readonly confirmedNoLimit: ReadonlySet<NoLimitField>;
    };

export interface RelayRuntime {
  readonly stdout: { readonly write: (text: string) => unknown };
  readonly stderr: Writable;
  readonly connection: CuratedConnection;
  readonly interactive: boolean;
  readonly terminalColumns: number | undefined;
  readonly now: () => number;
  readonly pause?: (milliseconds: number) => Effect.Effect<void>;
  readonly readAdmission: (input: {
    readonly fd: number | undefined;
    readonly kind: RelayAdmissionKind;
  }) => Effect.Effect<SecretRead>;
  readonly confirmSteps: (steps: readonly MessagingConsentStep[]) => Effect.Effect<ConsentOutcome>;
  readonly expectedPhonePage: ExpectedPhonePage;
  readonly fetchPageFile: PageFileFetch;
}

export type RelayReadCommand = Extract<
  RelayCommand,
  { readonly kind: 'relay-status' | 'relay-check-page' | 'relay-devices-list' }
>;

export type RelayReadRuntime = Pick<
  RelayRuntime,
  'stdout' | 'stderr' | 'expectedPhonePage' | 'fetchPageFile'
> & { readonly connection: ReadConnection };

const defaultPhoneName = 'Phone';
const pairingReadMilliseconds = RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS / 5;
const finishingMilliseconds = 2 * RELAY_PAIRING_CONFIRM_HANDSHAKE_MILLISECONDS;
const rejectedExitCode = integrationExitCodes.rejection;
const protocolErrorExitCode = integrationExitCodes.protocolError;
const lightOnDark = '\u001b[97;40m';
const resetColors = '\u001b[0m';

const optionalDescriptor = (value: unknown, flag: string): number | undefined => {
  if (value === undefined) return undefined;
  const fd = descriptor(text(value));
  if (fd === undefined) throw new Error(`${flag} must be a file descriptor number.`);
  return fd;
};

const admissionInput = (
  source: RecordValue,
  flags: {
    readonly prompt: string;
    readonly fd: string;
    readonly promptKey: string;
    readonly fdKey: string;
  },
): RelayAdmissionInput | undefined => {
  const fd = optionalDescriptor(source[flags.fdKey], flags.fd);
  if (fd !== undefined && source[flags.promptKey] === true) {
    throw new Error(`Pass ${flags.prompt} or ${flags.fd}, not both.`);
  }
  if (fd !== undefined) return { kind: 'read', fd };
  return source[flags.promptKey] === true ? { kind: 'read', fd: undefined } : undefined;
};

const sharedSecretFlags = {
  prompt: '--shared-secret',
  fd: '--shared-secret-fd',
  promptKey: 'sharedSecret',
  fdKey: 'sharedSecretFd',
};

const admissionTokenFlags = {
  prompt: '--admission-token',
  fd: '--admission-token-fd',
  promptKey: 'admissionToken',
  fdKey: 'admissionTokenFd',
};

const enableCommand = (
  options: unknown,
): { readonly command: RelayCommand; readonly secretFd: number | undefined } => {
  const source = record(options) ?? {};
  const given = text(source.url);
  const url = given !== undefined && URL.canParse(given) ? new URL(given).href : given;
  const hosted = source.hosted === true;
  if ((url === undefined) === !hosted) {
    throw new Error(
      'Pass --url <wss URL> for a user-operated relay or --hosted for the Stendar-operated relay: --url or --hosted, not both.',
    );
  }
  const sharedSecret = admissionInput(source, sharedSecretFlags);
  const admissionToken = admissionInput(source, admissionTokenFlags);
  if (hosted && sharedSecret !== undefined) {
    throw new Error('--shared-secret and --shared-secret-fd go with --url.');
  }
  if (!hosted && admissionToken !== undefined) {
    throw new Error('--admission-token and --admission-token-fd go with --hosted.');
  }
  const admission = sharedSecret ?? admissionToken ?? { kind: 'none' as const };
  const passphraseFd = secretFd(options);
  if (admission.kind === 'read' && admission.fd !== undefined && admission.fd === passphraseFd) {
    throw new Error('The relay secret descriptor and --secret-fd must name different descriptors.');
  }
  if (url !== undefined && !RelayUrlSchema.safeParse(url).success) {
    throw new Error(
      '--url must be a wss: address with no user name or password, or a ws: address on this computer for a test relay.',
    );
  }
  return {
    command: {
      kind: 'relay-enable',
      relay: url === undefined ? { kind: 'stendar-operated' } : { kind: 'user-operated', url },
      admission,
    },
    secretFd: passphraseFd,
  };
};

const phoneName = (value: unknown): PairedPhoneName => {
  const parsed = PairedPhoneNameSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('--name must be 1 to 64 characters with no control characters.');
  }
  return parsed.data;
};

const channelIdOf = (value: unknown): MessagingChannelId => {
  const parsed = MessagingChannelIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('Name the phone by the channel ID that stendar relay devices list shows.');
  }
  return parsed.data;
};

export const registerRelayCommands = (
  program: Command,
  bind: CuratedBinder<RelayCommand>,
  bindRead: CuratedBinder<RelayReadCommand>,
): void => {
  const relay = program
    .command('relay')
    .description('Pair phones with this Stendar through a relay');
  bind(
    relay
      .command('enable')
      .description(
        'Turn the relay on, at the wss: address of a user-operated relay or at the Stendar-operated relay',
      )
      .option('--url <url>')
      .option('--hosted')
      .option(sharedSecretFlags.prompt)
      .option(`${sharedSecretFlags.fd} <fd>`)
      .option(admissionTokenFlags.prompt)
      .option(`${admissionTokenFlags.fd} <fd>`)
      .option('--secret-fd <fd>'),
    (options) => enableCommand(options),
  );
  bind(
    relay
      .command('disable')
      .description('Turn the relay off and close every relay connection')
      .option('--secret-fd <fd>'),
    (options) => ({ command: { kind: 'relay-disable' }, secretFd: secretFd(options) }),
  );
  bindRead(
    relay
      .command('status')
      .description('Show the relay address, whether it is connected, and each phone')
      .option('--secret-fd <fd>'),
    (options) => ({ command: { kind: 'relay-status' }, secretFd: secretFd(options) }),
  );
  bindRead(
    relay
      .command('check-page')
      .description(
        'Fetch the phone page that the relay serves and compare its SHA-256 with the page this Stendar expects',
      )
      .option('--secret-fd <fd>'),
    (options) => ({ command: { kind: 'relay-check-page' }, secretFd: secretFd(options) }),
  );
  bind(
    relay
      .command('pair')
      .description('Pair a phone: show a one-time link, then a code to type on the phone')
      .option('--name <name>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'relay-pair',
          name: phoneName(source.name === undefined ? defaultPhoneName : text(source.name)),
        },
        secretFd: secretFd(options),
      };
    },
  );
  const devices = relay.command('devices').description('List, rename and revoke paired phones');
  bindRead(devices.command('list').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'relay-devices-list' },
    secretFd: secretFd(options),
  }));
  bind(
    devices.command('rename <channelId> <name>').option('--secret-fd <fd>'),
    (channelId, name, options) => ({
      command: {
        kind: 'relay-devices-rename',
        channelId: channelIdOf(channelId),
        name: phoneName(name),
      },
      secretFd: secretFd(options),
    }),
  );
  bind(devices.command('revoke <channelId>').option('--secret-fd <fd>'), (channelId, options) => ({
    command: { kind: 'relay-devices-revoke', channelId: channelIdOf(channelId) },
    secretFd: secretFd(options),
  }));
  bind(
    devices
      .command('decisions <channelId>')
      .description('Set what a paired phone may decide, and the cap on what it may approve')
      .option('--mode <mode>')
      .option('--cap <usd>')
      .option('--accept-weakness')
      .option(noLimitConfirmations.perActionNotional.flag)
      .option('--secret-fd <fd>'),
    (channelId, options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'relay-devices-decisions',
          channelId: channelIdOf(channelId),
          settings: decisionSettingsOf(source),
          acceptWeakness: source.acceptWeakness === true,
          confirmedNoLimit: confirmedNoLimitFields(source),
        },
        secretFd: secretFd(options),
      };
    },
  );
};

const line = (runtime: Pick<RelayRuntime, 'stdout'>, value: unknown): void => {
  runtime.stdout.write(`${JSON.stringify(value)}\n`);
};

const invoke = (
  runtime: Pick<RelayReadRuntime, 'connection'>,
  operationId: string,
  input: unknown,
): Effect.Effect<RecordValue | undefined, unknown> =>
  Effect.map(changeState(runtime.connection, succeededOrReported, operationId, input), (result) =>
    containsSecretField(result) ? undefined : record(result),
  );

const malformedResponse = (runtime: Pick<RelayRuntime, 'stdout' | 'stderr'>): number => {
  line(runtime, { kind: 'command-failed', code: 'MALFORMED_RESPONSE' });
  runtime.stderr.write('malformed runtime response\n');
  return protocolErrorExitCode;
};

const printed = (
  runtime: Pick<RelayRuntime, 'stdout' | 'stderr'>,
  contract: OutcomeContract,
  result: RecordValue | undefined,
): number => {
  if (result === undefined) return malformedResponse(runtime);
  line(runtime, result);
  return contractExitCode(contract, result);
};

const admissionKind = (
  command: Extract<RelayCommand, { readonly kind: 'relay-enable' }>,
): RelayAdmissionKind =>
  command.relay.kind === 'stendar-operated' ? 'admission-token' : 'shared-secret';

const STENDAR_OPERATED_RELAY_NOTICE = [
  'Stendar Corp. operates the Stendar-operated Relay.',
  'It sees connection metadata, such as IP addresses and connection times, but it cannot decrypt the traffic it forwards between this computer and your phone.',
  'Using the Stendar-operated Relay accepts the Terms: https://stendar.com/legal/terms',
  'Privacy: https://stendar.com/legal/privacy',
].join('\n');

const enable = (
  command: Extract<RelayCommand, { readonly kind: 'relay-enable' }>,
  runtime: RelayRuntime,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    if (command.relay.kind === 'stendar-operated') {
      runtime.stderr.write(`${STENDAR_OPERATED_RELAY_NOTICE}\n`);
    }
    if (command.admission.kind === 'none') {
      return printed(
        runtime,
        relayEnableContract,
        yield* invoke(runtime, relayEnableContract.operationId, { relay: command.relay }),
      );
    }
    const admission = yield* runtime.readAdmission({
      fd: command.admission.fd,
      kind: admissionKind(command),
    });
    if (admission.kind === 'rejected') {
      runtime.stderr.write(`${admission.message}\n`);
      line(runtime, { kind: 'command-failed', code: 'ADMISSION_UNREADABLE' });
      return rejectedExitCode;
    }
    const result = yield* Effect.ensuring(
      admission.reveal((value) =>
        invoke(runtime, relayEnableContract.operationId, {
          relay: command.relay,
          admission: value,
        }),
      ),
      Effect.sync(() => admission.wipe()),
    );
    return printed(runtime, relayEnableContract, result);
  });

const qrRows = (link: string): readonly string[] =>
  encodeQR(link, 'ascii', { ecc: 'low' })
    .split('\n')
    .filter((row) => row.length > 0);

const showLink = (runtime: RelayRuntime, link: string, expiresAt: string): void => {
  const rows = qrRows(link);
  const width = Math.max(...rows.map((row) => [...row].length));
  if (runtime.terminalColumns !== undefined && width <= runtime.terminalColumns) {
    runtime.stderr.write(`${rows.map((row) => `${lightOnDark}${row}${resetColors}`).join('\n')}\n`);
    runtime.stderr.write(
      "Scan this code with the phone's camera, or open this link on the phone:\n",
    );
  } else {
    runtime.stderr.write('Open this link on the phone:\n');
  }
  runtime.stderr.write(
    `${link}\nThe link works once, until ${expiresAt}. Whoever opens it first can pair, so show it only to your phone.\n`,
  );
};

type FollowedPairing =
  | { readonly kind: 'paired'; readonly channelId: MessagingChannelId }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'ended'; readonly result: RecordValue }
  | { readonly kind: 'expired'; readonly unsettled: boolean };

type ShownCode = Pick<
  Extract<RelayPairingView, { readonly kind: 'awaiting_code' }>,
  'code' | 'attemptsLeft'
>;

const codeOf = (
  read: RecordValue,
): { readonly kind: 'shown'; readonly shown: ShownCode } | { readonly kind: 'malformed' } => {
  const code = TerminalCodeSchema.safeParse(read.code);
  const attemptsLeft = integer(read.attemptsLeft);
  return code.success && attemptsLeft !== undefined
    ? { kind: 'shown', shown: { code: code.data, attemptsLeft } }
    : { kind: 'malformed' };
};

const tries = (attemptsLeft: number): string =>
  attemptsLeft === 1 ? '1 try left' : `${attemptsLeft} tries left`;

const showCode = (runtime: RelayRuntime, shown: ShownCode, before: ShownCode | undefined): void => {
  if (before === undefined) {
    runtime.stderr.write(
      `The phone connected. Type this code on the phone: ${shown.code.slice(0, 3)} ${shown.code.slice(3)}\nPairing ends after ${TERMINAL_CODE_ATTEMPTS} wrong codes.\n`,
    );
  }
  if (shown.attemptsLeft < (before?.attemptsLeft ?? TERMINAL_CODE_ATTEMPTS)) {
    runtime.stderr.write(
      `A phone did not prove the code, ${tries(shown.attemptsLeft)}. If you did not type a code, or your phone says Stendar did not accept a code that matches this one, press Ctrl+C. Stendar stops taking codes for this pairing within ${String(RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS / 1000)} seconds of this command stopping.\n`,
    );
  }
};

const follow = (
  runtime: RelayRuntime,
  pairingId: string,
  expiresAt: number,
): Effect.Effect<FollowedPairing, unknown> =>
  Effect.gen(function* () {
    const pause = runtime.pause ?? ((milliseconds: number) => Effect.sleep(milliseconds));
    let shown: ShownCode | undefined;
    let open = true;
    let overtime = false;
    for (;;) {
      const now = runtime.now();
      if (now >= expiresAt && (!open || now >= expiresAt + finishingMilliseconds)) break;
      const read = yield* invoke(runtime, RELAY_PAIRING_READ_OPERATION, { pairingId });
      if (read?.kind === 'finishing' && now >= expiresAt && !overtime) {
        overtime = true;
        runtime.stderr.write(
          'The pairing link expired while Stendar was finishing the pairing. Waiting up to 1 minute for Stendar to say how it ended.\n',
        );
      }
      if (read?.kind === 'awaiting_code') {
        const current = codeOf(read);
        if (current.kind === 'malformed') return { kind: 'malformed' as const };
        showCode(runtime, current.shown, shown);
        shown = current.shown;
      } else if (read?.kind !== 'waiting' && read?.kind !== 'finishing') {
        const channelId = MessagingChannelIdSchema.safeParse(read?.channelId);
        if (read?.kind === 'paired' && channelId.success) {
          return { kind: 'paired' as const, channelId: channelId.data };
        }
        return { kind: 'ended' as const, result: read ?? { kind: 'unknown' } };
      }
      open = read?.kind !== 'waiting';
      const left = expiresAt - runtime.now();
      yield* pause(
        left > 0 ? Math.max(1, Math.min(pairingReadMilliseconds, left)) : pairingReadMilliseconds,
      );
    }
    return { kind: 'expired' as const, unsettled: open };
  });

const cancelled = (
  runtime: RelayRuntime,
  pairingId: string,
  outcome: string,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const cancel = yield* invoke(runtime, RELAY_PAIRING_CANCEL_OPERATION, { pairingId });
    line(runtime, { kind: outcome, cancelled: cancel?.kind === 'cancelled' });
    return rejectedExitCode;
  });

const pair = (
  command: Extract<RelayCommand, { readonly kind: 'relay-pair' }>,
  runtime: RelayRuntime,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    if (!runtime.interactive) {
      runtime.stderr.write(
        'Pairing needs a terminal that shows you the code to type on the phone.\n',
      );
      line(runtime, { kind: 'command-failed', code: 'CONFIRMATION_REQUIRED' });
      return rejectedExitCode;
    }
    const started = yield* invoke(runtime, relayPairingStartContract.operationId, {
      name: command.name,
    });
    const pairingId = text(started?.pairingId);
    const link = text(started?.link);
    const expiresAt = text(started?.expiresAt);
    if (started === undefined) return malformedResponse(runtime);
    if (started.kind !== 'started') return printed(runtime, relayPairingStartContract, started);
    if (pairingId === undefined || link === undefined || expiresAt === undefined) {
      return malformedResponse(runtime);
    }
    line(runtime, { kind: 'pairing-started', pairingId, expiresAt });
    showLink(runtime, link, expiresAt);
    const followed = yield* exitingOnTermination(follow(runtime, pairingId, Date.parse(expiresAt)));
    switch (followed.kind) {
      case 'expired': {
        if (followed.unsettled) {
          runtime.stderr.write(
            `Stendar did not say how the pairing ended. Run \`stendar relay devices list\`, and if it lists a phone named ${command.name} that you did not pair, revoke it.\n`,
          );
        }
        return yield* cancelled(runtime, pairingId, 'pairing-expired');
      }
      case 'ended':
        line(
          runtime,
          followed.result.kind === 'ended'
            ? { kind: 'pairing-ended', pairingId, reason: followed.result.reason }
            : followed.result,
        );
        if (followed.result.reason === 'wrong_code') {
          runtime.stderr.write(
            `A phone did not prove the code ${String(TERMINAL_CODE_ATTEMPTS)} times, so Stendar ended the pairing and stored no phone. If you did not type them, or you typed the code this terminal showed, someone else opened the link. Run stendar relay pair again to pair your phone.\n`,
          );
        }
        if (followed.result.reason === 'phone_kept') {
          runtime.stderr.write(
            `The pairing failed after Stendar stored the phone, and Stendar could not remove it. Run \`stendar relay devices list\` and revoke the phone named ${command.name}.\n`,
          );
        }
        return rejectedExitCode;
      case 'paired':
        line(runtime, { kind: 'paired', channelId: followed.channelId });
        return 0;
      case 'malformed':
        yield* invoke(runtime, RELAY_PAIRING_CANCEL_OPERATION, { pairingId });
        return malformedResponse(runtime);
    }
  });

type ActivePhoneRead =
  | ({ readonly kind: 'phone' } & DecisionSettingsChannel)
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed' };

const activePhone = (
  read: RecordValue | undefined,
  channelId: MessagingChannelId,
): ActivePhoneRead => {
  const listed = listedChannels(read);
  if (listed.kind === 'malformed') return { kind: 'malformed' };
  const phone = listed.channels.find(
    (entry) =>
      entry.channelKind === 'paired-phone' &&
      entry.channelId === channelId &&
      entry.state === 'active',
  );
  if (phone === undefined) return { kind: 'none' };
  const version = integer(phone.version);
  const settings = MessagingDecisionSettingsSchema.safeParse(phone.decisionSettings);
  return version !== undefined && settings.success
    ? { kind: 'phone', channelId, version, settings: settings.data }
    : { kind: 'malformed' };
};

const phoneDecisions = (
  command: Extract<RelayCommand, { readonly kind: 'relay-devices-decisions' }>,
  runtime: RelayRuntime,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const phone = activePhone(
      yield* invoke(runtime, MESSAGING_CHANNELS_READ_OPERATION, {}),
      command.channelId,
    );
    if (phone.kind === 'malformed') return malformedResponse(runtime);
    if (phone.kind === 'none') {
      line(runtime, { kind: 'command-failed', code: 'NO_ACTIVE_PHONE' });
      return rejectedExitCode;
    }
    return yield* changeDecisionSettings({
      runtime,
      kind: 'paired-phone',
      channel: phone,
      request: command,
      question: literal('Turn on these phone decisions? [y/N] '),
    });
  });

const connectionFailureExitCode = integrationExitCodes.connectionFailure;

const pageCheckExitCode: Readonly<Record<PhonePageCheck['kind'], number>> = {
  match: integrationExitCodes.success,
  'no-expected-hash': integrationExitCodes.success,
  changed: rejectedExitCode,
  unreachable: connectionFailureExitCode,
};

const pageCheckSentence = (check: PhonePageCheck): string => {
  switch (check.kind) {
    case 'match':
      return `The phone page at ${check.page} matches the page this Stendar expects.`;
    case 'no-expected-hash':
      return `This Stendar build records no expected phone page, so compare ${check.served} with the phone page SHA-256 on the release page.`;
    case 'changed':
      return `The phone page at ${check.page} differs from the page this Stendar expects. Do not approve from the phone until the relay serves the expected page, or run your own relay.`;
    case 'unreachable':
      return `The phone page at ${check.page} could not be read (${check.file}: ${check.reason}), so nothing was compared.`;
  }
};

const checkPage = (runtime: RelayReadRuntime): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const status = RelayStatusViewSchema.safeParse(
      yield* invoke(runtime, RELAY_STATUS_READ_OPERATION, {}),
    );
    if (!status.success) return malformedResponse(runtime);
    const relay = status.data.relay;
    if (relay.state === 'disabled') {
      line(runtime, { kind: 'command-failed', code: 'RELAY_DISABLED' });
      runtime.stderr.write('The relay is off, so there is no page to check.\n');
      return rejectedExitCode;
    }
    const check = yield* defectOnRejection(() =>
      checkPhonePage({
        relayUrl: relay.endpoint.url,
        expected: runtime.expectedPhonePage,
        fetchFile: runtime.fetchPageFile,
      }),
    );
    line(runtime, { kind: 'page-check', check });
    runtime.stderr.write(`${pageCheckSentence(check)}\n`);
    return pageCheckExitCode[check.kind];
  });

const devicesList = (runtime: RelayReadRuntime): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const read = yield* invoke(runtime, MESSAGING_CHANNELS_READ_OPERATION, {});
    if (read === undefined || !Array.isArray(read.channels)) return malformedResponse(runtime);
    line(runtime, {
      kind: 'devices',
      devices: read.channels.filter((channel) => record(channel)?.channelKind === 'paired-phone'),
    });
    return 0;
  });

const runRelayRead = (
  command: RelayReadCommand,
  runtime: RelayReadRuntime,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'relay-status':
      return Effect.map(invoke(runtime, relayStatusReadContract.operationId, {}), (result) =>
        printed(runtime, relayStatusReadContract, result),
      );
    case 'relay-check-page':
      return checkPage(runtime);
    case 'relay-devices-list':
      return devicesList(runtime);
  }
};

const runRelay = (command: RelayCommand, runtime: RelayRuntime): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'relay-status':
    case 'relay-check-page':
    case 'relay-devices-list':
      return runRelayRead(command, runtime);
    case 'relay-enable':
      return enable(command, runtime);
    case 'relay-disable':
      return Effect.map(invoke(runtime, relayDisableContract.operationId, {}), (result) =>
        printed(runtime, relayDisableContract, result),
      );
    case 'relay-pair':
      return pair(command, runtime);
    case 'relay-devices-rename':
      return Effect.map(
        invoke(runtime, relayDeviceRenameContract.operationId, {
          channelId: command.channelId,
          name: command.name,
        }),
        (result) => printed(runtime, relayDeviceRenameContract, result),
      );
    case 'relay-devices-revoke':
      return Effect.map(
        invoke(runtime, relayDeviceRevokeContract.operationId, { channelId: command.channelId }),
        (result) => printed(runtime, relayDeviceRevokeContract, result),
      );
    case 'relay-devices-decisions':
      return phoneDecisions(command, runtime);
  }
};

export const runRelayCommand = (
  command: RelayCommand,
  runtime: RelayRuntime,
): Effect.Effect<number, unknown> =>
  runRelay(command, runtime).pipe(
    reportingLostAnswersFor(runtime, { advise: () => checkState(['stendar', 'relay', 'status']) }),
  );

export const runRelayReadCommand = (
  command: RelayReadCommand,
  runtime: RelayReadRuntime,
): Effect.Effect<number, unknown> =>
  runRelayRead(command, runtime).pipe(
    reportingLostAnswersFor(runtime, { advise: () => checkState(['stendar', 'relay', 'status']) }),
  );
