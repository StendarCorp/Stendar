import { fileURLToPath } from 'node:url';
import { recordProcess, signalProcess } from '@stendar/control/resources/process-signal';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import { cancelledAnswerText } from './passphrase-terminal-harness.js';
import {
  bundleHarness,
  harnessProcessId,
  harnessTerminal,
  harnessTestBound,
  heldMarker,
  holdSignal,
  inCookedMode,
  realTerminalReason,
  resizeTerminal,
  runHarnessAtTerminal,
  scriptAvailable,
  shownAgainNotice,
  typedInTwoBursts,
  type BundledHarness,
  type TerminalSize,
  type TypeAtTerminal,
} from './pty-driver.js';
import { choiceWait, linkedPrompts, onePrompt, type WindowChangePrompt } from './window-change.js';

const runBoundMilliseconds = 15_000;
vi.setConfig({ testTimeout: harnessTestBound(2 * runBoundMilliseconds) });
const firstPrompt = 'Type first: ';
const secondPrompt = linkedPrompts.second;
const larger: TerminalSize = { rows: 30, columns: 100 };
const standard: TerminalSize = { rows: 24, columns: 80 };
const tooSmall: TerminalSize = { rows: 2, columns: 20 };

interface AtThePrompt {
  readonly type: TypeAtTerminal;
  readonly typeOnceWaiting: (text: string, written?: () => void) => void;
  readonly resize: (size: TerminalSize) => void;
  readonly signal: (signal: NodeJS.Signals) => void;
}

type Act = (at: AtThePrompt) => void;

let bundled: BundledHarness | undefined;

beforeAll(async () => {
  bundled = await bundleHarness(
    fileURLToPath(new URL('./window-change-pty-harness.ts', import.meta.url)),
  );
  return () => bundled?.remove();
});

const actAtEachShowing = (acts: Readonly<Record<string, readonly Act[]>>, onHeld?: Act) => {
  const shown = new Map<string, number>();
  let actedAt = 0;
  let held = false;
  return (transcript: string, type: TypeAtTerminal) => {
    const at: AtThePrompt = {
      type: (text, options) => type(text, { ...options, now: true }),
      typeOnceWaiting: (text, written) => type(text, written === undefined ? {} : { written }),
      resize: (size) => {
        const terminal = harnessTerminal(transcript);
        if (terminal === undefined) throw new Error('the harness did not name its terminal');
        resizeTerminal(terminal, size);
      },
      signal: (signal) => {
        const pid = harnessProcessId(transcript);
        const owned = pid === undefined ? undefined : recordProcess(pid);
        if (owned !== undefined) signalProcess(owned, signal);
      },
    };
    if (!held && transcript.includes(heldMarker)) {
      held = true;
      onHeld?.(at);
    }
    for (const [prompt, act] of Object.entries(acts)) {
      if (transcript.length === actedAt || !transcript.endsWith(prompt)) continue;
      actedAt = transcript.length;
      const showing = shown.get(prompt) ?? 0;
      shown.set(prompt, showing + 1);
      act[showing]?.(at);
    }
  };
};

const promptedAtTerminal = async (
  asked: WindowChangePrompt,
  acts: Readonly<Record<string, readonly Act[]>>,
  onHeld?: Act,
  widensQuietWindow = false,
) => {
  if (bundled === undefined) throw new Error('the harness was not bundled');
  const run = await runHarnessAtTerminal({
    harness: bundled.path,
    args: (reportPath) => [asked, reportPath],
    boundMilliseconds: runBoundMilliseconds,
    startSize: standard,
    terminalModeAfterExit: true,
    widensQuietWindow,
    onTranscript: actAtEachShowing(acts, onHeld),
  });
  expect(run.code, run.transcript).toBe(0);
  expect(inCookedMode(run.terminalModeAfterExit), run.terminalModeAfterExit).toBe(true);
  return {
    report: run.report,
    transcript: run.transcript.replaceAll('\r\n', '\n'),
    noticed: run.transcript.split(shownAgainNotice).length - 1,
  };
};

const typed =
  (text: string): Act =>
  ({ typeOnceWaiting }) =>
    typeOnceWaiting(text);

const typedAtEachShowing = (text: string): readonly Act[] =>
  Array.from({ length: 20 }, () => typed(text));

const changedThenTyped = (change: Act, text: string): readonly Act[] => [
  (at) => {
    change(at);
    at.type(text);
  },
  ...typedAtEachShowing(text),
];

const held: Act = ({ signal }) => signal(holdSignal);

describe('a prompt that shows its answer, when the window of a real terminal changes while it waits', () => {
  it('takes the answers when one resize that still fits is followed by more window-change signals', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const resizedWithExtraSignals: Act = ({ resize, signal }) => {
      resize(larger);
      for (let extra = 0; extra < 3; extra += 1) signal('SIGWINCH');
    };
    const { report } = await promptedAtTerminal('linked', {
      [firstPrompt]: changedThenTyped(resizedWithExtraSignals, 'first\r'),
      [secondPrompt]: typedAtEachShowing('second\r'),
    });

    expect(report).toEqual({ outcome: 'confirmed', taken: ['first', 'second'] });
  });

  it('counts no answer typed before the terms were shown again, when a shrink and restore arrive as one signal', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const { report } = await promptedAtTerminal(
      'linked',
      { [firstPrompt]: [held, typed('no\r')] },
      ({ resize, type }) => {
        resize(tooSmall);
        resize(standard);
        type('first\rsecond\r');
      },
    );

    expect(report).toEqual({ outcome: 'declined', taken: ['no'] });
  });

  it('shows the first question again with its answer when the window changes at the second, and asks only the second again', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const { report, transcript } = await promptedAtTerminal('linked', {
      [firstPrompt]: [typed('first\r')],
      [secondPrompt]: changedThenTyped(({ resize }) => resize(larger), 'second\r'),
    });

    expect(report).toEqual({ outcome: 'confirmed', taken: ['first', 'second'] });
    expect(transcript).toContain(
      `${shownAgainNotice} Type the answer again.\n${linkedPrompts.first}first\n${secondPrompt}second\n`,
    );
  });

  it('takes no part of a paste that spans the resize, at the question it was pasted into or the next', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const paste = 'first\rsecond\rfirst\rsecond\r';
    const { report } = await promptedAtTerminal('linked', {
      [firstPrompt]: [
        ({ resize, type }) => {
          resize(larger);
          typedInTwoBursts(type, { first: paste, second: paste, pauseMilliseconds: 20 });
        },
        typed('no\r'),
      ],
      [secondPrompt]: [typed('no\r')],
    });

    expect(report).toEqual({ outcome: 'declined', taken: ['no'] });
  });

  it('takes the answers typed once a flood of window-change signals stops, and none typed during it', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const { report } = await promptedAtTerminal('linked', {
      [firstPrompt]: [
        ({ signal, type }) => {
          for (let sent = 0; sent < 1000; sent += 1) {
            signal('SIGWINCH');
            if (sent === 500) type('no\r');
          }
        },
        ...typedAtEachShowing('first\r'),
      ],
      [secondPrompt]: typedAtEachShowing('second\r'),
    });

    expect(report).toEqual({ outcome: 'confirmed', taken: ['first', 'second'] });
  });

  it('ends at Ctrl-C or Ctrl-D typed right after a resize', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const endedBy = async (key: string) => {
      const typedAfterResize: Act = ({ resize, type }) => {
        resize(larger);
        type(key);
      };
      const terms = await promptedAtTerminal('linked', { [firstPrompt]: [typedAfterResize] });
      const choice = await promptedAtTerminal('choice', { [onePrompt.choice]: [typedAfterResize] });
      return [terms.report, choice.report];
    };

    const ended = [{ outcome: 'declined', taken: [] }, { outcome: cancelledAnswerText }];
    expect(await endedBy('\u0003')).toEqual(ended);
    expect(await endedBy('\u0004')).toEqual(ended);
  });

  it('refuses without another key when a resize drops an Enter and the next one leaves the terms unable to fit', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const { report, noticed } = await promptedAtTerminal(
      'linked',
      {
        [firstPrompt]: [
          ({ resize, type }) => {
            resize(larger);
            type('first\r');
            resize(tooSmall);
          },
        ],
      },
      undefined,
      true,
    );

    expect({ report, noticed }).toEqual({
      report: { outcome: 'terminal-too-small', taken: [] },
      noticed: 0,
    });
  });

  it('refuses an answer once a resize left the terms unable to fit, even after the window grows back', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const { report, noticed } = await promptedAtTerminal('linked', {
      [firstPrompt]: [
        ({ resize, typeOnceWaiting }) => {
          resize(tooSmall);
          typeOnceWaiting('fir', () => resize(standard));
          typeOnceWaiting('st\r');
        },
      ],
    });

    expect({ report, noticed }).toEqual({
      report: { outcome: 'terminal-too-small', taken: [] },
      noticed: 0,
    });
  });

  it('ends a choice at its one wait, however often the question was shown again', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const { report, noticed } = await promptedAtTerminal('choice', {
      [onePrompt.choice]: Array.from(
        { length: 100 },
        (): Act =>
          ({ signal }) => {
            signal('SIGWINCH');
          },
      ),
    });

    expect(report).toEqual({ outcome: choiceWait.message });
    expect(noticed).toBeGreaterThan(3);
  });
});

describe('a prompt that hides its answer, when the window of a real terminal changes while it waits', () => {
  it('keeps what was typed before a resize and joins what is typed after it', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const { report, noticed } = await promptedAtTerminal('secret', {
      [onePrompt.secret]: [
        ({ resize, typeOnceWaiting }) => {
          typeOnceWaiting('before the resize, ', () => resize(larger));
          typeOnceWaiting('and after\r');
        },
      ],
    });

    expect({ report, noticed }).toEqual({
      report: { outcome: 'before the resize, and after' },
      noticed: 0,
    });
  });
});
