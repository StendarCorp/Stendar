import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import { consentSites } from './consent-inventory.js';
import {
  acceptRequest,
  consentTerminalSites as sites,
  type ConsentSiteCase,
  type Size,
  tooSmall,
} from './consent-terminal-sites.js';
import {
  cancelledAnswerText,
  stillArrivingText,
  unshownAnswerText,
} from './passphrase-terminal-harness.js';
import {
  againWheneverShownAgain,
  answerInOrder,
  bundleHarness,
  harnessProcessId,
  harnessTestBound,
  heldMarker,
  processWaitingOrGone,
  inCookedMode,
  realTerminalReason,
  resumedMarker,
  runHarnessAtTerminal,
  scriptAvailable,
  shownAgainNotice,
  streamedInputArgument,
  streamingStartsMarker,
  typeAfterHeldResizes,
  typedInTwoBursts,
  type TypeAtTerminal,
  afterEachWrite,
  typeAfterResize,
  type BundledHarness,
  type PtyRun,
  type TypedAnswer,
  signalOnceReady,
  waitingRecheckMilliseconds,
  type SignalOnceReady,
} from './pty-driver.js';
import { recordProcess } from '@stendar/control/resources/process-signal';

const harnessSource = fileURLToPath(new URL('./consent-pty-harness.ts', import.meta.url));
let bundled: BundledHarness | undefined;
let harness = harnessSource;

vi.setConfig({ maxConcurrency: 3 });

beforeAll(async () => {
  bundled = await bundleHarness(harnessSource);
  harness = bundled.path;
});

afterAll(async () => {
  await bundled?.remove();
});
const runBoundMilliseconds = 15_000;
const harnessRunsPerRuleAtMost = 2;
const testBoundMilliseconds = Number(
  harnessRunsPerRuleAtMost * harnessTestBound(runBoundMilliseconds),
);
const notOnTerminal = 'Keep stderr on the terminal';
const streamEveryMilliseconds = 20;

describe('the real-terminal consent matrix', () => {
  it('drives every site the consent inventory lists, and no other', () => {
    expect(sites.map((site) => site.site).toSorted()).toEqual(
      consentSites
        .filter((site) => site.coveredInProcessBy === undefined)
        .map((site) => site.site)
        .toSorted(),
    );
  });

  it('names an existing in-process test for each inventory site it cannot reach on a real terminal', () => {
    const setupTests = readFileSync(new URL('./setup-ceremony.test.ts', import.meta.url), 'utf8');

    for (const site of consentSites) {
      if (site.coveredInProcessBy !== undefined) {
        expect(setupTests).toContain(`it('${site.coveredInProcessBy}`);
      }
    }
  });
});

const consentAtTerminal = (
  site: ConsentSiteCase,
  input: {
    readonly size?: Size;
    readonly stderrToFile?: boolean;
    readonly unassigned?: boolean;
    readonly exitsByItself?: boolean;
    readonly leftoverAfterExit?: boolean;
    readonly widensQuietWindow?: boolean;
    readonly stallAfter?: string;
    readonly marksResumed?: boolean;
    readonly stallBefore?: string;
    readonly streamed?: { readonly text: string; readonly startsWhen?: () => boolean };
    readonly onTranscript?: (transcript: string, type: TypeAtTerminal) => void;
  },
): Promise<PtyRun> =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [
      site.site,
      reportPath,
      ...(input.streamed !== undefined && input.streamed.startsWhen === undefined
        ? [streamedInputArgument]
        : []),
    ],
    boundMilliseconds: runBoundMilliseconds,
    env: {
      STENDAR_HARNESS_TERMINAL: `${String(input.size?.rows ?? 24)}x${String(input.size?.columns ?? 80)}`,
      ...(input.unassigned === true ? { STENDAR_HARNESS_UNASSIGNED: '1' } : {}),
      ...(input.stallAfter === undefined ? {} : { STENDAR_HARNESS_STALL_AFTER: input.stallAfter }),
      ...(input.marksResumed === true ? { STENDAR_HARNESS_MARK_RESUMED: '1' } : {}),
      ...(input.stallBefore === undefined
        ? {}
        : { STENDAR_HARNESS_STALL_BEFORE: input.stallBefore }),
    },
    ...(input.stderrToFile === true ? { stderrToFile: true } : {}),
    ...(input.exitsByItself === true ? { terminalModeAfterExit: true } : {}),
    ...(input.leftoverAfterExit === true ? { leftoverAfterExit: true } : {}),
    ...(input.widensQuietWindow === true ? { widensQuietWindow: true } : {}),
    ...(input.stallAfter === undefined && input.stallBefore === undefined
      ? {}
      : { holdsUntilReleased: true }),
    ...(input.streamed === undefined
      ? {}
      : { streamed: { ...input.streamed, everyMilliseconds: streamEveryMilliseconds } }),
    onTranscript: input.onTranscript ?? answerInOrder(site.answers),
  });

const reportOf = (run: PtyRun): { readonly exitCode: number; readonly changeCalls: string[] } => {
  expect(run.code, run.transcript).toBe(0);
  const report = run.report;
  if (
    typeof report !== 'object' ||
    report === null ||
    !('exitCode' in report) ||
    !('changeCalls' in report)
  ) {
    throw new Error(`no harness report: ${run.transcript}`);
  }
  return report as { readonly exitCode: number; readonly changeCalls: string[] };
};

const consentedNothing = (site: ConsentSiteCase, run: PtyRun): void => {
  const report = reportOf(run);
  for (const call of site.consented) expect(report.changeCalls, run.transcript).not.toContain(call);
  expect(report.changeCalls, run.transcript).toEqual([]);
};

const declinedWithoutConsent = (site: ConsentSiteCase, run: PtyRun): void => {
  expect(reportOf(run).exitCode, run.transcript).toBe(2);
  consentedNothing(site, run);
};

const declinedThenExitedByItself = (site: ConsentSiteCase, run: PtyRun): void => {
  declinedWithoutConsent(site, run);
  expect(inCookedMode(run.terminalModeAfterExit), run.terminalModeAfterExit).toBe(true);
};

const interruptedAsPromptAppears = (
  site: ConsentSiteCase,
  input: { readonly earlier: readonly TypedAnswer[]; readonly at: string; readonly size?: Size },
): Promise<PtyRun> =>
  consentAtTerminal(site, {
    ...(input.size === undefined ? {} : { size: input.size }),
    exitsByItself: true,
    stallAfter: input.at,
    onTranscript: answerInOrder([
      ...input.earlier,
      { after: input.at, type: '\u0003', immediately: true },
    ]),
  });

const terminationCases = [
  { signal: 'SIGINT', status: 130, event: 'is sent SIGINT' },
  { signal: 'SIGTERM', status: 143, event: 'is sent SIGTERM' },
  { signal: 'SIGHUP', status: 129, event: 'terminal hangs up' },
] as const;

type TerminationCase = (typeof terminationCases)[number];

interface SignalSend {
  readonly after: (pid: number) => void;
  readonly sent: () => boolean;
  readonly cancel: () => void;
}

const hasErrorCode = (cause: unknown, code: string): boolean =>
  cause instanceof Error && 'code' in cause && cause.code === code;

const runsHarness = (pid: number): boolean => {
  try {
    return readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').includes(harness);
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT') || hasErrorCode(cause, 'ESRCH')) return false;
    throw cause;
  }
};

const signalWhen = (
  signal: NodeJS.Signals,
  ready: (pid: number) => boolean,
  recheckMilliseconds: number,
): SignalSend => {
  let send: SignalOnceReady | undefined;
  return {
    after: (pid) => {
      if (send !== undefined) return;
      const owned = recordProcess(pid);
      if (owned === undefined) return;
      send = signalOnceReady({ owned, signal, ready, recheckMilliseconds, stillOurs: runsHarness });
    },
    sent: () => send?.sent() ?? false,
    cancel: () => send?.cancel(),
  };
};

const signalLater = (signal: NodeJS.Signals, milliseconds: number): SignalSend =>
  signalWhen(signal, () => true, milliseconds);

const signalOnceWaiting = (signal: NodeJS.Signals): SignalSend =>
  signalWhen(signal, processWaitingOrGone, waitingRecheckMilliseconds);

const signalledThenExited = (send: SignalSend, run: PtyRun, status: number): void => {
  expect(send.sent(), run.transcript).toBe(true);
  expect(run.code, run.transcript).toBe(status);
  expect(run.report, run.transcript).toBeUndefined();
  expect(inCookedMode(run.terminalModeAfterExit), run.terminalModeAfterExit).toBe(true);
};

const signalledAtLastPrompt = (
  site: ConsentSiteCase,
  send: SignalSend,
): ((transcript: string, type: TypeAtTerminal) => void) => {
  const typeEarlier = answerInOrder(site.answers.slice(0, -1));
  return (transcript, type) => {
    typeEarlier(transcript, type);
    const pid = harnessProcessId(transcript);
    if (pid === undefined || !transcript.includes(lastAnswerPrompt(site))) return;
    send.after(pid);
  };
};

const typedThenStreamed = (
  earlier: readonly TypedAnswer[],
): {
  readonly onTranscript: (transcript: string, type: TypeAtTerminal) => void;
  readonly startsWhen: () => boolean;
} => {
  const typeEarlier = answerInOrder(earlier);
  let typed = 0;
  return {
    onTranscript: (transcript, type) => {
      typeEarlier(
        transcript,
        afterEachWrite(type, () => {
          typed += 1;
        }),
      );
    },
    startsWhen: () => typed === earlier.length,
  };
};

const streamedAtLastAnswer = (site: ConsentSiteCase): Parameters<typeof consentAtTerminal>[1] => {
  const text = site.answers.at(-1)?.type ?? 'yes\r';
  if (site.answers.length === 1) return { streamed: { text }, onTranscript: () => undefined };
  const { onTranscript, startsWhen } = typedThenStreamed(site.answers.slice(0, -1));
  return { streamed: { text, startsWhen }, onTranscript };
};

const lastAnswerPrompt = (site: ConsentSiteCase): string => site.answers.at(-1)?.after ?? '';

const signalWhileDrainingMilliseconds = 400;

const signalledWhileDraining = (
  site: ConsentSiteCase,
  send: SignalSend,
): Parameters<typeof consentAtTerminal>[1] => {
  const streaming = streamedAtLastAnswer(site);
  const startsWhen = streaming.streamed?.startsWhen;
  const typeEarlier = streaming.onTranscript ?? (() => undefined);
  let pid: number | undefined;
  const signalWhenStreaming = (transcript: string) => {
    const started = startsWhen?.() ?? transcript.includes(streamingStartsMarker);
    if (pid !== undefined && started) send.after(pid);
  };
  return {
    ...streaming,
    onTranscript: (transcript, type) => {
      pid ??= harnessProcessId(transcript);
      typeEarlier(
        transcript,
        afterEachWrite(type, () => {
          signalWhenStreaming(transcript);
        }),
      );
      signalWhenStreaming(transcript);
    },
  };
};

const pageEnds = 'or type no to stop: ';

const answerPagesThenInOrder = (
  site: ConsentSiteCase,
): ((transcript: string, type: TypeAtTerminal) => void) => {
  const typeAnswers = answerInOrder(site.answers);
  let pagesAnswered = 0;
  return (transcript, type) => {
    const pagesShown = transcript.split(pageEnds).length - 1;
    for (; pagesAnswered < pagesShown; pagesAnswered += 1) {
      type('\r');
    }
    typeAnswers(transcript, type);
  };
};

const answersThenLast = (
  site: ConsentSiteCase,
  lastAnswer: (last: {
    readonly waitsAt: (transcript: string) => boolean;
    readonly typed: string;
  }) => (transcript: string, type: TypeAtTerminal) => void,
): ((transcript: string, type: TypeAtTerminal) => void) => {
  const typeEarlier = againWheneverShownAgain(() => answerInOrder(site.answers.slice(0, -1)));
  const answerLast = lastAnswer({
    waitsAt: (transcript) => transcript.includes(lastAnswerPrompt(site)),
    typed: site.answers.at(-1)?.type ?? 'yes\r',
  });
  return (transcript, type) => {
    typeEarlier(transcript, type);
    answerLast(transcript, type);
  };
};

const lastAnswerAfterResize = (site: ConsentSiteCase, size: Size) =>
  answersThenLast(site, (last) => typeAfterResize({ ...last, size }));

const lastAnswerAfterHeldResizes = (
  site: ConsentSiteCase,
  resizes: { readonly sizes: readonly Size[]; readonly typedWhenShownAgain?: string },
) =>
  answersThenLast(site, (last) =>
    typeAfterHeldResizes({ ...last, typedWhenShownAgain: last.typed, ...resizes }),
  );

interface ConsentRule {
  readonly rule: string;
  readonly timed: boolean;
  readonly perSite?: true;
  readonly holds: (site: ConsentSiteCase) => Promise<void>;
}

const overlongLastAnswer = (site: ConsentSiteCase): ConsentSiteCase => ({
  ...site,
  answers: site.answers.map((answer, at) =>
    at === site.answers.length - 1
      ? { ...answer, type: answer.type.replace('\r', `${overlongTail}\r`) }
      : answer,
  ),
});

const overlongTail = 'x'.repeat(40);

const withLastAnswer = (
  site: ConsentSiteCase,
  typed: (answer: string) => string,
): ConsentSiteCase => ({
  ...site,
  answers: site.answers.map((answer, at) =>
    at === site.answers.length - 1 ? { ...answer, type: typed(answer.type) } : answer,
  ),
});

const pastEveryByteLimit = 'x'.repeat(100);
const burstAfterEnterMilliseconds = 50;

const typedPastLimitThen = (
  site: ConsentSiteCase,
  ending: string,
): ((transcript: string, type: TypeAtTerminal) => void) => {
  const typeEarlier = answerInOrder(site.answers.slice(0, -1));
  const prompt = lastAnswerPrompt(site);
  let typed: 'nothing' | 'past-limit' | 'line-end' = 'nothing';
  return (transcript, type) => {
    typeEarlier(transcript, type);
    const shownAt = transcript.lastIndexOf(prompt);
    if (shownAt === -1 || typed === 'line-end') return;
    if (typed === 'nothing') {
      typed = 'past-limit';
      type(pastEveryByteLimit);
      return;
    }
    if (transcript.slice(shownAt + prompt.length).startsWith('x')) {
      typed = 'line-end';
      typedInTwoBursts(type, {
        first: ending,
        second: 'again\r',
        pauseMilliseconds: burstAfterEnterMilliseconds,
      });
    }
  };
};

const wrongAnswer = 'no\r';
const afterTheAnswerLine = '\r\n';
const typedWhileRefusing = 'left over';

const refusedThenTyped = (
  site: ConsentSiteCase,
  typedAfterTheAnswer: string,
): ((transcript: string, type: TypeAtTerminal) => void) =>
  answerInOrder([
    ...site.answers.slice(0, -1),
    { after: lastAnswerPrompt(site), type: wrongAnswer },
    { after: afterTheAnswerLine, type: typedAfterTheAnswer },
  ]);

const afterTheFirstShownCharacter = (
  site: ConsentSiteCase,
  burst: (answer: string) => { readonly first: string; readonly second: string },
): ((transcript: string, type: TypeAtTerminal) => void) => {
  const typeEarlier = answerInOrder(site.answers.slice(0, -1));
  const prompt = lastAnswerPrompt(site);
  const answer = site.answers.at(-1)?.type ?? wrongAnswer;
  const shownFirst = answer.slice(0, 1);
  let typed: 'nothing' | 'first-character' | 'burst' = 'nothing';
  return (transcript, type) => {
    typeEarlier(transcript, type);
    const shownAt = transcript.lastIndexOf(prompt);
    if (shownAt === -1 || typed === 'burst') return;
    if (typed === 'nothing') {
      typed = 'first-character';
      type(shownFirst);
      return;
    }
    if (transcript.slice(shownAt + prompt.length).startsWith(shownFirst)) {
      typed = 'burst';
      typedInTwoBursts(type, {
        ...burst(answer),
        pauseMilliseconds: burstAfterEnterMilliseconds,
      });
    }
  };
};

const tabbedAnswerThenBurst = (
  site: ConsentSiteCase,
): ((transcript: string, type: TypeAtTerminal) => void) =>
  afterTheFirstShownCharacter(site, (answer) => ({
    first: `\t${answer.slice(1)}`,
    second: typedWhileRefusing,
  }));

const interruptedAnswerThenBurst = (
  site: ConsentSiteCase,
): ((transcript: string, type: TypeAtTerminal) => void) =>
  afterTheFirstShownCharacter(site, () => ({
    first: '\u0003',
    second: typedWhileRefusing,
  }));

const refusedAnswerRules: readonly ConsentRule[] = [
  {
    rule: 'takes the typing that arrives while it refuses the answer it read, so none of that typing reaches the shell or the screen',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        leftoverAfterExit: true,
        widensQuietWindow: true,
        onTranscript: refusedThenTyped(site, typedWhileRefusing),
      });

      declinedWithoutConsent(site, run);
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.transcript).not.toContain(typedWhileRefusing);
    },
  },
];

const interruptedWhileRefusing = (site: ConsentSiteCase): Promise<PtyRun> =>
  consentAtTerminal(site, {
    leftoverAfterExit: true,
    widensQuietWindow: true,
    onTranscript: refusedThenTyped(site, '\u0003'),
  });

const ownRefusalMessageRules: readonly ConsentRule[] = [
  {
    rule: 'says why it did not accept the terms, not that the answer was cancelled, when Ctrl-C arrives while it refuses the answer it read, instead of ending on the signal',
    timed: true,
    holds: async (site) => {
      const run = await interruptedWhileRefusing(site);

      declinedWithoutConsent(site, run);
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.transcript).not.toContain(cancelledAnswerText);
    },
  },
];

const cancelledAnswerRules: readonly ConsentRule[] = [
  {
    rule: 'says the answer was cancelled when Ctrl-C arrives while it refuses the answer it read, instead of ending on the signal',
    timed: true,
    holds: async (site) => {
      const run = await interruptedWhileRefusing(site);

      declinedWithoutConsent(site, run);
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.transcript).toContain(cancelledAnswerText);
    },
  },
];

const consentRules: readonly ConsentRule[] = [
  {
    rule: 'declines an answer holding a Tab it could not show only after the Enter that ends it and the burst typed after that Enter, so none of that typing reaches the shell',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        leftoverAfterExit: true,
        widensQuietWindow: true,
        onTranscript: tabbedAnswerThenBurst(site),
      });

      declinedWithoutConsent(site, run);
      expect(run.transcript).toContain(unshownAnswerText);
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.transcript).not.toContain(typedWhileRefusing);
    },
  },
  {
    rule: 'takes the burst typed after a Ctrl-C typed into its answer, so none of that typing reaches the shell',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        leftoverAfterExit: true,
        widensQuietWindow: true,
        onTranscript: interruptedAnswerThenBurst(site),
      });

      declinedWithoutConsent(site, run);
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.transcript).not.toContain(typedWhileRefusing);
    },
  },
  {
    rule: 'discards an answer typed while the command stalls right after writing its prompt, shows none of it, and takes only the answer typed after the stall',
    timed: true,
    holds: async (site) => {
      const prompt = lastAnswerPrompt(site);
      const run = await consentAtTerminal(site, {
        stallAfter: prompt,
        marksResumed: true,
        onTranscript: answerInOrder([
          ...site.answers.slice(0, -1),
          { after: prompt, type: site.answers.at(-1)?.type ?? 'yes\r', immediately: true },
          { after: resumedMarker, type: 'n\r' },
        ]),
      });

      consentedNothing(site, run);
      expect(run.transcript.split(resumedMarker).at(-1), run.transcript).toMatch(/^\r\nn\r\n/u);
    },
  },
  {
    rule: 'declines an answer typed past its byte limit only after the Enter that ends it and the burst typed after that Enter, so none of that typing reaches the shell',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        leftoverAfterExit: true,
        widensQuietWindow: true,
        onTranscript: typedPastLimitThen(site, 'TAIL\r'),
      });

      declinedWithoutConsent(site, run);
      expect(run.transcript).toContain(unshownAnswerText);
      expect(run.leftoverAfterExit, run.transcript).toBe('');
    },
  },
  {
    rule: 'takes the burst typed after a Ctrl-C ends an answer typed past its byte limit, so none of that typing reaches the shell',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        leftoverAfterExit: true,
        widensQuietWindow: true,
        onTranscript: typedPastLimitThen(site, 'TAIL\u0003'),
      });

      declinedWithoutConsent(site, run);
      expect(run.leftoverAfterExit, run.transcript).toBe('');
    },
  },
  {
    rule: 'shows no more of an overlong typed answer than the row the fit check counted, and declines it',
    timed: false,
    holds: async (site) => {
      const { rows, columns } = site.echoTerminal;
      const run = await consentAtTerminal(site, {
        size: { rows: rows + 1, columns },
        onTranscript: answerPagesThenInOrder(overlongLastAnswer(site)),
      });

      declinedWithoutConsent(site, run);
      expect(run.transcript).not.toContain('x'.repeat(10));
    },
  },
  {
    rule: 'shows each answer typed after its prompt and ends that line so the next output starts on its own line',
    timed: false,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {});

      for (const answer of site.answers) {
        expect(run.transcript).toContain(`${answer.after}${answer.type.replace(/\r$/u, '')}\r\n`);
      }
    },
  },
  {
    rule: 'declines an answer that holds a character it did not show, such as a leading tab, and says why',
    timed: false,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        onTranscript: answerPagesThenInOrder(withLastAnswer(site, (answer) => `\t${answer}`)),
      });

      declinedWithoutConsent(site, run);
      expect(run.transcript).toContain(unshownAnswerText);
    },
  },
  {
    rule: 'erases a typo from the screen when backspace removes it, and consents on the corrected answer',
    timed: false,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        size: { rows: 24, columns: 200 },
        onTranscript: answerPagesThenInOrder(withLastAnswer(site, (answer) => `x\u007f${answer}`)),
      });

      const after = site.answers.at(-1)?.after ?? '';
      const answer = (site.answers.at(-1)?.type ?? '').replace(/\r$/u, '');
      const typo = `${after}x\r\u001b[K`;
      const redrawn = run.transcript.indexOf(typo);
      expect(redrawn, run.transcript).toBeGreaterThan(-1);
      expect(run.transcript.slice(redrawn + typo.length)).toContain(`${after}${answer}\r\n`);
      expect(reportOf(run).exitCode, run.transcript).toBe(0);
    },
  },
  {
    rule: 'consents on the expected answers at 80 columns by 24 rows',
    timed: false,
    perSite: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {});

      const report = reportOf(run);
      expect(report.exitCode, run.transcript).toBe(0);
      for (const call of site.consented) expect(report.changeCalls, run.transcript).toContain(call);
    },
  },
  {
    rule: 'declines with exit 2, a terminal-too-small reason and no consented call when the terminal is too short for the terms',
    timed: false,
    perSite: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, { size: site.shortTerminal });

      declinedWithoutConsent(site, run);
      expect(run.transcript).toContain(tooSmall);
    },
  },
  {
    rule: 'exits by itself with the terminal back in cooked mode after declining for a terminal too short for the terms',
    timed: false,
    holds: async (site) => {
      const run = await consentAtTerminal(site, { size: site.shortTerminal, exitsByItself: true });

      declinedThenExitedByItself(site, run);
    },
  },
  {
    rule: 'counts the row its typed answer echoes onto, declining when only that row is missing and consenting one row taller',
    timed: false,
    perSite: true,
    holds: async (site) => {
      const { rows, columns } = site.echoTerminal;
      const taller = await consentAtTerminal(site, {
        size: { rows: rows + 1, columns },
        onTranscript: answerPagesThenInOrder(site),
      });
      const exact = await consentAtTerminal(site, {
        size: site.echoTerminal,
        onTranscript: answerPagesThenInOrder(site),
      });

      expect(reportOf(taller).exitCode, taller.transcript).toBe(0);
      declinedWithoutConsent(site, exact);
      expect(exact.transcript).toContain(tooSmall);
    },
  },
  {
    rule: 'declines an answer typed after the terminal was made too short while the prompt waited',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        onTranscript: lastAnswerAfterResize(site, site.shortTerminal),
      });

      declinedWithoutConsent(site, run);
      expect(run.transcript).toContain(lastAnswerPrompt(site));
      expect(run.transcript).toContain(tooSmall);
    },
  },
  {
    rule: 'counts no answer typed before the terms were shown again, when the terminal was shrunk and restored while the prompt waited and both window-change signals arrive as one',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        onTranscript: lastAnswerAfterHeldResizes(site, {
          sizes: [site.shortTerminal, { rows: 24, columns: 80 }],
          typedWhenShownAgain: wrongAnswer,
        }),
      });

      declinedWithoutConsent(site, run);
      expect(run.transcript).toContain(lastAnswerPrompt(site));
      expect(run.transcript).toContain(shownAgainNotice);
    },
  },
  {
    rule: 'consents to an answer typed after the terminal was resized while the prompt waited, when it still fits and the resize arrives as several window-change signals at once',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        onTranscript: lastAnswerAfterHeldResizes(site, {
          sizes: [
            { rows: 30, columns: 90 },
            { rows: 40, columns: 100 },
          ],
        }),
      });

      const report = reportOf(run);
      expect(report.exitCode, run.transcript).toBe(0);
      for (const call of site.consented) expect(report.changeCalls, run.transcript).toContain(call);
    },
  },
  {
    rule: 'declines with exit 2 and no consented call when Ctrl-C is typed at the prompt, and exits by itself with the terminal back in cooked mode',
    timed: false,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        exitsByItself: true,
        onTranscript: answerInOrder([
          ...site.answers.slice(0, -1),
          { after: lastAnswerPrompt(site), type: '\u0003' },
        ]),
      });

      declinedThenExitedByItself(site, run);
      expect(run.transcript).toContain(`${lastAnswerPrompt(site)}\r\n`);
    },
  },
  {
    rule: 'declines with exit 2 and no consented call when Ctrl-D alone is typed at the prompt, and ends the prompt line',
    timed: false,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        onTranscript: answerInOrder([
          ...site.answers.slice(0, -1),
          { after: lastAnswerPrompt(site), type: '\u0004' },
        ]),
      });

      declinedWithoutConsent(site, run);
      expect(run.transcript).toContain(`${lastAnswerPrompt(site)}\r\n`);
    },
  },
  {
    rule: 'declines with exit 2 and no consented call when Ctrl-C reaches the terminal while its prompt is still being written, and exits by itself with the terminal back in cooked mode',
    timed: true,
    holds: async (site) => {
      const run = await interruptedAsPromptAppears(site, {
        earlier: site.answers.slice(0, -1),
        at: lastAnswerPrompt(site),
      });

      declinedThenExitedByItself(site, run);
      expect(run.transcript).toContain(`${lastAnswerPrompt(site)}\r\n`);
    },
  },
  ...terminationCases.map(
    ({ signal, status, event }: TerminationCase): ConsentRule => ({
      rule: `exits by itself with status ${String(status)} and the terminal back in cooked mode when it ${event} while its prompt waits, and ends the prompt line`,
      timed: true,
      holds: async (site) => {
        const send = signalOnceWaiting(signal);
        const run = await consentAtTerminal(site, {
          exitsByItself: true,
          onTranscript: signalledAtLastPrompt(site, send),
        }).finally(send.cancel);

        signalledThenExited(send, run, status);
        expect(run.transcript).toContain(`${lastAnswerPrompt(site)}\r\n`);
      },
    }),
  ),
  ...terminationCases.map(
    ({ signal, status, event }: TerminationCase): ConsentRule => ({
      rule: `exits by itself with status ${String(status)} and the terminal back in cooked mode when it ${event} while it drains typed-ahead input before its prompt`,
      timed: true,
      holds: async (site) => {
        const send = signalLater(signal, signalWhileDrainingMilliseconds);
        const run = await consentAtTerminal(site, {
          exitsByItself: true,
          ...signalledWhileDraining(site, send),
        }).finally(send.cancel);

        signalledThenExited(send, run, status);
        expect(run.transcript).not.toContain(lastAnswerPrompt(site));
        expect(run.transcript).not.toContain(stillArrivingText);
      },
    }),
  ),
  {
    rule: 'declines with exit 2 and no consented call when stderr is redirected away from the terminal',
    timed: false,
    perSite: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, { stderrToFile: true });

      declinedWithoutConsent(site, run);
      expect(run.stderrFile).toContain(notOnTerminal);
    },
  },
  {
    rule: 'never consents while its answer keeps streaming in across the type-ahead drain limit',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, streamedAtLastAnswer(site));

      declinedWithoutConsent(site, run);
      expect(run.transcript).not.toContain(lastAnswerPrompt(site));
      expect(run.transcript).toContain(stillArrivingText);
    },
  },
];

const lastAnswerTypedAhead = (
  site: ConsentSiteCase,
  input: { readonly sameBurst: boolean },
): ((transcript: string, type: TypeAtTerminal) => void) => {
  const earlier = site.answers.slice(0, -2);
  const [before, last] = site.answers.slice(-2);
  const typeEarlier = answerInOrder(earlier);
  const typeBefore = answerInOrder([{ after: before?.after ?? '', type: before?.type ?? '' }]);
  const typeDecline = answerInOrder([{ after: last?.after ?? '', type: 'no\r' }]);
  let typedBefore = false;
  let typedAhead = input.sameBurst;
  return (transcript, type) => {
    typeEarlier(transcript, type);
    typeBefore(transcript, (text) => {
      typedBefore = true;
      if (input.sameBurst) return type(`${text}${last?.type ?? ''}`);
      return type(text);
    });
    if (typedBefore && !typedAhead && transcript.includes(heldMarker)) {
      typedAhead = true;
      type(last?.type ?? '', { now: true, releasesHarness: true });
    }
    if (typedAhead) typeDecline(transcript, type);
  };
};

const chainedRules: readonly ConsentRule[] = [
  {
    rule: 'takes no answer typed in the same burst as the answer to the step before it, and waits for one typed after its prompt',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        onTranscript: lastAnswerTypedAhead(site, { sameBurst: true }),
      });

      declinedWithoutConsent(site, run);
      expect(run.transcript.split(lastAnswerPrompt(site))).toHaveLength(2);
    },
  },
  {
    rule: 'takes no answer typed a few milliseconds after the answer to the step before it, before its prompt appears',
    timed: true,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        stallBefore: lastAnswerPrompt(site),
        onTranscript: lastAnswerTypedAhead(site, { sameBurst: false }),
      });

      declinedWithoutConsent(site, run);
      expect(run.transcript.split(lastAnswerPrompt(site))).toHaveLength(2);
    },
  },
];

const routedBeforeAskingSites = new Set(
  consentSites.filter((site) => site.proposalKind !== undefined).map((site) => site.site),
);

const declinedAt = (site: ConsentSiteCase): readonly TypedAnswer[] => [
  ...site.answers.slice(0, -1),
  { after: lastAnswerPrompt(site), type: 'no\r' },
];

const requestDecideRules: readonly ConsentRule[] = [
  {
    rule: 'routes an unassigned request before its prompt, and a declined answer then applies no decision',
    timed: false,
    holds: async (site) => {
      const run = await consentAtTerminal(site, {
        unassigned: true,
        onTranscript: answerInOrder(declinedAt(site)),
      });

      declinedWithoutConsent(site, run);
      expect(callsOf(run), run.transcript).toContain('authority.routing.retry');
      expect(run.transcript).toContain(lastAnswerPrompt(site));
    },
  },
];

const callsOf = (run: PtyRun): readonly string[] => {
  const report = run.report;
  if (typeof report !== 'object' || report === null || !('calls' in report)) return [];
  return Array.isArray(report.calls) ? report.calls.filter((call) => typeof call === 'string') : [];
};

const rulesFor = (site: ConsentSiteCase): readonly ConsentRule[] => {
  const chained = site.answers.length > 1 ? chainedRules : [];
  const cancelled = site.saysTheAnswerWasCancelled === true ? cancelledAnswerRules : [];
  if (site.provesThePromptReader !== true) {
    return [...consentRules.filter((entry) => entry.perSite === true), ...cancelled, ...chained];
  }
  return [
    ...consentRules,
    ...refusedAnswerRules,
    ...(site.saysTheAnswerWasCancelled === true ? cancelled : ownRefusalMessageRules),
    ...chained,
    ...(routedBeforeAskingSites.has(site.site) ? requestDecideRules : []),
  ];
};

for (const site of sites) {
  describe(`the ${site.row} consent prompt (${site.site}) on a real terminal`, () => {
    const rules = rulesFor(site);
    for (const { rule, holds } of rules.filter((entry) => !entry.timed)) {
      it.concurrent(
        rule,
        async (context) => {
          requireLane(context, {
            lane: 'ubuntu-latest',
            condition: process.platform === 'linux' && scriptAvailable(),
            reason: realTerminalReason,
          });

          const { expect } = context;

          await expect(holds(site)).resolves.toBeUndefined();
        },
        testBoundMilliseconds,
      );
    }
    for (const { rule, holds } of rules.filter((entry) => entry.timed)) {
      it(
        rule,
        async (context) => {
          requireLane(context, {
            lane: 'ubuntu-latest',
            condition: process.platform === 'linux' && scriptAvailable(),
            reason: realTerminalReason,
          });
          expect.hasAssertions();

          await holds(site);
        },
        testBoundMilliseconds,
      );
    }
  });
}

describe('the A2 policy consent prompt on a real terminal, across its pages', () => {
  it(
    'declines with the still-arriving reason and shows no later page when input streams into the second page',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      const policy = sites.find((site) => site.site === 'policy');
      if (policy === undefined) throw new Error('the matrix lists no policy site');
      const { rows, columns } = policy.echoTerminal;
      const { onTranscript, startsWhen } = typedThenStreamed([{ after: pageEnds, type: '\r' }]);

      const run = await consentAtTerminal(policy, {
        size: { rows: rows + 1, columns },
        streamed: { text: '\r', startsWhen },
        onTranscript,
      });

      declinedWithoutConsent(policy, run);
      expect(run.transcript.split(pageEnds)).toHaveLength(2);
      expect(run.transcript).toContain(stillArrivingText);
    },
    testBoundMilliseconds,
  );

  it(
    'declines with exit 2 and exits by itself with the terminal back in cooked mode when Ctrl-C reaches the terminal while a page prompt is still being written',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      const policy = sites.find((site) => site.site === 'policy');
      if (policy === undefined) throw new Error('the matrix lists no policy site');
      const { rows, columns } = policy.echoTerminal;

      const run = await interruptedAsPromptAppears(policy, {
        earlier: [],
        at: pageEnds,
        size: { rows: rows + 1, columns },
      });

      declinedThenExitedByItself(policy, run);
      expect(run.transcript.split(pageEnds)).toHaveLength(2);
      expect(run.transcript).not.toContain(acceptRequest);
    },
    testBoundMilliseconds,
  );
});

describe('the A15 settlement asset prompt (coinbase-settlement) after a blank answer at a terminal resized to 8x40', () => {
  const settlementConfirmation =
    'Confirm or correct the settlement asset (type USD, USDC, or detect): ';
  const notConfirmed =
    'The settlement asset was not confirmed. Run the command again and type USD, USDC, or detect.';
  const blankConfirmations: readonly TypedAnswer[] = Array.from({ length: 3 }, () => ({
    after: settlementConfirmation,
    type: '\r',
  }));

  const blankAfterResizeThen = (
    site: ConsentSiteCase,
    confirmations: readonly TypedAnswer[],
  ): ((transcript: string, type: TypeAtTerminal) => void) => {
    const blankAtTheResizedPrompt = typeAfterResize({
      waitsAt: (transcript) => transcript.includes(lastAnswerPrompt(site)),
      size: { rows: 8, columns: 40 },
      typed: '\r',
    });
    const confirm = answerInOrder(confirmations);
    return (transcript, type) => {
      blankAtTheResizedPrompt(transcript, type);
      confirm(transcript, type);
    };
  };

  const settlementSite = (): ConsentSiteCase => {
    const site = sites.find((candidate) => candidate.site === 'coinbase-settlement');
    if (site === undefined) throw new Error('the matrix lists no coinbase-settlement site');
    return site;
  };

  it(
    'asks for confirmation, then refuses with exit 2 and exits by itself in cooked mode once each confirmation is left blank',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      const site = settlementSite();

      const run = await consentAtTerminal(site, {
        exitsByItself: true,
        onTranscript: blankAfterResizeThen(site, blankConfirmations),
      });

      declinedThenExitedByItself(site, run);
      expect(run.transcript).toContain(settlementConfirmation);
      expect(run.transcript).toContain(notConfirmed);
    },
    testBoundMilliseconds,
  );

  it(
    'asks for confirmation, then consents with exit 0 and exits by itself in cooked mode once USDC is typed at it',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      const site = settlementSite();

      const run = await consentAtTerminal(site, {
        exitsByItself: true,
        onTranscript: blankAfterResizeThen(site, [
          { after: settlementConfirmation, type: 'USDC\r' },
        ]),
      });

      const report = reportOf(run);
      expect(report.exitCode, run.transcript).toBe(0);
      for (const call of site.consented) expect(report.changeCalls, run.transcript).toContain(call);
      expect(inCookedMode(run.terminalModeAfterExit), run.terminalModeAfterExit).toBe(true);
      expect(run.transcript).toContain(settlementConfirmation);
    },
    testBoundMilliseconds,
  );
});
