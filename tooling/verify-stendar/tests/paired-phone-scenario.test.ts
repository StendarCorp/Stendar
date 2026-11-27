import { describe, expect, it } from 'vitest';

import type { PhoneSocket } from '../src/paired-phone-harness.js';
import type { CommandOutput } from '../src/product-command.js';
import {
  leftRelayOff,
  needsTerminalFailures,
  noStoredPhoneFailures,
  pairingLinkIn,
  refusalFailures,
  refusalOf,
  type RefusalAttempt,
} from '../src/scenarios/paired-phone.js';

const link = 'https://pair.stendar.test/p#pairing-code-placeholder-for-this-test';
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
  it('fails when the devices list cannot be read instead of reading it as no phone', () => {
    const devices = (stdout: string): CommandOutput => ({ status: 0, stdout, stderr: '' });
    const phone = {
      channelId: 'chn_placeholder',
      channelKind: 'paired-phone',
      state: 'active',
      name: 'Test phone',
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
