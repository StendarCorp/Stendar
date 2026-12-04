import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { requireLane } from '../../tests/applicability.js';
import { trackTestPhases } from '../../tests/test-phases.js';
import {
  placeholder,
  posixAdvice,
  posixCommand,
  posixWords,
  powerShellCommand,
  powerShellWords,
  type CommandWords,
} from '../src/contracts/shell-words.js';
import { SEED_SETTING, assertProperty, propertyRunParameters } from './support/property-runs.js';

const workspace = mkdtempSync(path.join(tmpdir(), 'stendar-shell-words-'));
afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
});

const shellEnvironment = { PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8' };
const printArguments = 'printf "%s\\0" "$@"';
const writeArguments = 'printf "%s\\0" "$@" > "$0"';
const sentinel = 'start';

const printedWords = (output: Buffer): readonly string[] => {
  const words = output.toString('utf8').split('\0');
  expect(words.pop()).toBe('');
  expect(words.shift()).toBe(sentinel);
  return words;
};

const bash = (line: string, pathDirectory?: string) =>
  spawnSync('bash', ['-c', 'eval -- "$STENDAR_SHELL_LINE"'], {
    env: {
      ...shellEnvironment,
      ...(pathDirectory === undefined ? {} : { PATH: `${pathDirectory}:${shellEnvironment.PATH}` }),
      STENDAR_SHELL_LINE: line,
    },
  });

const bashWords = (line: string): readonly string[] => {
  const ran = bash(line);
  expect(ran.status, ran.stderr.toString('utf8')).toBe(0);
  return printedWords(ran.stdout);
};

const codePoint = fc
  .integer({ min: 1, max: 0x10ffff })
  .filter((point) => point < 0xd800 || point > 0xdfff)
  .map((point) => String.fromCodePoint(point));

const shellCharacters = [
  ' ',
  '\t',
  '\n',
  "'",
  '"',
  '\\',
  '$',
  '`',
  '!',
  '*',
  '?',
  '[',
  ']',
  '{',
  '}',
  '(',
  ')',
  '<',
  '>',
  '|',
  '&',
  ';',
  '#',
  '~',
  '=',
  '%',
  '@',
  ',',
  ':',
  '-',
  '^',
  '‘',
  '’',
  '‚',
  '‛',
  '“',
  '”',
  '–',
  '—',
  ' ',
  'é',
  '\u{1f600}',
];

const wordCharacter = fc.oneof(
  { arbitrary: fc.constantFrom(...shellCharacters), weight: 3 },
  { arbitrary: fc.constantFrom(...'abcXYZ019_./+'), weight: 3 },
  { arbitrary: codePoint, weight: 1 },
);

const anyWord = fc.array(wordCharacter, { maxLength: 12 }).map((characters) => characters.join(''));
const anyWords = fc.array(anyWord, { maxLength: 6 });

const printingCommand = (words: readonly string[]): CommandWords => [
  '/bin/sh',
  '-c',
  printArguments,
  'sh',
  sentinel,
  ...words,
];

const posixPlainCharacters = [...'abcXYZ019_./:=@%+,-'];

const characterExcept = (excluded: ReadonlySet<string>) =>
  wordCharacter.filter((character) => !excluded.has(character));

const singleQuoted = fc
  .array(characterExcept(new Set(["'"])), { maxLength: 6 })
  .map((characters) => `'${characters.join('')}'`);

const doubleQuotedPart = fc.oneof(
  characterExcept(new Set(['"', '\\', '$', '`', '!'])),
  fc.constantFrom('$', '`', '"', '\\').map((escaped) => `\\${escaped}`),
  characterExcept(new Set(['$', '`', '"', '\\', '\n', '!'])).map((other) => `\\${other}`),
);

const doubleQuoted = fc
  .array(doubleQuotedPart, { maxLength: 6 })
  .map((parts) => `"${parts.join('')}"`);

const backslashed = characterExcept(new Set(['\n'])).map((character) => `\\${character}`);

const plainRun = fc
  .array(fc.constantFrom(...posixPlainCharacters), { minLength: 1, maxLength: 6 })
  .map((characters) => characters.join(''));

const quotedSegment = fc.oneof(singleQuoted, doubleQuoted, backslashed);
const posixSegment = fc.oneof(plainRun, quotedSegment);

const posixLineWord = (first: boolean) =>
  fc
    .tuple(first ? quotedSegment : posixSegment, fc.array(posixSegment, { maxLength: 3 }))
    .map(([lead, rest]) => [lead, ...rest].join(''));

const blankRun = fc
  .array(fc.constantFrom(' ', '\t'), { minLength: 1, maxLength: 3 })
  .map((characters) => characters.join(''));
const optionalBlanks = fc.oneof(fc.constant(''), blankRun);

const posixLine = fc
  .tuple(
    optionalBlanks,
    posixLineWord(true),
    fc.array(fc.tuple(blankRun, posixLineWord(false)), { maxLength: 4 }),
    optionalBlanks,
  )
  .map(
    ([leading, program, rest, trailing]) =>
      `${leading}${program}${rest.map(([blank, word]) => `${blank}${word}`).join('')}${trailing}`,
  );

const bashBuiltins: ReadonlySet<string> = new Set(
  spawnSync('bash', ['-c', 'compgen -b'], { env: shellEnvironment })
    .stdout.toString('utf8')
    .split('\n'),
);

const programName = fc
  .oneof(
    {
      arbitrary: fc.constantFrom('if', 'then', 'time', 'in', 'A=b', 'name=value', 'a%b'),
      weight: 1,
    },
    { arbitrary: anyWord, weight: 3 },
  )
  .filter(
    (name) =>
      name.length > 0 &&
      name !== '.' &&
      name !== '..' &&
      !name.includes('/') &&
      !name.startsWith('%') &&
      Buffer.byteLength(name) <= 200 &&
      !bashBuiltins.has(name),
  );

describe('POSIX shell words', () => {
  it('build a command line that bash runs with exactly the given words', () => {
    assertProperty(
      fc.property(anyWords, (words) => {
        const line = posixCommand(printingCommand(words));
        expect(bashWords(line)).toEqual(words);
        expect(posixWords(line)).toEqual({ kind: 'words', words: printingCommand(words) });
      }),
    );
  });

  it('build a command line that bash runs as the program its first word names, even a reserved word or an assignment', () => {
    let run = 0;
    assertProperty(
      fc.property(programName, (name) => {
        run += 1;
        const directory = path.join(workspace, `program-${String(run)}`);
        mkdirSync(directory);
        const program = path.join(directory, name);
        writeFileSync(program, '#!/bin/sh\nprintf ran\n');
        chmodSync(program, 0o755);
        const ran = bash(posixCommand([name]), directory);
        expect({ status: ran.status, stdout: ran.stdout.toString('utf8') }).toEqual({
          status: 0,
          stdout: 'ran',
        });
        expect(posixWords(posixCommand([name]))).toEqual({ kind: 'words', words: [name] });
      }),
    );
  });

  it('split a simple command line into the same words bash reads from it', () => {
    assertProperty(
      fc.property(posixLine, (line) => {
        const printed = bashWords(`${posixCommand(printingCommand([]))} ${line}`);
        const split = posixWords(line);
        expect({ line, words: split.kind === 'words' ? split.words : split }).toEqual({
          line,
          words: printed,
        });
      }),
    );
  });

  it.each([
    ['a pipe', 'stendar status | cat'],
    ['a command list', 'stendar status; stendar doctor'],
    ['a redirection', 'stendar status > out'],
    ['a parameter expansion', 'stendar setup $HOME'],
    ['a parameter expansion inside double quotes', 'stendar setup "$HOME"'],
    ['a command substitution', 'stendar setup `id -u`'],
    ['a glob', 'stendar setup *'],
    ['a comment', 'stendar setup # note'],
    ['a tilde', 'stendar setup ~/x'],
    ['a brace expansion', 'stendar setup {a,b}'],
    ['history expansion inside double quotes', 'stendar setup "a!b"'],
    ['an unterminated quote', "stendar setup 'a"],
    ['a line continuation', 'stendar setup \\\n x'],
    ['an assignment before the program', 'HOME=/tmp stendar setup'],
    ['a reserved word as the program', 'if stendar setup'],
    ['a job as the program', '%1'],
    ['no program', '  '],
  ])('refuse to split a line with %s', (_, line) => {
    expect(posixWords(line).kind).toBe('unsupported');
  });

  it('advise a command with each value quoted and each placeholder left for the reader to fill', () => {
    expect(
      posixAdvice([
        'stendar',
        'connections',
        'fulfill',
        "it's",
        placeholder('key fd'),
        '--automation',
      ]),
    ).toBe("stendar connections fulfill 'it'\\''s' <key fd> --automation");
  });

  it('refuse a placeholder name that a reader could take for shell syntax', () => {
    expect(() => placeholder('key fd>; rm')).toThrow(RangeError);
    expect(() => placeholder('key  fd')).toThrow(RangeError);
  });

  it('refuse to build a command line for a program whose name bash would read as a job', () => {
    expect(() => posixCommand(['%1'])).toThrow(RangeError);
  });
});

const powerShellAvailable =
  spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'exit 0']).status ===
  0;
const powerShellReason = 'PowerShell 7 runs the PowerShell command lines';
const powerShellRunCount = 60;
const { seed } = propertyRunParameters(process.env[SEED_SETTING], {
  seeded: powerShellRunCount,
  random: powerShellRunCount,
});
const powerShellRuns = { numRuns: powerShellRunCount, ...(seed === undefined ? {} : { seed }) };
const powerShellProcessPhases = {
  readManifest: 'manifest read and parse',
  checkedFirst: 'first argument check',
  checkedRemaining: 'remaining argument checks',
} as const;
const powerShellPhases = {
  sampledCases: 'sampled cases',
  builtCommandLines: 'built command lines',
  wroteCommandList: 'wrote command list',
  ...powerShellProcessPhases,
  processReturned: 'PowerShell returned',
  readResults: 'read results',
  checkedResults: 'checked results',
} as const;

type PowerShellPhase = (typeof powerShellPhases)[keyof typeof powerShellPhases];

const writingCommand = (written: string): CommandWords => [
  '/bin/sh',
  '-c',
  writeArguments,
  written,
  sentinel,
];
const writerWords = writingCommand('').length;

const powerShellBatch = `
$timer = [System.Diagnostics.Stopwatch]::StartNew()
$checksStarted = 0
foreach ($line in (Get-Content -Raw -LiteralPath $env:STENDAR_LINES | ConvertFrom-Json)) {
  if ($checksStarted -eq 0) {
    [Console]::Out.WriteLine("test-phase: ${powerShellProcessPhases.readManifest}=$($timer.ElapsedMilliseconds)")
    $timer.Restart()
  } elseif ($checksStarted -eq 1) {
    [Console]::Out.WriteLine("test-phase: ${powerShellProcessPhases.checkedFirst}=$($timer.ElapsedMilliseconds)")
    $timer.Restart()
  }
  $checksStarted++
  try { Invoke-Expression $line } catch { [Console]::Error.WriteLine("$line => $_") }
}
$batchSucceeded = $?
if ($checksStarted -gt 0) {
  $remainingMilliseconds = $timer.ElapsedMilliseconds
  if ($checksStarted -eq 1) {
    [Console]::Out.WriteLine("test-phase: ${powerShellProcessPhases.checkedFirst}=$remainingMilliseconds")
    $remainingMilliseconds = 0
  }
  [Console]::Out.WriteLine("test-phase: ${powerShellProcessPhases.checkedRemaining}=$remainingMilliseconds")
}
if (-not $batchSucceeded) { exit 1 }
`;

const spawnPowerShellBatch = (manifest: string) =>
  spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', powerShellBatch], {
    env: { ...shellEnvironment, STENDAR_LINES: manifest },
  });

const powerShellRun = (
  { mark, readDurations }: ReturnType<typeof trackTestPhases<PowerShellPhase>>,
  count: number,
  lineFor: (index: number, written: string) => string,
): readonly {
  readonly line: string;
  readonly errors: string;
  readonly words: readonly string[] | undefined;
}[] => {
  const batch = mkdtempSync(path.join(workspace, 'powershell-'));
  const written = (index: number) => path.join(batch, `out-${String(index)}`);
  const lines = Array.from({ length: count }, (_, index) => lineFor(index, written(index)));
  mark(powerShellPhases.builtCommandLines);
  const listed = path.join(batch, 'lines.json');
  writeFileSync(listed, JSON.stringify(lines));
  mark(powerShellPhases.wroteCommandList);
  const ran = spawnPowerShellBatch(listed);
  mark(powerShellPhases.processReturned);
  readDurations({
    phases: Object.values(powerShellProcessPhases),
    output: ran.stdout?.toString('utf8') ?? '',
  });
  const errors = ran.stderr.toString('utf8');
  expect(ran.status, errors).toBe(0);
  const results = lines.map((line, index) => ({
    line,
    errors,
    words: existsSync(written(index)) ? printedWords(readFileSync(written(index))) : undefined,
  }));
  mark(powerShellPhases.readResults);
  return results;
};

const powerShellQuoteCharacters = ["'", '‘', '’', '‚', '‛'];
const powerShellPlainCharacters = [...'abcXYZ019_./\\-'];

const powerShellBare = fc
  .tuple(
    fc.constantFrom(...'abcXYZ_'),
    fc.array(fc.constantFrom(...powerShellPlainCharacters), { maxLength: 6 }),
  )
  .map(([first, rest]) => `${first}${rest.join('')}`);

const powerShellFlag = fc
  .tuple(
    fc.constantFrom('-', '--'),
    fc.constantFrom(...'abcXYZ'),
    fc.array(fc.constantFrom(...'abc019-'), { maxLength: 4 }),
  )
  .map(([dashes, first, rest]) => `${dashes}${first}${rest.join('')}`);

const powerShellQuotedPart = fc.oneof(
  wordCharacter.filter((character) => !powerShellQuoteCharacters.includes(character)),
  fc.constantFrom(...powerShellQuoteCharacters).map((quote) => `${quote}${quote}`),
);

const powerShellQuoted = fc
  .tuple(
    fc.constantFrom(...powerShellQuoteCharacters),
    fc.array(powerShellQuotedPart, { maxLength: 6 }),
    fc.constantFrom(...powerShellQuoteCharacters),
  )
  .map(([open, parts, close]) => `${open}${parts.join('')}${close}`);

const powerShellArguments = fc.array(
  fc.tuple(blankRun, fc.oneof(powerShellBare, powerShellFlag, powerShellQuoted)),
  { maxLength: 5 },
);

describe('PowerShell words', () => {
  it('build a command line that PowerShell runs with exactly the given words', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: powerShellAvailable,
      reason: powerShellReason,
    });
    const phases = trackTestPhases(context, Object.values(powerShellPhases));
    const cases = fc.sample(anyWords, powerShellRuns);
    phases.mark(powerShellPhases.sampledCases);
    const printed = powerShellRun(phases, cases.length, (index, written) =>
      powerShellCommand([...writingCommand(written), ...(cases[index] ?? [])]),
    );
    printed.forEach(({ line, errors, words }, index) => {
      expect({ line, words }, errors).toEqual({ line, words: cases[index] });
      const split = powerShellWords(line);
      expect({
        line,
        words: split.kind === 'words' ? split.words.slice(writerWords) : split,
      }).toEqual({
        line,
        words: cases[index],
      });
    });
    phases.mark(powerShellPhases.checkedResults);
  });

  it('split a simple command line into the same words PowerShell passes to the program', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: powerShellAvailable,
      reason: powerShellReason,
    });
    const phases = trackTestPhases(context, Object.values(powerShellPhases));
    const cases = fc.sample(powerShellArguments, powerShellRuns);
    phases.mark(powerShellPhases.sampledCases);
    const printed = powerShellRun(
      phases,
      cases.length,
      (index, written) =>
        `${powerShellCommand(writingCommand(written))}${(cases[index] ?? []).map(([blank, word]) => `${blank}${word}`).join('')}`,
    );
    printed.forEach(({ line, errors, words }) => {
      const split = powerShellWords(line);
      expect(
        { line, words: split.kind === 'words' ? split.words.slice(writerWords) : split },
        errors,
      ).toEqual({
        line,
        words,
      });
    });
    phases.mark(powerShellPhases.checkedResults);
  });

  it.for([
    {
      manifest: 'a valid manifest',
      contents: JSON.stringify(['Write-Output 1']),
      status: 0,
      reportedError: false,
    },
    {
      manifest: 'a valid manifest with one nonterminating error',
      contents: JSON.stringify(["Write-Error 'synthetic command failure'"]),
      status: 0,
      reportedError: true,
    },
    { manifest: 'a missing manifest', contents: undefined, status: 1, reportedError: true },
    { manifest: 'an invalid manifest', contents: 'not json', status: 1, reportedError: true },
  ])(
    'reports batch exit status $status for $manifest',
    ({ contents, status, reportedError }, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: powerShellAvailable,
        reason: powerShellReason,
      });
      const batch = mkdtempSync(path.join(workspace, 'powershell-'));
      const listed = path.join(batch, 'lines.json');
      if (contents !== undefined) writeFileSync(listed, contents);

      const ran = spawnPowerShellBatch(listed);
      expect(ran.status).toBe(status);
      expect(Boolean(ran.stderr?.length)).toBe(reportedError);
    },
  );

  it.each([
    ['a variable', 'wsl.exe $HOME'],
    ['a subexpression', 'wsl.exe $(id)'],
    ['a pipeline', 'wsl.exe | Out-Null'],
    ['a stop-parsing token', 'wsl.exe --% x'],
    ['a double-quoted string', 'wsl.exe "x"'],
    ['a quoted program without the call operator', "'wsl.exe' -d x"],
    ['a keyword as the program', 'foreach x'],
    ['a quote straight after a bare word', "wsl.exe a'b'"],
    ['an unterminated quote', "wsl.exe 'x"],
    ['no program', '  '],
  ])('refuse to split a line with %s', (_, line) => {
    expect(powerShellWords(line).kind).toBe('unsupported');
  });
});
