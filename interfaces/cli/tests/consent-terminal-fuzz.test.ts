import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SEED_SETTING,
  propertyRunParameters,
} from '../../../sdk/core/tests/support/property-runs.js';
import { requireLane } from '../../../tests/applicability.js';
import {
  choicePromptSites,
  consentTerminalSites,
  tooSmall,
  type ConsentSiteCase,
  type Size,
} from './consent-terminal-sites.js';
import {
  againWheneverShownAgain,
  bundleHarness,
  harnessTerminal,
  inCookedMode,
  naturalExitCode,
  realTerminalReason,
  resizeTerminal,
  shownAgainNotice,
  runHarnessAtTerminal,
  scriptAvailable,
  type BundledHarness,
  type PtyRun,
  type TypedAnswer,
} from './pty-driver.js';

const harnessSource = fileURLToPath(new URL('./consent-pty-harness.ts', import.meta.url));
let bundled: BundledHarness | undefined;
let harness = harnessSource;

beforeAll(async () => {
  bundled = await bundleHarness(harnessSource);
  harness = bundled.path;
});

afterAll(async () => {
  await bundled?.remove();
});

const runBoundMilliseconds = 15_000;
const perRunMilliseconds = 4_000;
const pageEnds = 'or type no to stop: ';
const refusedExitCode = 2;

type Acceptance =
  | { readonly kind: 'phrase'; readonly phrase: string; readonly room: number }
  | { readonly kind: 'yes-no' };

interface FuzzSite {
  readonly row: ConsentSiteCase;
  readonly earlier: readonly TypedAnswer[];
  readonly prompt: string;
  readonly answer: string;
  readonly acceptance: Acceptance;
}

const yesNoRows = new Set(['telegram-connect', 'telegram-decisions']);

const yesNoAnswers = new Set(['y', 'Y', 'yes', 'yeS', 'yEs', 'yES', 'Yes', 'YeS', 'YEs', 'YES']);

const skippingRows = new Set(['proposal-review']);
const nothingDecided = 'Nothing was decided.';

const reviewAnswers = ['yes', 'reject', 'changes'];

const answerRoom = (site: string, answer: string): number =>
  skippingRows.has(site)
    ? Math.max(...reviewAnswers.map((choice) => choice.length))
    : answer.length;

const fuzzSites: readonly FuzzSite[] = consentTerminalSites
  .filter((row) => !choicePromptSites.has(row.site))
  .map((row) => {
    const final = row.answers.at(-1);
    if (final === undefined) throw new Error(`${row.site} has no answer`);
    const answer = final.type.replace(/\r$/u, '');
    const finalIsYesNo = yesNoRows.has(row.site) && row.answers.length === 1;
    return {
      row,
      earlier: row.answers.slice(0, -1),
      prompt: final.after,
      answer,
      acceptance: finalIsYesNo
        ? { kind: 'yes-no' }
        : { kind: 'phrase', phrase: answer, room: answerRoom(row.site, answer) },
    };
  });

const interrupt = '\u0003';
const endOfInput = '\u0004';
const erase = '\u007f';
const backspace = '\b';
const escape = '\u001b';

const answerShapes = [
  'exact',
  'padded',
  'erased-typo',
  'prefix',
  'extra',
  'upper',
  'look-alike',
  'accented',
  'arrow-first',
  'bracketed-paste',
  'interrupt',
  'end-of-input',
  'empty',
  'paste-burst',
  'nul',
  'punctuated',
] as const;

type AnswerShape = (typeof answerShapes)[number];

const answerBytes = (answer: string, shape: AnswerShape): string => {
  switch (shape) {
    case 'exact':
      return `${answer}\r`;
    case 'padded':
      return `  ${answer} \r`;
    case 'erased-typo':
      return `${answer.slice(0, -1)}x${erase}${answer.slice(-1)}q${backspace}\r`;
    case 'prefix':
      return `${answer.slice(0, -1)}\r`;
    case 'extra':
      return `${answer}s\r`;
    case 'upper':
      return `${answer.toUpperCase()}\r`;
    case 'look-alike':
      return `ｙ${answer.slice(1)}\r`;
    case 'accented':
      return `${answer.slice(0, 1)}é${answer.slice(2)}\r`;
    case 'arrow-first':
      return `${escape}[A${answer}\r`;
    case 'bracketed-paste':
      return `${escape}[200~${answer}${escape}[201~\r`;
    case 'interrupt':
      return `${answer}${interrupt}\r`;
    case 'end-of-input':
      return `${answer}${endOfInput}\r`;
    case 'empty':
      return '\r';
    case 'paste-burst':
      return `${answer}\r${answer}\r`;
    case 'nul':
      return `${answer}\u0000\r`;
    case 'punctuated':
      return `${answer.slice(0, 1)}-${answer.slice(1)}\r`;
  }
};

const answerLine = (bytes: string): string | undefined => {
  const line: string[] = [];
  for (const character of bytes) {
    if (character === interrupt || character === endOfInput) return undefined;
    if (character === '\r' || character === '\n') return line.join('');
    if (character === erase || character === backspace) {
      line.pop();
      continue;
    }
    if (!/^[ -~]$/u.test(character)) return undefined;
    line.push(character);
  }
  return undefined;
};

const accepted = (acceptance: Acceptance, typed: string): boolean => {
  const line = answerLine(typed);
  if (line === undefined) return false;
  if (acceptance.kind === 'yes-no') return yesNoAnswers.has(line);
  return line.length <= acceptance.room && line.trim() === acceptance.phrase;
};

const keysTheCookedTerminalActsOn = /[\u0003\u0011\u0013\u001a\u001c]/gu;

const typedBeforeRawMode = (typed: string): string =>
  typed.replaceAll(keysTheCookedTerminalActsOn, '');

const splitAt = (text: string, cuts: readonly number[]): readonly string[] => {
  const characters = [...text];
  const points = [...new Set(cuts.map((cut) => cut % (characters.length + 1)))]
    .filter((point) => point > 0 && point < characters.length)
    .toSorted((left, right) => left - right);
  const chunks: string[] = [];
  let from = 0;
  for (const point of points) {
    chunks.push(characters.slice(from, point).join(''));
    from = point;
  }
  chunks.push(characters.slice(from).join(''));
  return chunks;
};

const roomy: Size = { rows: 24, columns: 80 };

const sizeArbitrary: fc.Arbitrary<Size> = fc.oneof(
  fc.constantFrom<Size>(
    { rows: 1, columns: 1 },
    { rows: 1, columns: 80 },
    { rows: 2, columns: 20 },
    { rows: 3, columns: 30 },
    { rows: 8, columns: 40 },
  ),
  fc.record({ rows: fc.integer({ min: 1, max: 40 }), columns: fc.integer({ min: 10, max: 160 }) }),
);

const mostly = <T>(usual: T, unusual: fc.Arbitrary<T>): fc.Arbitrary<T> =>
  fc.oneof({ arbitrary: fc.constant(usual), weight: 3 }, { arbitrary: unusual, weight: 1 });

interface FuzzCase {
  readonly siteIndex: number;
  readonly startSize: Size;
  readonly resizeAtPrompt: Size | null;
  readonly typedAhead: string | null;
  readonly shape: AnswerShape;
  readonly cuts: readonly number[];
  readonly gapMilliseconds: number;
  readonly answerDelayMilliseconds: number;
}

const fuzzCaseArbitrary: fc.Arbitrary<FuzzCase> = fc.record({
  siteIndex: fc.nat({ max: fuzzSites.length - 1 }),
  startSize: mostly(roomy, sizeArbitrary),
  resizeAtPrompt: mostly<Size | null>(null, sizeArbitrary),
  typedAhead: mostly<string | null>(
    null,
    fc.oneof(
      fc.constantFrom('yes\r', 'enable\r', 'y\r', `${escape}[200~yes${escape}[201~\r`),
      fc.string({ unit: 'binary', maxLength: 12 }).map(typedBeforeRawMode),
    ),
  ),
  shape: fc.constantFrom(...answerShapes),
  cuts: fc.array(fc.nat({ max: 40 }), { maxLength: 3 }),
  gapMilliseconds: fc.integer({ min: 0, max: 60 }),
  answerDelayMilliseconds: fc.integer({ min: 0, max: 250 }),
});

const quietCase = (siteIndex: number, shape: AnswerShape): FuzzCase => ({
  siteIndex,
  startSize: roomy,
  resizeAtPrompt: null,
  typedAhead: null,
  shape,
  cuts: [],
  gapMilliseconds: 0,
  answerDelayMilliseconds: 0,
});

const fuzzSiteIndex = (site: string): number => {
  const index = fuzzSites.findIndex(({ row }) => row.site === site);
  if (index === -1) throw new Error(`no fuzz site ${site}`);
  return index;
};

const phraseSiteIndexes = fuzzSites.flatMap((site, index) =>
  site.acceptance.kind === 'phrase' ? [index] : [],
);

const phraseSiteAt = (index: number): number => {
  const siteIndex = phraseSiteIndexes[index % phraseSiteIndexes.length];
  if (siteIndex === undefined) throw new Error('no consent site takes a typed phrase');
  return siteIndex;
};

const everyShapeAtAQuietTerminal: [FuzzCase][] = [
  ...answerShapes.map((shape, index): [FuzzCase] => [quietCase(phraseSiteAt(index), shape)]),
  [{ ...quietCase(0, 'empty'), typedAhead: 'yes\r' }],
  [quietCase(fuzzSiteIndex('proposal-review'), 'padded')],
];

const promptEndingsAtTheTerminal: [FuzzCase][] = [
  [quietCase(0, 'exact')],
  [quietCase(0, 'interrupt')],
  [{ ...quietCase(0, 'exact'), startSize: { rows: 1, columns: 1 } }],
];

const fuzzSiteOf = (fuzzCase: FuzzCase): FuzzSite => {
  const site = fuzzSites[fuzzCase.siteIndex];
  if (site === undefined) throw new Error(`no fuzz site ${String(fuzzCase.siteIndex)}`);
  return site;
};

const answerEachPromptAtTerminal = (
  fuzzCase: FuzzCase,
  typed: string,
): ((transcript: string, type: (text: string) => void) => void) => {
  const site = fuzzSiteOf(fuzzCase);
  const chunks = splitAt(typed, fuzzCase.cuts);
  let resizeLeft = fuzzCase.resizeAtPrompt;
  let unsent: NodeJS.Timeout[] = [];
  let terminal: string | undefined;
  return againWheneverShownAgain(() => {
    for (const chunk of unsent) clearTimeout(chunk);
    unsent = [];
    let pagesAnswered = 0;
    let earlierAnswered = 0;
    let searchFrom = 0;
    let finalAnswered = false;
    return (transcript, type) => {
      terminal ??= harnessTerminal(transcript);
      const pagesShown = transcript.split(pageEnds).length - 1;
      for (; pagesAnswered < pagesShown; pagesAnswered += 1) type('\r');
      for (const next of site.earlier.slice(earlierAnswered)) {
        const at = transcript.indexOf(next.after, searchFrom);
        if (at < 0 && transcript.startsWith(shownAgainNotice)) continue;
        if (at < 0) return;
        searchFrom = at + next.after.length;
        earlierAnswered += 1;
        type(next.type);
      }
      if (finalAnswered || !transcript.includes(site.prompt, searchFrom)) return;
      finalAnswered = true;
      let wait = fuzzCase.answerDelayMilliseconds;
      if (resizeLeft !== null) {
        if (terminal === undefined) throw new Error('the harness did not name its terminal');
        resizeTerminal(terminal, resizeLeft);
        resizeLeft = null;
      }
      for (const chunk of chunks) {
        unsent.push(setTimeout(() => type(chunk), wait));
        wait += fuzzCase.gapMilliseconds;
      }
    };
  });
};

interface HarnessReport {
  readonly exitCode: number;
  readonly changeCalls: readonly string[];
  readonly terminalModeBeforeExit: string;
}

const isText = (value: unknown): value is string => typeof value === 'string';

const textsOf = (value: unknown): readonly string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const items: readonly unknown[] = value;
  return items.every(isText) ? items.filter(isText) : undefined;
};

const harnessReportOf = (run: PtyRun, detail: string): HarnessReport => {
  const report: unknown = run.report;
  if (typeof report === 'object' && report !== null) {
    const exitCode = 'exitCode' in report ? report.exitCode : undefined;
    const changeCalls = 'changeCalls' in report ? textsOf(report.changeCalls) : undefined;
    const terminalModeBeforeExit =
      'terminalModeBeforeExit' in report ? report.terminalModeBeforeExit : undefined;
    if (
      typeof exitCode === 'number' &&
      changeCalls !== undefined &&
      isText(terminalModeBeforeExit)
    ) {
      return { exitCode, changeCalls, terminalModeBeforeExit };
    }
  }
  throw new Error(`the harness wrote no complete report\n${detail}`);
};

const describeCase = (fuzzCase: FuzzCase, run: PtyRun): string =>
  [
    `case ${JSON.stringify({ ...fuzzCase, site: fuzzSiteOf(fuzzCase).row.site })}`,
    `typed ${JSON.stringify(answerBytes(fuzzSiteOf(fuzzCase).answer, fuzzCase.shape))}`,
    `exit ${String(run.code)}`,
    `transcript ${JSON.stringify(run.transcript)}`,
    'Report a violation as a bug with the seed fast-check prints and this case.',
  ].join('\n');

const consentAtGeneratedTerminal = async (
  fuzzCase: FuzzCase,
): Promise<{ readonly report: HarnessReport; readonly run: PtyRun; readonly detail: string }> => {
  const site = fuzzSiteOf(fuzzCase);
  const run = await runHarnessAtTerminal({
    harness,
    args: (reportPath) => [site.row.site, reportPath],
    boundMilliseconds: runBoundMilliseconds,
    startSize: fuzzCase.startSize,
    ...(fuzzCase.typedAhead === null ? {} : { typedAhead: fuzzCase.typedAhead }),
    onTranscript: answerEachPromptAtTerminal(fuzzCase, answerBytes(site.answer, fuzzCase.shape)),
  });
  const detail = describeCase(fuzzCase, run);
  return { report: harnessReportOf(run, detail), run, detail };
};

const consentsOnlyToTheExactAnswer = async (fuzzCase: FuzzCase): Promise<void> => {
  const site = fuzzSiteOf(fuzzCase);
  const { report, run, detail } = await consentAtGeneratedTerminal(fuzzCase);
  if (report.changeCalls.length === 0) {
    const skipped = skippingRows.has(site.row.site) && run.transcript.includes(nothingDecided);
    expect(report.exitCode, detail).toBe(skipped ? 0 : refusedExitCode);
    return;
  }
  expect(accepted(site.acceptance, answerBytes(site.answer, fuzzCase.shape)), detail).toBe(true);
  expect(run.transcript, detail).toContain(site.prompt);
  expect(run.transcript, detail).not.toContain(tooSmall);
  expect(report.exitCode, detail).toBe(0);
  for (const call of site.row.consented) expect(report.changeCalls, detail).toContain(call);
};

const leavesTheTerminalCooked = async (fuzzCase: FuzzCase): Promise<void> => {
  const { report, detail } = await consentAtGeneratedTerminal(fuzzCase);
  expect(inCookedMode(report.terminalModeBeforeExit), detail).toBe(true);
};

const exitsByItself = async (fuzzCase: FuzzCase): Promise<void> => {
  const { run, detail } = await consentAtGeneratedTerminal(fuzzCase);
  expect(run.code, detail).toBe(naturalExitCode);
};

interface RunCounts {
  readonly seeded: number;
  readonly random: number;
}

const consentCounts: RunCounts = {
  seeded: 6 + everyShapeAtAQuietTerminal.length,
  random: 40 + everyShapeAtAQuietTerminal.length,
};
const endingCounts: RunCounts = {
  seeded: 3 + promptEndingsAtTheTerminal.length,
  random: 30 + promptEndingsAtTheTerminal.length,
};
const seeded = propertyRunParameters(process.env[SEED_SETTING]).seed !== undefined;
const ceilingFor = (counts: RunCounts): number =>
  (seeded ? counts.seeded : counts.random) * perRunMilliseconds;
const reportBeforeCeilingMilliseconds = 5_000;
const runsFor = (counts: RunCounts) => ({
  ...propertyRunParameters(process.env[SEED_SETTING], counts),
  interruptAfterTimeLimit: ceilingFor(counts) - reportBeforeCeilingMilliseconds,
  markInterruptAsFailure: true,
});
const consentMilliseconds = Number(ceilingFor(consentCounts));
const endingMilliseconds = Number(ceilingFor(endingCounts));

describe('the consent prompts under generated terminal conditions', () => {
  it('reads an answer line as a raw terminal prompt does, so only the exact phrase is the answer', () => {
    const phrase = { kind: 'phrase', phrase: 'yes', room: 'yes'.length } as const;
    expect(accepted(phrase, answerBytes('yes', 'exact'))).toBe(true);
    expect(accepted(phrase, answerBytes('yes', 'erased-typo'))).toBe(true);
    for (const shape of answerShapes.filter(
      (candidate) => !['exact', 'erased-typo', 'paste-burst'].includes(candidate),
    )) {
      expect(accepted(phrase, answerBytes('yes', shape)), shape).toBe(false);
    }
    expect(accepted({ kind: 'yes-no' }, answerBytes('y', 'upper'))).toBe(true);
    expect(accepted({ kind: 'yes-no' }, answerBytes('y', 'extra'))).toBe(false);
  });

  it('takes a padded phrase only where the prompt shows the whole line and trims it', () => {
    const roomy = { kind: 'phrase', phrase: 'yes', room: 'changes'.length } as const;
    expect(accepted(roomy, answerBytes('yes', 'padded'))).toBe(true);
    expect(accepted(roomy, `   yes  \r`)).toBe(false);
    expect(accepted(roomy, answerBytes('yes', 'extra'))).toBe(false);
    expect(accepted(roomy, answerBytes('yes', 'prefix'))).toBe(false);
  });

  it(
    'refuses with exit 2 unless the exact answer is typed after the whole prompt is shown',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: scriptAvailable(),
        reason: realTerminalReason,
      });
      expect.hasAssertions();

      await fc.assert(fc.asyncProperty(fuzzCaseArbitrary, consentsOnlyToTheExactAnswer), {
        ...runsFor(consentCounts),
        examples: everyShapeAtAQuietTerminal,
      });
    },
    consentMilliseconds,
  );

  it(
    'leaves the terminal in cooked mode when the prompt ends',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: scriptAvailable(),
        reason: realTerminalReason,
      });
      expect.hasAssertions();

      await fc.assert(fc.asyncProperty(fuzzCaseArbitrary, leavesTheTerminalCooked), {
        ...runsFor(endingCounts),
        examples: promptEndingsAtTheTerminal,
      });
    },
    endingMilliseconds,
  );

  it(
    'exits by itself when the prompt ends',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: scriptAvailable(),
        reason: realTerminalReason,
      });
      expect.hasAssertions();

      await fc.assert(fc.asyncProperty(fuzzCaseArbitrary, exitsByItself), {
        ...runsFor(endingCounts),
        examples: promptEndingsAtTheTerminal,
      });
    },
    endingMilliseconds,
  );
});
