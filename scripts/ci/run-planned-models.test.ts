import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const link = {
  model: 'formal/Link.tla',
  paths: ['code/link.ts'],
  configurations: ['link', 'repro-link-open'],
  violations: { 'repro-link-open': 'NoStranger' },
  replays: [] as object[],
};
const gateReplay = {
  configuration: 'gate',
  cases: 'formal/conformance/gate.jsonl',
  keep: 'every',
  test: 'code/gate.test.ts',
  counterexamples: ['repro-gate-open'],
};
const gate = {
  model: 'formal/Gate.tla',
  paths: ['code/gate.ts'],
  configurations: ['gate', 'repro-gate-open'],
  violations: { 'repro-gate-open': 'NeverOpen' },
  replays: [gateReplay] as object[],
};

type Registration = Omit<typeof link, 'violations'> & {
  readonly violations: Readonly<Record<string, string>>;
  readonly retired?: readonly object[];
};
type Files = Readonly<Record<string, string | null>>;

const registered = (...models: readonly Registration[]): Files => ({
  'formal/models.json': `${JSON.stringify(models, null, 2)}\n`,
});
const cfg = (name: string) => `formal/configs/${name}.cfg`;
const gateSettings =
  'SPECIFICATION Spec\nCONSTANTS\n  Cars = 3\nINVARIANTS\n  TypeOK\n  NeverOpen\n';

const approved: Files = {
  ...registered(link, gate),
  'formal/Link.tla': 'link model',
  'formal/Gate.tla': 'CONSTANTS Cars, Lanes',
  [cfg('link')]: 'SPECIFICATION Spec\n',
  [cfg('repro-link-open')]: 'SPECIFICATION Spec\n',
  [cfg('gate')]: gateSettings,
  [cfg('repro-gate-open')]: 'SPECIFICATION Broken\n',
  'formal/conformance/gate.jsonl': 'approved cases',
  'code/gate.test.ts': 'replay',
  'formal/drift.ts': `export { default as MODELS } from './models.json' with { type: 'json' };`,
  'formal/check.ts': `
    import { readFileSync } from 'node:fs';
    import { MODELS } from './drift.ts';
    if (process.env.REVIEW_FIXTURE_LABEL !== undefined) throw new Error('inherited caller setting');
    if (readFileSync(process.env.STENDAR_TLA2TOOLS_JAR, 'utf8') !== 'selected tool') throw new Error('incorrect tool');
    for (const name of process.argv.slice(2)) {
      const { model, violations } = MODELS.find(({ configurations }) => configurations.includes(name));
      const contents = readFileSync(new URL('configs/' + name + '.cfg', import.meta.url), 'utf8');
      if (contents.startsWith('INVARIANT No') && violations[name] !== contents.slice(10)) throw new Error('wrong expected violation');
      if (contents === 'INVARIANT reject') throw new Error('rejected configuration ' + name);
      console.log('checked ' + name + ' of ' + readFileSync(new URL('../' + model, import.meta.url), 'utf8'));
    }
  `,
  'formal/conformance/boundaries.ts': `export const label = 'replayed ';`,
  'formal/conformance/generate.ts': `
    import { readFileSync } from 'node:fs';
    import { MODELS } from '../drift.ts';
    import { label } from './boundaries.ts';
    const [check, ...names] = process.argv.slice(2);
    if (check !== '--check') throw new Error('the check would rewrite the cases');
    for (const { model, replays } of MODELS)
      if (names.includes(model.slice('formal/'.length)))
        for (const { configuration, cases } of replays)
          console.log(label + configuration + ' from ' + readFileSync(new URL('../../' + cases, import.meta.url), 'utf8'));
  `,
};

const everyModel = {
  checks: ['model:Link.tla', 'model:Gate.tla', 'model-conformance'],
  models: ['Link.tla', 'Gate.tla'],
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'planned-model-fixture-'));
  directories.push(dir);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=ci@localhost',
        '-c',
        'user.name=CI',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      },
    ).trim();
  const callerRepo = join(dir, 'caller.git');
  git('init', '-q');
  git('init', '-q', '--bare', callerRepo);
  writeFileSync(join(dir, 'fixture.jar'), 'selected tool');
  const commit = (parent: string | undefined, files: Files) => {
    if (parent !== undefined) git('checkout', '-q', '--detach', parent);
    for (const [name, text] of Object.entries(files)) {
      const path = join(dir, name);
      mkdirSync(dirname(path), { recursive: true });
      if (text === null) rmSync(path);
      else writeFileSync(path, text);
    }
    git('add', '--all', 'formal', 'code');
    git('commit', '-qm', 'change', '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  const run = ({
    base,
    head,
    plan = everyModel,
  }: {
    readonly base: string;
    readonly head: string;
    readonly plan?: typeof everyModel;
  }) => {
    const file = join(dir, 'plan.json');
    writeFileSync(file, JSON.stringify({ version: 2, base, head, ...plan }));
    return spawnSync(
      process.execPath,
      [resolve('scripts/ci/run-planned-models.ts'), base, head, file],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          GIT_DIR: callerRepo,
          REVIEW_FIXTURE_LABEL: 'model runner',
          STENDAR_TLA2TOOLS_JAR: join(dir, 'fixture.jar'),
        },
      },
    );
  };
  return { commit, run, start: commit(undefined, approved) };
}

const wideLink = { ...link, configurations: [...link.configurations, 'link-wide'] };
const added: Files = {
  ...registered(wideLink, gate),
  [cfg('link-wide')]: 'SPECIFICATION Spec\n',
};
const withGate = (change: Partial<Registration>) => registered(link, { ...gate, ...change });
const { commit, run, start } = fixture();

describe('the protected model check', () => {
  it('runs every configuration and replay of the proposed change with the protected drivers', () => {
    const head = commit(start, {
      ...added,
      'formal/Link.tla': 'new link model',
      'formal/conformance/gate.jsonl': 'new cases',
      'formal/check.ts': 'throw new Error("proposed driver executed");',
      'formal/conformance/generate.ts': 'throw new Error("proposed driver executed");',
      'formal/conformance/boundaries.ts': 'throw new Error("proposed driver executed");',
    });
    const { status, stdout, stderr } = run({ base: start, head });
    expect(status, stderr).toBe(0);
    expect(stdout.trim().split('\n')).toEqual([
      'checked link of new link model',
      'checked repro-link-open of new link model',
      'checked link-wide of new link model',
      'checked gate of CONSTANTS Cars, Lanes',
      'checked repro-gate-open of CONSTANTS Cars, Lanes',
      'replayed gate from new cases',
      'Passed protected model checks for Link.tla, Gate.tla',
    ]);
  });

  it('runs a model that the change registers for the first time, with its replay', () => {
    const head = commit(start, {
      ...registered(link, gate, {
        model: 'formal/Bridge.tla',
        paths: [],
        configurations: ['bridge'],
        violations: {},
        replays: [
          {
            configuration: 'bridge',
            cases: 'formal/conformance/bridge.jsonl',
            keep: 'boundaries',
            test: 'code/bridge.test.ts',
          },
        ],
      }),
      'formal/Bridge.tla': 'bridge model',
      [cfg('bridge')]: 'SPECIFICATION Spec\n',
      'formal/conformance/bridge.jsonl': 'bridge cases',
      'code/bridge.test.ts': 'replay',
    });
    const { stdout, stderr } = run({ base: start, head });
    expect(stdout, stderr).toContain('checked bridge of bridge model');
    expect(stdout).toContain('replayed bridge from bridge cases');
  });

  it('fails when the protected driver rejects a proposed configuration', () => {
    const result = run({
      base: start,
      head: commit(start, { ...added, [cfg('link-wide')]: 'INVARIANT reject' }),
    });
    expect(result.stderr).toContain('rejected configuration link-wide');
    expect(result.status).not.toBe(0);
  });

  it.each([
    { checks: [], models: ['Link.tla'] },
    { checks: ['model:Gate.tla'], models: ['Gate.tla'] },
    { checks: ['model:Link.tla', 'model-conformance'], models: ['Link.tla'] },
  ])('rejects a plan whose checks $checks disagree with its models $models', (plan) => {
    const result = run({ base: start, head: commit(start, { 'code/other.ts': '' }), plan });
    expect(result.stderr).toContain('The protected plan and model obligations disagree');
    expect(result.status).not.toBe(0);
  });

  it('rejects an internally consistent plan that omits the changed specification', () => {
    const result = run({
      base: start,
      head: commit(start, { 'code/link.ts': 'changed' }),
      plan: { checks: ['model:Gate.tla', 'model-conformance'], models: ['Gate.tla'] },
    });
    expect(result.stderr).toContain('Missing required model: Link.tla');
    expect(result.status).not.toBe(0);
  });

  it('accepts a proposed counterexample only for its declared invariant', () => {
    const propose = (violations: Readonly<Record<string, string>>) =>
      run({
        base: start,
        head: commit(start, {
          ...registered(
            {
              ...link,
              configurations: [...link.configurations, 'repro-link-new'],
              violations: { ...link.violations, ...violations },
            },
            gate,
          ),
          [cfg('repro-link-new')]: 'INVARIANT NoEcho',
        }),
      });
    expect(propose({}).stderr).toContain('Missing expected violation for repro-link-new');
    expect(propose({ 'repro-link-new': 'NoStranger' }).stderr).toContain(
      'wrong expected violation',
    );
    const expected = propose({ 'repro-link-new': 'NoEcho' });
    expect(expected.status, expected.stderr).toBe(0);
  });
});

const weakened: readonly (readonly [string, Files, string])[] = [
  [
    'takes an invariant out of a setting',
    { [cfg('gate')]: gateSettings.replace('  NeverOpen\n', '') },
    'formal/configs/gate.cfg no longer sets INVARIANT NeverOpen',
  ],
  [
    'hides an invariant in a comment',
    { [cfg('gate')]: gateSettings.replace('  NeverOpen\n', '(*\n  NeverOpen\n*)\n') },
    'formal/configs/gate.cfg holds "(", which no setting needs',
  ],
  [
    'ends a comment with a carriage return',
    { [cfg('gate')]: `${gateSettings}\\* note\rCONSTANT Cars = 2\n` },
    'formal/configs/gate.cfg holds "\\\\", which no setting needs',
  ],
  [
    'makes TLC stop reading before an invariant',
    { [cfg('gate')]: gateSettings.replace('  NeverOpen', '  ; NeverOpen') },
    'formal/configs/gate.cfg holds ";", which no setting needs',
  ],
  [
    'turns an invariant into a type',
    { [cfg('gate')]: gateSettings.replace('  NeverOpen', '  TYPE NeverOpen') },
    'formal/configs/gate.cfg no longer sets INVARIANT NeverOpen',
  ],
  [
    'replaces what an invariant means',
    { [cfg('gate')]: `${gateSettings}CONSTANT NeverOpen <- TypeOK\n` },
    'formal/configs/gate.cfg replaces NeverOpen, which the model defines',
  ],
  [
    'sets a constant without a value',
    { [cfg('gate')]: `${gateSettings}CONSTANT Lanes = {1\n` },
    'formal/configs/gate.cfg gives Lanes no single value',
  ],
  [
    'moves an invariant under another heading',
    { [cfg('gate')]: gateSettings.replace('  NeverOpen\n', 'ALIAS\n  NeverOpen\n') },
    'formal/configs/gate.cfg no longer sets INVARIANT NeverOpen',
  ],
  [
    'changes a bound',
    { [cfg('gate')]: gateSettings.replace('Cars = 3', 'Cars = 2') },
    'formal/configs/gate.cfg no longer sets CONSTANT Cars = 3',
  ],
  [
    'overrides a bound on a later line',
    { [cfg('gate')]: `${gateSettings}CONSTANT Cars = 2\n` },
    'formal/configs/gate.cfg no longer sets CONSTANT Cars = 3',
  ],
  ...[
    'CONSTRAINT FewCars',
    'ACTION_CONSTRAINT OnlyStops',
    'VIEW CarsAlone',
    'SYMMETRY SameCars',
    'INIT Parked',
    'TYPE_CONSTRAINT Parked',
  ].map((line): readonly [string, Files, string] => [
    `adds ${line}`,
    { [cfg('gate')]: `${gateSettings}${line}\n` },
    `formal/configs/gate.cfg adds ${line}, which can hide a broken rule`,
  ]),
  [
    'removes a setting',
    {
      ...withGate({ configurations: ['repro-gate-open'], replays: [] }),
      [cfg('gate')]: null,
    },
    'Removed the registered configuration gate of formal/Gate.tla',
  ],
  [
    'changes an expected violation',
    withGate({ violations: { 'repro-gate-open': 'TypeOK' } }),
    'Changed protected expectation for repro-gate-open',
  ],
  ['removes a model', registered(link), 'Removed the registered model formal/Gate.tla'],
  ['removes a replay', withGate({ replays: [] }), 'Removed the replay gate of formal/Gate.tla'],
  [
    'points a replay at another file',
    withGate({ replays: [{ ...gateReplay, cases: 'formal/conformance/other.jsonl' }] }),
    'Moved the cases of the replay gate of formal/Gate.tla',
  ],
  [
    'keeps fewer cases for a replay',
    withGate({ replays: [{ ...gateReplay, keep: 'boundaries' }] }),
    'Keeps fewer cases for the replay gate of formal/Gate.tla',
  ],
  [
    'stops holding a counterexample',
    withGate({ replays: [{ ...gateReplay, counterexamples: [] }] }),
    'No replay holds the counterexample of repro-gate-open',
  ],
  [
    'leaves a setting out of the registry',
    { [cfg('gate-extra')]: gateSettings },
    'Unregistered model configuration: "formal/configs/gate-extra.cfg"',
  ],
  [
    'removes the test of a replay',
    { 'code/gate.test.ts': null },
    'Missing regular model input: code/gate.test.ts',
  ],
  [
    'names a replay test that does not exist',
    withGate({ replays: [{ ...gateReplay, test: 'code/missing.test.ts' }] }),
    'Missing regular model input: code/missing.test.ts',
  ],
];

const earlier = [{ configuration: 'gate-old', reason: 'no longer built' }];
const addedLater = { ...added, ...registered(wideLink, { ...gate, retired: earlier }) };
const afterRetirement = commit(start, withGate({ retired: earlier }));

describe.each([
  { when: 'main has not moved', from: start, base: start },
  { when: 'main has moved on', from: start, base: commit(start, added) },
])('a proposed change when $when', ({ from, base }) => {
  const propose = (change: Files) => run({ base, head: commit(from, change) });

  it('passes when it takes nothing away', () => {
    const { status, stdout, stderr } = propose({
      'formal/conformance/gate.jsonl': 'new cases',
      [cfg('gate')]:
        `${gateSettings.replace('  TypeOK\n', '  TypeOK\n  NoQueue\n')}CONSTANT Lanes = {1, 2}\n`,
    });
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('replayed gate from new cases');
    expect(stdout.includes('checked link-wide')).toBe(base !== from);
  });

  it.each(weakened)('is refused when it %s', (_name, change, refusal) => {
    const { status, stderr } = propose(change);
    expect(stderr).toContain(refusal);
    expect(status).not.toBe(0);
  });

  it('passes when it retires a setting by name with its replacement, and says so', () => {
    const { status, stdout, stderr } = propose({
      ...withGate({
        configurations: ['gate-wide', 'repro-gate-open'],
        replays: [{ ...gateReplay, configuration: 'gate-wide' }],
        retired: [{ configuration: 'gate', replacedBy: 'gate-wide', reason: 'more cars' }],
      }),
      [cfg('gate')]: null,
      [cfg('gate-wide')]: gateSettings.replace('Cars = 3', 'Cars = 4'),
    });
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('Retires gate of Gate.tla, replaced by gate-wide: "more cars"');
    expect(stdout).toContain('checked gate-wide of CONSTANTS Cars, Lanes');
  });

  it('passes when it retires a setting whose rule no longer exists, with the reason', () => {
    const { status, stdout, stderr } = propose({
      ...withGate({
        configurations: ['gate'],
        violations: {},
        replays: [{ ...gateReplay, counterexamples: [] }],
        retired: [{ configuration: 'repro-gate-open', reason: 'gates stay open' }],
      }),
      [cfg('repro-gate-open')]: null,
    });
    expect(status, stderr).toBe(0);
    expect(stdout).toContain(
      'Retires repro-gate-open of Gate.tla, without a replacement: "gates stay open"',
    );
  });

  it.each([
    [{ configuration: 'gate' }, 'Invalid retired configuration for formal/Gate.tla'],
    [{ configuration: 'gate', reason: ' ' }, 'Invalid retired configuration for formal/Gate.tla'],
    [
      { configuration: 'gate', reason: 'more cars', replacedBy: 'gate-wide' },
      'gate-wide replaces gate but formal/Gate.tla does not register it',
    ],
  ])('is refused when it retires a setting as %o', (retirement, refusal) => {
    const { status, stderr } = propose({
      ...withGate({ configurations: [], violations: {}, replays: [], retired: [retirement] }),
      [cfg('gate')]: null,
      [cfg('repro-gate-open')]: null,
    });
    expect(stderr).toContain(refusal);
    expect(status).not.toBe(0);
  });
});

it('retires the replacement of a retired setting in its turn, and says that a replay goes with it', () => {
  const retired = [{ configuration: 'gate-old', replacedBy: 'gate', reason: 'more cars' }];
  const base = commit(start, withGate({ retired }));
  const head = commit(base, {
    ...withGate({
      configurations: ['gate-wide'],
      violations: {},
      replays: [],
      retired: [
        ...retired,
        { configuration: 'gate', replacedBy: 'gate-wide', reason: 'more lanes' },
        { configuration: 'repro-gate-open', reason: 'gates stay open' },
      ],
    }),
    [cfg('gate')]: null,
    [cfg('repro-gate-open')]: null,
    [cfg('gate-wide')]: gateSettings,
  });
  const { status, stdout, stderr } = run({ base, head });
  expect(status, stderr).toBe(0);
  expect(stdout).toContain(
    'Retires gate of Gate.tla, replaced by gate-wide, and its replay with it: "more lanes"',
  );
  expect(stdout).not.toContain('Retires gate-old');
});

const walk = {
  configuration: 'steps',
  cases: 'formal/conformance/steps.json',
  keep: 'covering-walks',
  test: 'code/gate.test.ts',
};
const steps = {
  model: 'formal/Steps.tla',
  paths: [],
  configurations: [],
  violations: {},
  replays: [walk],
};
const walkSettings = 'SPECIFICATION Spec\nCONSTANT Steps = 3\nCONSTRAINT Short\n';
const walked: Files = {
  ...registered(link, gate, steps),
  'formal/Steps.tla': 'CONSTANTS Steps, Rests',
  'formal/conformance/steps.cfg': walkSettings,
  'formal/conformance/steps.json': 'steps cases',
};

it('checks a new model whose only cases are a walk', () => {
  const { stdout, stderr } = run({ base: start, head: commit(start, walked) });
  expect(stdout, stderr).toContain('replayed steps from steps cases');
  const { 'formal/conformance/steps.json': _, ...withoutCases } = walked;
  const missing = run({ base: start, head: commit(start, withoutCases) });
  expect(missing.stderr).toContain('Missing regular model input: formal/conformance/steps.json');
});

describe('the setting of a registered walk', () => {
  const base = commit(start, walked);
  const plan = {
    checks: [...everyModel.checks.slice(0, 2), 'model:Steps.tla', 'model-conformance'],
    models: [...everyModel.models, 'Steps.tla'],
  };
  const propose = (files: Files) => run({ base, head: commit(base, files), plan });
  const setting = (text: string) =>
    propose({
      'formal/conformance/steps.cfg': text,
      'formal/conformance/steps.json': 'fewer cases',
    });

  it('may gain a rule and a value for a new constant', () => {
    const { status, stdout, stderr } = setting(
      `${walkSettings}CONSTANT Rests = 1\nINVARIANT TypeOK\n`,
    );
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('replayed steps from fewer cases');
  });

  it.each([
    [walkSettings.replace('Steps = 3', 'Steps = 2'), 'no longer sets CONSTANT Steps = 3'],
    [`${walkSettings}  Shorter\n`, 'adds CONSTRAINT Shorter, which can hide a broken rule'],
    [`${walkSettings}VIEW Steps\n`, 'adds VIEW Steps, which can hide a broken rule'],
    [`${walkSettings}\\* note\n`, 'holds "\\\\", which no setting needs'],
  ])('is refused as %j', (text, refusal) => {
    const { status, stderr } = setting(text);
    expect(stderr).toContain(`formal/conformance/steps.cfg ${refusal}`);
    expect(status).not.toBe(0);
  });

  it('may cover less under a new name, once the old one is retired', () => {
    const { status, stdout, stderr } = propose({
      ...registered(link, gate, {
        ...steps,
        replays: [{ ...walk, configuration: 'few-steps' }],
        retired: [{ configuration: 'steps', replacedBy: 'few-steps', reason: 'shorter walks' }],
      } as Registration),
      'formal/conformance/steps.cfg': null,
      'formal/conformance/few-steps.cfg': walkSettings.replace('Steps = 3', 'Steps = 2'),
    });
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('Retires steps of Steps.tla, replaced by few-steps: "shorter walks"');
    expect(stdout).toContain('replayed few-steps from steps cases');
  });
});

describe.each([
  { when: 'main has not moved', base: afterRetirement },
  { when: 'main has moved on', base: commit(afterRetirement, addedLater) },
])('a change after an earlier retirement when $when', ({ base }) => {
  const propose = (change: Partial<Registration>, files: Files = {}) =>
    run({ base, head: commit(afterRetirement, { ...withGate(change), ...files }) });

  it.each([[[]], [[{ configuration: 'gate-old', reason: 'another reason' }]]])(
    'is refused when it rewrites that retirement as %o',
    (retired) => {
      const { status, stderr } = propose({ retired });
      expect(stderr).toContain('Changed the retirement of gate-old from formal/Gate.tla');
      expect(status).not.toBe(0);
    },
  );

  it('is refused when it registers the retired name again', () => {
    const { status, stderr } = propose(
      { configurations: [...gate.configurations, 'gate-old'], retired: earlier },
      { [cfg('gate-old')]: 'SPECIFICATION Spec\n' },
    );
    expect(stderr).toContain('The retired configuration gate-old is registered again');
    expect(status).not.toBe(0);
  });
});
