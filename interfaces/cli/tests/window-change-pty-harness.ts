import { readlinkSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import {
  askConsent,
  askProtectedChoice,
  consentOutcomeOf,
} from '../src/integration/consent-prompt.ts';
import { readCommandSecret, typedAheadRuling } from '../src/integration/secret-input.ts';
import { literal } from '../src/integration/terminal-terms.ts';
import {
  harnessLoaded,
  heldMarker,
  holdSignal,
  stallProcessFor,
  widenQuietWindowWhenAsked,
} from './pty-driver.ts';
import { choiceWait, isWindowChangePrompt, linkedPrompts, onePrompt } from './window-change.ts';

harnessLoaded();
widenQuietWindowWhenAsked();

const [asked, reportPath] = process.argv.slice(2);
if (!isWindowChangePrompt(asked) || reportPath === undefined) {
  throw new Error('usage: window-change-pty-harness.ts linked|choice|secret <report path>');
}

const heldMilliseconds = 300;

process.on(holdSignal, () => {
  process.stdout.write(`${heldMarker}\n`);
  stallProcessFor(heldMilliseconds);
});
process.stdout.write(`<<TTY:${readlinkSync('/proc/self/fd/0')}>><<PID:${String(process.pid)}>>\n`);

const terminal = { stdin: process.stdin, stdinIsTTY: process.stdin.isTTY === true };

const linked = async () => {
  const taken: string[] = [];
  const step = (phrase: 'first' | 'second') => ({
    shown: phrase === 'first' ? literal(linkedPrompts.first) : literal(linkedPrompts.second),
    echo: phrase,
    accepts: (answer: string) => {
      taken.push(answer);
      return answer === phrase;
    },
  });
  const answer = await Effect.runPromise(
    askConsent({ stderr: process.stderr, input: terminal }, () => [
      { above: literal(''), steps: [step('first'), step('second')] },
    ]),
  );
  return { outcome: consentOutcomeOf(answer), taken };
};

const choice = async () => {
  const answer = await Effect.runPromise(
    askProtectedChoice({
      stream: process.stdin,
      output: process.stderr,
      prompt: onePrompt.choice,
      choices: ['left', 'right'],
      limit: 65,
      wait: choiceWait,
      refusals: {
        unavailable: 'unavailable',
        unreadable: 'unreadable',
        outputNotTerminal: 'output not a terminal',
        tooSmall: 'too small',
      },
    }),
  );
  return { outcome: typeof answer === 'string' ? answer : answer.message };
};

const secret = async () => {
  const read = await Effect.runPromise(
    readCommandSecret({
      ...terminal,
      stderr: process.stderr,
      secretFd: undefined,
      login: true,
      prompt: onePrompt.secret,
      readFileDescriptor: () => {
        throw new Error('this read uses the terminal');
      },
      readLimit: 64,
      typedAhead: typedAheadRuling('keep'),
    }),
  );
  return { outcome: read.kind === 'rejected' ? read.message : read.reveal((text) => text) };
};

const report = await { linked, choice, secret }[asked]();
writeFileSync(reportPath, `${JSON.stringify(report)}\n`);
