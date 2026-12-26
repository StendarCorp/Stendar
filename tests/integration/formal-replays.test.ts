import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { cachedJar } from '../../formal/tools.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';

const root = resolve(import.meta.dirname, '..', '..');
const cases = 'formal/conformance/crossing.jsonl';

const specification = `---- MODULE Crossing ----
EXTENDS Sequences, TLC
CONSTANT Careless
VARIABLES barrier, train, light, colour, says
vars == <<barrier, train, light, colour, says>>
Init == /\\ barrier \\in {"up", "down"} /\\ train \\in {"none", "near"}
        /\\ light \\in (IF train = "near" THEN {"red", "green"} ELSE {"-"})
        /\\ colour \\in {"blue", "white", "grey"} /\\ says = "-"
Answer == IF barrier = "down" THEN "stop"
          ELSE IF train = "near" /\\ light = "red" /\\ ~Careless THEN "stop" ELSE "go"
Next == says = "-" /\\ says' = Answer /\\ UNCHANGED <<barrier, train, light, colour>>
Spec == Init /\\ [][Next]_vars
NeverIntoATrain == (says = "go" /\\ train = "near") => light = "green"
EmitCase == says # "-" => PrintT("CASE " \\o ToString([
  given |-> [barrier |-> barrier, train |-> train, light |-> light, colour |-> colour],
  expect |-> [says |-> says]]))
====
`;
const setting = (careless: 'TRUE' | 'FALSE') =>
  `SPECIFICATION Spec\nCONSTANT Careless = ${careless}\nINVARIANT NeverIntoATrain\n`;
const replay = {
  configuration: 'crossing',
  cases,
  keep: 'every',
  test: 'signals/crossing.test.ts',
  counterexamples: ['repro-crossing-careless'],
};

const registry = (keep: string, violated: string, counterexamples = replay.counterexamples) =>
  JSON.stringify([
    {
      model: 'formal/Crossing.tla',
      paths: ['signals/crossing.ts'],
      configurations: ['crossing', 'repro-crossing-careless'],
      violations: { 'repro-crossing-careless': violated },
      replays: [{ ...replay, keep, counterexamples }],
    },
  ]);

async function crossing({
  keep = replay.keep,
  files = {} as Readonly<Record<string, string>>,
} = {}) {
  const jar = await cachedJar();
  const dir = mkdtempSync(join(tmpdir(), 'stendar-replays-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'formal/configs'), { recursive: true });
  mkdirSync(join(dir, 'formal/conformance'));
  for (const driver of globSync('formal/**/*.ts', { cwd: root }))
    copyFileSync(join(root, driver), join(dir, driver));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
  const initial = {
    'package.json': '{"type":"module"}',
    'formal/models.json': registry(keep, 'NeverIntoATrain'),
    'formal/Crossing.tla': specification,
    'formal/configs/crossing.cfg': setting('FALSE'),
    'formal/configs/repro-crossing-careless.cfg': setting('TRUE'),
    ...files,
  };
  for (const [path, text] of Object.entries(initial)) write(path, text);
  const generateWith = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync(process.execPath, ['formal/conformance/generate.ts', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
        STENDAR_TLA2TOOLS_JAR: jar,
        ...env,
      },
    });
  const generate = (...args: string[]) => generateWith({}, ...args);
  const written = () => existsSync(join(dir, cases));
  const read = (path: string) => readFileSync(join(dir, path), 'utf8');
  const lines = () => read(cases).trimEnd().split('\n');
  return { write, read, generate, generateWith, lines, written };
}

const caseOf = (given: Readonly<Record<string, string>>, says: string) =>
  JSON.stringify({ given, expect: { says } });
const unmarked = (line: string) => line.replace(/,"counterexamples":\["[a-z-]+"\]/u, '');
const carelessCase = /"light":"red","train":"near"/u;

describe('the cases a model gives to a replay', { timeout: 120_000 }, () => {
  it('are the whole table, one line for each input, and pass their own check', async () => {
    const { generate, lines } = await crossing();
    const written = generate('Crossing.tla');
    expect(written.status, written.stderr).toBe(0);
    const expected = ['blue', 'white', 'grey'].flatMap((colour) =>
      ['up', 'down'].flatMap((barrier) => {
        const open = barrier === 'up' ? 'go' : 'stop';
        return [
          caseOf({ barrier, colour, light: '-', train: 'none' }, open),
          caseOf({ barrier, colour, light: 'green', train: 'near' }, open),
          caseOf({ barrier, colour, light: 'red', train: 'near' }, 'stop'),
        ];
      }),
    );
    expect(lines().map(unmarked).toSorted()).toEqual(expected.toSorted());
    const marked = lines().filter((line) => line !== unmarked(line));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatch(carelessCase);
    expect(marked[0]).toContain('"up"');
    expect(marked[0]).toContain('"counterexamples":["repro-crossing-careless"]');
    const checked = generate('--check');
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout).toContain(`${cases}: 18 of 18 cases, all current`);
    generate();
    expect(lines()).toEqual(lines().toSorted());
  });

  it('name the counterexample at the case that shows it, also when its last state prints others', async () => {
    const eachReader = specification
      .replace('EXTENDS Sequences', 'EXTENDS Integers, Sequences')
      .replace(
        'EmitCase == says # "-" => PrintT',
        'EmitCase == says # "-" => \\A reader \\in 1..2 : PrintT',
      )
      .replace('colour |-> colour]', 'colour |-> colour, reader |-> reader - 2]')
      .replace('[says |-> says]', '[says |-> IF reader = 1 THEN "nothing" ELSE says]');
    const { generate, lines } = await crossing({ files: { 'formal/Crossing.tla': eachReader } });
    const written = generate('Crossing.tla');
    expect(written.status, written.stderr).toBe(0);
    const marked = lines().filter((line) => line !== unmarked(line));
    expect(marked).toHaveLength(1);
    expect(JSON.parse(marked[0] ?? '')).toMatchObject({
      given: { light: 'red', train: 'near', reader: '0' },
      expect: { says: 'stop' },
    });
    expect(lines().some((line) => line.includes('"reader":"-1"'))).toBe(true);
    const checked = generate('--check');
    expect(checked.status, checked.stderr).toBe(0);
  });

  it('come from a TLC that gets nothing it does not need from the caller', async () => {
    const { generateWith } = await crossing();
    const directory = mkdtempSync(join(tmpdir(), 'stendar-java-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const strict =
      '#!/bin/sh\n[ -z "$ONLY_FOR_THE_CALLER" ] || exit 3\nPATH="${PATH#*:}"\nexec java "$@"\n';
    writeFileSync(join(directory, 'java'), strict, { mode: 0o755 });
    const { status, stderr } = generateWith(
      { ONLY_FOR_THE_CALLER: 'set', PATH: `${directory}:${process.env.PATH}` },
      'Crossing.tla',
    );
    expect(status, stderr).toBe(0);
  });

  it('are refused with a wrong answer, a missing case, an unknown case or two answers', async () => {
    const { write, generate, lines } = await crossing();
    generate('Crossing.tla');
    const [first = '', ...rest] = lines();
    const flipped = first.includes('"stop"')
      ? first.replace('"stop"', '"go"')
      : first.replace('"go"', '"stop"');
    const refusals = [
      [flipped, ...rest],
      rest,
      [first, ...rest, first.replace(/"colour":"[a-z]+"/u, '"colour":"green"')],
      [first, ...rest, flipped],
      [first, ...rest, first],
      [`{"skip":true,${first.slice(1)}`, ...rest],
      [first, ...rest].map(unmarked),
    ].map((kept) => {
      write(cases, `${kept.join('\n')}\n`);
      const { status, stderr } = generate('--check');
      return [status, stderr];
    });
    expect(refusals.map(([status]) => status)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(refusals[0]?.[1]).toContain(`the model does not give ${flipped}`);
    expect(refusals[1]?.[1]).toContain(`missing ${first}`);
    expect(refusals[2]?.[1]).toContain('the model does not give');
    expect(refusals[3]?.[1]).toContain('gives two answers to');
    expect(refusals[4]?.[1]).toContain('the file is not laid out the way this script writes it');
    expect(refusals[5]?.[1]).toContain('the file is not laid out the way this script writes it');
    expect(refusals[6]?.[1]).toContain('the file is not laid out the way this script writes it');
  });

  it('stay as they were chosen, with every counterexample and only right answers', async () => {
    const { write, generate, lines } = await crossing();
    generate('Crossing.tla');
    const whole = lines();
    const careless = whole.filter((line) => line !== unmarked(line));
    const others = whole.filter((line) => line === unmarked(line));
    const keep = (kept: readonly string[]) => write(cases, `${kept.toSorted().join('\n')}\n`);
    write('formal/models.json', registry('chosen', 'NeverIntoATrain'));

    keep([...careless, ...others.slice(0, 2)]);
    const checked = generate('--check');
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout).toContain(`${cases}: 3 of 18 cases, all current`);
    const before = lines();
    expect(generate('Crossing.tla').status).toBe(0);
    expect(lines()).toEqual(before);

    keep(others.slice(0, 2));
    const withoutCounterexample = generate('--check');
    expect(withoutCounterexample.status).toBe(1);
    expect(withoutCounterexample.stderr).toContain(`missing ${unmarked(careless[0] ?? '')}`);

    const [first = ''] = others;
    const wrong = first.includes('"stop"')
      ? first.replace('"stop"', '"go"')
      : first.replace('"go"', '"stop"');
    keep([...careless, wrong]);
    const wrongAnswer = generate('--check');
    expect(wrongAnswer.status).toBe(1);
    expect(wrongAnswer.stderr).toContain(`the model does not give ${wrong}`);
  });

  it('are left alone when the file that holds the choice cannot be read', async () => {
    const { write, generate, generateWith, lines } = await crossing({ keep: 'every' });
    generate('Crossing.tla');
    write('formal/models.json', registry('chosen', 'NeverIntoATrain'));
    const before = lines();
    const failingRead = `data:text/javascript,${encodeURIComponent(`
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { readFile } = fs.promises;
      fs.promises.readFile = async (path, ...rest) => {
        if (String(path).endsWith('crossing.jsonl'))
          throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
        return readFile(path, ...rest);
      };
      syncBuiltinESMExports();
    `)}`;
    const { status, stderr } = generateWith(
      { NODE_OPTIONS: `--import=${failingRead}` },
      'Crossing.tla',
    );
    expect(stderr).toContain('EIO: i/o error, read');
    expect(status).toBe(1);
    expect(lines()).toEqual(before);
  });

  it('are not written while nothing is chosen, and are once a case is', async () => {
    const { write, generate, lines, written } = await crossing({
      files: { 'formal/models.json': registry('chosen', 'NeverIntoATrain', []) },
    });
    const empty = generate('Crossing.tla');
    expect(empty.stderr).toContain(`${cases} is not ready:`);
    expect(empty.stderr).toContain('the file holds no case; choose some of the 18');
    expect(empty.status).toBe(1);
    expect(written()).toBe(false);
    const chosen = caseOf({ barrier: 'up', colour: 'grey', light: '-', train: 'none' }, 'go');
    write(cases, `${chosen}\n`);
    expect(generate('Crossing.tla').status).toBe(0);
    expect(lines()).toEqual([chosen]);
    expect(generate('--check').status).toBe(0);
  });

  it('are named when the changed model no longer has them', async () => {
    const { write, generate, lines } = await crossing({ keep: 'chosen' });
    const grey = caseOf({ barrier: 'up', colour: 'grey', light: '-', train: 'none' }, 'go');
    const blue = caseOf({ barrier: 'up', colour: 'blue', light: '-', train: 'none' }, 'go');
    write(cases, `${blue}\n${grey}\n`);
    expect(generate('Crossing.tla').status).toBe(0);
    write('formal/Crossing.tla', specification.replace(', "grey"', ''));
    const { status, stdout } = generate('Crossing.tla');
    expect(status).toBe(0);
    expect(stdout).toContain(`${cases} loses ${grey}: no such case now`);
    expect(stdout).not.toContain(`loses ${blue}`);
    expect(lines()).toContain(blue);
    expect(generate('--check').status).toBe(0);
  });

  it('go out of date when the rule changes, and show the changed answers when they are written again', async () => {
    const { write, generate, lines } = await crossing();
    generate('Crossing.tla');
    const before = lines();
    write(
      'formal/Crossing.tla',
      specification.replace('IF barrier = "down"', 'IF barrier = "down" \\/ colour = "grey"'),
    );
    const outdated = generate('--check');
    expect(outdated.status).toBe(1);
    expect(outdated.stderr).toContain('run node formal/conformance/generate.ts Crossing.tla');
    generate('Crossing.tla');
    const changed = before.filter((line) => !lines().includes(line));
    expect(changed.toSorted()).toEqual([
      caseOf({ barrier: 'up', colour: 'grey', light: '-', train: 'none' }, 'go'),
      caseOf({ barrier: 'up', colour: 'grey', light: 'green', train: 'near' }, 'go'),
    ]);
    expect(generate('--check').status).toBe(0);
  });
});

describe('the walks a model gives to a replay', { timeout: 120_000 }, () => {
  const walks = 'formal/conformance/barrier-walk.json';
  const labels = [
    ['Start', 'reserved'],
    ['Commit', 'committed'],
    ['Submit'],
    ['SubmitReturns'],
    ['Expire'],
  ];
  const files = {
    'formal/models.json': JSON.stringify([
      {
        model: 'formal/Barrier.tla',
        paths: [],
        configurations: [],
        replays: [
          {
            configuration: 'barrier-walk',
            cases: walks,
            keep: 'covering-walks',
            test: 'signals/barrier.test.ts',
          },
        ],
      },
    ]),
    'formal/conformance/barrier-walk.cfg': 'SPECIFICATION Spec\n',
    'formal/Barrier.tla': `---- MODULE Barrier ----
EXTENDS Naturals, Sequences
VARIABLES n, step, st, rsv, creq
vars == <<n, step, st, rsv, creq>>
Labels == <<${labels.map((label) => `<<${label.map((part) => `"${part}"`).join(', ')}>>`).join(', ')}>>
Init == n = 0 /\\ step = <<"Init">> /\\ st = [a1 |-> "new"]
        /\\ rsv = [a1 |-> [grant |-> 1]] /\\ creq = [a1 |-> FALSE]
Next == n < Len(Labels) /\\ n' = n + 1 /\\ step' = Labels[n + 1] /\\ UNCHANGED <<st, rsv, creq>>
Spec == Init /\\ [][Next]_vars
====
`,
  };

  it('are written with a formatter that gets no network settings, and pass their own check', async () => {
    const { generate, generateWith, read } = await crossing({ files });
    const directory = mkdtempSync(join(tmpdir(), 'stendar-formatter-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const formatter = `#!/bin/sh\nenv | cut -d= -f1 > ${directory}/names\necho "$@" > ${directory}/call\n`;
    writeFileSync(join(directory, 'corepack'), formatter, { mode: 0o755 });
    const { status, stderr } = generateWith(
      {
        PATH: `${directory}:${process.env.PATH}`,
        HTTPS_PROXY: 'http://caller:marker@proxy.invalid',
        CURL_CA_BUNDLE: '/caller/certificates',
      },
      'Barrier.tla',
    );
    expect(status, stderr).toBe(0);
    expect(readFileSync(join(directory, 'call'), 'utf8')).toMatch(
      /^pnpm exec oxfmt .*barrier-walk/u,
    );
    const names = readFileSync(join(directory, 'names'), 'utf8').split('\n');
    expect(names).toContain('PATH');
    expect(names).not.toContain('HTTPS_PROXY');
    expect(names).not.toContain('CURL_CA_BUNDLE');
    const value: unknown = JSON.parse(read(walks));
    expect(value).toEqual({
      seed: '20261123',
      walks: [labels.map((step) => ({ step, state: 'new', grant: 1, cancellation: false }))],
    });
    expect(generate('--check').status).toBe(0);
  });
});

describe('a model whose cases could mislead a replay', { timeout: 120_000 }, () => {
  it.each([
    [
      'gives two answers to one input',
      { 'formal/Crossing.tla': specification.replace('light |-> light, ', '') },
      'gives two answers to',
    ],
    [
      'gives a fact that is not one word',
      { 'formal/Crossing.tla': specification.replace('train |-> train', 'train |-> <<train>>') },
      'the fact train of a case is not one word',
    ],
    [
      'hides part of its state behind a view',
      { 'formal/configs/crossing.cfg': `${setting('FALSE')}VIEW vars\n` },
      'crossing folds states together with VIEW',
    ],
    [
      'treats some of its states as the same',
      { 'formal/configs/crossing.cfg': `${setting('FALSE')}SYMMETRY vars\n` },
      'crossing folds states together with SYMMETRY',
    ],
    [
      'reaches no case',
      {
        'formal/Crossing.tla': specification.replace('EmitCase == says # "-"', 'EmitCase == FALSE'),
      },
      'crossing reaches no state with a case',
    ],
    [
      'breaks its own rule in the passing setting',
      { 'formal/configs/crossing.cfg': setting('TRUE') },
      'TLC did not end crossing as registered',
    ],
    [
      'has a counterexample that ends in a state without a case',
      {
        'formal/Crossing.tla': specification.replace(
          'EmitCase == says # "-"',
          'EmitCase == says # "-" /\\ (Careless => light # "red")',
        ),
      },
      'the counterexample of repro-crossing-careless ends without a case',
    ],
    [
      'has a counterexample that answers as the right model does',
      {
        'formal/Crossing.tla': specification
          .replace(' /\\ ~Careless', '')
          .replace(/NeverIntoATrain == .*/u, 'NeverIntoATrain == says = "stop" => ~Careless'),
      },
      'the counterexample of repro-crossing-careless answers as crossing does',
    ],
  ])('is refused when it %s', async (_name, files, refusal) => {
    const { generate } = await crossing({ files });
    const { status, stderr } = generate('Crossing.tla');
    expect(stderr).toContain(refusal);
    expect(status).toBe(1);
  });
});
