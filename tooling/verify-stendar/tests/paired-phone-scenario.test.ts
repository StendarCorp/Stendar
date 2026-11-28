import { describe, expect, it } from 'vitest';

import type { PairedPhoneErrorCode } from '@stendar/paired-phone-protocol';
import type { PhoneSocket } from '../src/paired-phone-harness.js';
import type { CommandOutput } from '../src/product-command.js';
import {
  decisionWithoutPasskeyFailures,
  leftRelayOff,
  needsTerminalFailures,
  noStoredPhoneFailures,
  passkeyNotTakenOnTrustFailures,
  phoneSettingsFailures,
  phoneStopFailures,
  pairingLinkIn,
  refusalFailures,
  refusalOf,
  shownCode,
  wrongCodeFor,
  type RefusalAttempt,
} from '../src/scenarios/paired-phone.js';

const link = 'https://pair.stendar.test/p#PAIRINGCODEPLACEHOLDERFORTHISTEST';
const notice = 'Open this link on the phone:\n';
const after = '\r\nThe link works once, until 2026-11-27T04:00:00.000Z.\r\n';

describe('verify-stendar paired phone scenario link reading', () => {
  it('reads no link while the terminal holds only part of one', () => {
    const partial = link.slice(0, link.length - 12);

    expect(pairingLinkIn(`${notice}${partial}`)).toBeUndefined();
  });

  it('reads the whole link once the terminal has written the line that holds it', () => {
    const partial = `${notice}${link.slice(0, link.length - 12)}`;

    expect(pairingLinkIn(`${partial}${link.slice(link.length - 12)}${after}`)).toBe(link);
  });
});

describe('verify-stendar paired phone scenario code reading', () => {
  it('reads the six-digit code that relay pair tells the person to type on the phone, and no code before that line', () => {
    const shown =
      'The phone connected. Type this code on the phone: 042 817\r\nPairing ends after 3 wrong codes.\r\n';

    expect(shownCode(`${notice}${link}${after}`)).toBeUndefined();
    expect(shownCode(`${notice}${link}${after}${shown}`)).toBe('042817');
  });

  it('types three different codes that each differ from the code the terminal shows, also at the top of the range', () => {
    for (const code of ['000000', '042817', '999998', '999999']) {
      const typed = [0, 1, 2].map((attempt) => wrongCodeFor(code, attempt));

      expect(typed.every((entry) => /^[0-9]{6}$/u.test(entry) && entry !== code)).toBe(true);
      expect(new Set(typed).size).toBe(3);
    }
  });
});

const mailboxNotOpen = 4003;

const recordingSocket = (): { readonly socket: PhoneSocket; readonly closes: () => number } => {
  let closes = 0;
  return {
    socket: {
      notices: () => new Promise(() => undefined),
      frames: () => new Promise(() => undefined),
      closed: new Promise(() => undefined),
      send: () => undefined,
      close: () => {
        closes += 1;
      },
    },
    closes: () => closes,
  };
};

const answering = (
  attempts: readonly RefusalAttempt[],
): { readonly attempt: () => Promise<RefusalAttempt>; readonly made: () => number } => {
  let made = 0;
  return {
    attempt: () => {
      const answer = attempts[Math.min(made, attempts.length - 1)];
      made += 1;
      if (answer === undefined) throw new Error('the stub had no answer to give');
      return Promise.resolve(answer);
    },
    made: () => made,
  };
};

describe('verify-stendar paired phone scenario refusal watch', () => {
  it('stops at a connection the relay still serves, closes it, and asks no second time', async () => {
    const held = recordingSocket();
    const stub = answering([
      { kind: 'served', detail: 'the mailbox stayed open', socket: held.socket },
      { kind: 'refused', closeCode: mailboxNotOpen },
    ]);

    const outcome = await refusalOf({
      attempt: stub.attempt,
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({ kind: 'served', detail: 'the mailbox stayed open' });
    expect(stub.made()).toBe(1);
    expect(held.closes()).toBe(1);
  });

  it('asks again while the relay gives no answer and reports the refusal that follows', async () => {
    const stub = answering([
      { kind: 'unanswered', detail: 'the phone could not reach the relay' },
      { kind: 'refused', closeCode: mailboxNotOpen },
    ]);

    const outcome = await refusalOf({
      attempt: stub.attempt,
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({ kind: 'refused', closeCode: mailboxNotOpen });
    expect(stub.made()).toBe(2);
  });

  it('stops asking once its own deadline has passed and names that deadline', async () => {
    const stub = answering([{ kind: 'unanswered', detail: 'the relay answered nothing' }]);

    const outcome = await refusalOf({
      attempt: stub.attempt,
      signal: new AbortController().signal,
      deadlineMs: 0,
    });

    expect(outcome).toEqual({
      kind: 'unanswered',
      detail: 'the relay answered nothing within 0 ms',
    });
    expect(stub.made()).toBe(1);
  });

  it('names a served connection, an unanswered attempt, and a wrong close code as failures', () => {
    expect([
      refusalFailures('the revoked phone', { kind: 'refused', closeCode: mailboxNotOpen }),
      refusalFailures('the revoked phone', { kind: 'refused', closeCode: 1000 }),
      refusalFailures('the revoked phone', { kind: 'served', detail: 'it handshook again' }),
      refusalFailures('the revoked phone', { kind: 'unanswered', detail: 'no answer came' }),
    ]).toEqual([
      [],
      ['the revoked phone was refused with 1000, not 4003'],
      ['the revoked phone was served again: it handshook again'],
      ['the revoked phone was never refused: no answer came'],
    ]);
  });
});

const disableAnswering = (
  answer: (args: readonly string[]) => Promise<CommandOutput>,
): {
  readonly runCliResult: (args: readonly string[], input?: string) => Promise<CommandOutput>;
  readonly calls: () => readonly { readonly args: readonly string[]; readonly input: string }[];
} => {
  const calls: { readonly args: readonly string[]; readonly input: string }[] = [];
  return {
    runCliResult: (args, input) => {
      calls.push({ args, input: input ?? '' });
      return answer(args);
    },
    calls: () => calls,
  };
};

const exited = (status: number): Promise<CommandOutput> =>
  Promise.resolve({ status, stdout: '', stderr: '' });

describe('verify-stendar paired phone scenario relay cleanup', () => {
  it('turns the relay off through the automation path and answers that it did', async () => {
    const cli = disableAnswering(() => exited(0));

    const left = await leftRelayOff({ runCliResult: cli.runCliResult, passphrase: 'open sesame' });

    expect(left).toBe(true);
    expect(cli.calls()).toEqual([
      { args: ['relay', 'disable', '--automation'], input: 'open sesame\n' },
    ]);
  });

  it('answers that the relay stayed on when the command refuses or cannot run', async () => {
    const refusing = disableAnswering(() => exited(2));
    const broken = disableAnswering(() => Promise.reject(new Error('the CLI could not start')));

    const answers = await Promise.all([
      leftRelayOff({ runCliResult: refusing.runCliResult, passphrase: 'open sesame' }),
      leftRelayOff({ runCliResult: broken.runCliResult, passphrase: 'open sesame' }),
    ]);

    expect(answers).toEqual([false, false]);
  });
});

describe('verify-stendar paired phone scenario terminal requirement', () => {
  it('passes only on exit 2 with the confirmation refusal the command prints', () => {
    const refusal = '{"kind":"command-failed","code":"CONFIRMATION_REQUIRED"}\n';

    expect([
      needsTerminalFailures({ status: 2, stdout: refusal, stderr: '' }),
      needsTerminalFailures({ status: 0, stdout: refusal, stderr: '' }),
      needsTerminalFailures({
        status: 2,
        stdout: '{"kind":"command-failed","code":"PROTOCOL_ERROR"}\n',
        stderr: '',
      }),
      needsTerminalFailures({ status: 2, stdout: '{"kind":"pairing-started"}\n', stderr: '' }),
    ]).toEqual([
      [],
      ['exited 0, not 2'],
      ['relay pair without a terminal did not refuse with CONFIRMATION_REQUIRED'],
      ['relay pair without a terminal did not refuse with CONFIRMATION_REQUIRED'],
    ]);
  });
});

describe('verify-stendar paired phone scenario stored phones', () => {
  it('fails on an unreadable devices list or a listed phone, and passes on an empty list', () => {
    const devices = (stdout: string): CommandOutput => ({ status: 0, stdout, stderr: '' });
    const phone = {
      channelId: 'chn_placeholder',
      channelKind: 'paired-phone',
      state: 'active',
      name: 'Test phone',
      passkeyRegistered: false,
    };

    expect([
      noStoredPhoneFailures(devices('not json\n'), 'a phone stayed stored'),
      noStoredPhoneFailures(devices('{"kind":"command-failed"}\n'), 'a phone stayed stored'),
      noStoredPhoneFailures(devices('{"kind":"devices","devices":[]}\n'), 'a phone stayed stored'),
      noStoredPhoneFailures(
        devices(`${JSON.stringify({ kind: 'devices', devices: [phone] })}\n`),
        'a phone stayed stored',
      ),
    ]).toEqual([
      ['relay devices list printed no readable list'],
      ['relay devices list printed no readable list'],
      [],
      ['a phone stayed stored'],
    ]);
  });
});

const phoneError = (code: PairedPhoneErrorCode) => ({
  kind: 'message' as const,
  message: { version: 1 as const, type: 'error' as const, requestId: 'r1', code },
});

const okCommand = (stdout: string): CommandOutput => ({ status: 0, stdout, stderr: '' });

const deviceLine = (held: boolean, decisionSettings?: unknown) =>
  JSON.stringify({
    kind: 'devices',
    devices: [
      {
        channelId: 'mch_1',
        channelKind: 'paired-phone',
        state: 'active',
        name: 'Verifier phone',
        passkeyRegistered: held,
        ...(decisionSettings === undefined ? {} : { decisionSettings }),
      },
    ],
  });

const statedCommand = (stdout: string): CommandOutput => ({
  status: 0,
  stdout,
  stderr: 'Phone decisions are weaker than the CLI. An approval needs this phone to confirm it.\n',
});

const approveUpTo100 = {
  kind: 'approve_and_reject',
  cap: { kind: 'bounded', amount: '100' },
};

describe('verify-stendar paired phone scenario decision end states', () => {
  it('passes only when a phone with no passkey begins no approval and answers no challenge of its own', () => {
    expect([
      decisionWithoutPasskeyFailures({
        begun: phoneError('passkey-missing'),
        decided: phoneError('challenge-rejected'),
      }),
      decisionWithoutPasskeyFailures({
        begun: {
          kind: 'message',
          message: {
            version: 1,
            type: 'decision-challenge',
            requestId: 'r1',
            challengeId: `ppc_${'a'.repeat(32)}`,
            challenge: 'AAEC',
            expiresAt: '2026-11-27T04:00:00.000Z',
            credentialId: 'AAEC',
            relyingPartyId: 'relay.test',
            actionId: `act_${'0'.repeat(32)}`,
            outcome: 'approve',
          },
        },
        decided: phoneError('challenge-rejected'),
      }),
      decisionWithoutPasskeyFailures({
        begun: phoneError('passkey-missing'),
        decided: phoneError('passkey-missing'),
      }),
    ]).toEqual([
      [],
      ['the phone began an approval with no passkey (message:decision-challenge)'],
      ['a challenge Stendar never issued was not refused as one (passkey-missing)'],
    ]);
  });

  it('passes only when Stendar refuses a passkey it cannot verify and stores none', () => {
    expect([
      passkeyNotTakenOnTrustFailures({
        registered: phoneError('assertion-rejected'),
        devices: okCommand(`${deviceLine(false)}\n`),
        channelId: 'mch_1',
      }),
      passkeyNotTakenOnTrustFailures({
        registered: {
          kind: 'message',
          message: { version: 1, type: 'passkey-registered', requestId: 'r1' },
        },
        devices: okCommand(`${deviceLine(true)}\n`),
        channelId: 'mch_1',
      }),
    ]).toEqual([
      [],
      [
        'Stendar took a passkey it could not verify (message:passkey-registered)',
        'relay devices list shows a passkey on that phone (true)',
      ],
    ]);
  });

  it('passes only when the terminal raised the settings behind the phone statement', () => {
    const changed = statedCommand(
      `${JSON.stringify({ kind: 'changed', channelId: 'mch_1', version: 5 })}\n`,
    );
    const devices = okCommand(`${deviceLine(false, approveUpTo100)}\n`);

    expect([
      phoneSettingsFailures({ changed, devices, channelId: 'mch_1' }),
      phoneSettingsFailures({
        changed: { ...changed, stderr: 'Telegram decisions are weaker than the CLI.\n' },
        devices: okCommand(`${deviceLine(false)}\n`),
        channelId: 'mch_1',
      }),
      phoneSettingsFailures({
        changed: statedCommand(`${JSON.stringify({ kind: 'declined' })}\n`),
        devices,
        channelId: 'mch_1',
      }),
    ]).toEqual([
      [],
      [
        'relay devices decisions showed no weakness statement for a phone',
        'relay devices list shows the settings undefined',
      ],
      ['relay devices decisions printed {"kind":"declined"}'],
    ]);
  });

  it('passes only when the phone stops everything and the person resumes it', () => {
    const stopped = {
      kind: 'message' as const,
      message: {
        version: 1 as const,
        type: 'stopped' as const,
        requestId: 'r1',
        cancelled: 0,
      },
    };
    const listed = okCommand(
      `${JSON.stringify({ kind: 'emergency', restrictions: [{ scopeKey: 'global' }] })}\n`,
    );
    const authority = okCommand(
      `${JSON.stringify({ kind: 'emergency-authority-granted', capability: 'resume' })}\n`,
    );
    const resumed = okCommand(`${JSON.stringify({ kind: 'resumed' })}\n`);
    const empty = okCommand(`${JSON.stringify({ kind: 'emergency', restrictions: [] })}\n`);

    expect([
      phoneStopFailures({ stopped, listed, authority, resumed, afterResume: empty }),
      phoneStopFailures({
        stopped: phoneError('not-found'),
        listed: empty,
        authority,
        resumed,
        afterResume: empty,
      }),
      phoneStopFailures({ stopped, listed, authority, resumed, afterResume: listed }),
    ]).toEqual([
      [],
      [
        'the phone did not stop everything (not-found)',
        'emergency list did not hold the global stop ([])',
      ],
      ['emergency list still holds a restriction ([{"scopeKey":"global"}])'],
    ]);
  });
});
