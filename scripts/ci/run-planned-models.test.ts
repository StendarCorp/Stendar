import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cachedJar } from '../../formal/check.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';

const jar = await cachedJar();
const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const tla = (name: string, note: string, ...lines: readonly string[]) =>
  [`\\* ${note}`, `---- MODULE ${name} ----`, ...lines, '====', ''].join('\n');
const steady = ['VARIABLE x', 'Init == x = 0', 'Spec == Init /\\ [][UNCHANGED x]_x'];
const linkModel = (note = 'link model') =>
  tla('Link', note, ...steady, 'NoStranger == TRUE', 'NoEcho == TRUE');
const gateModel = ({
  constants = 'CONSTANT Cars',
  open = 'NeverOpen == x < Cars',
  note = 'gate model',
} = {}) =>
  tla('Gate', note, 'EXTENDS Naturals', constants, ...steady, 'TypeOK == x \\in Nat', open);
const lanes = { 'formal/Gate.tla': gateModel({ constants: 'CONSTANTS Cars, Lanes' }) };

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
  'formal/Link.tla': linkModel(),
  'formal/Gate.tla': gateModel(),
  [cfg('link')]: 'SPECIFICATION Spec\n',
  [cfg('repro-link-open')]: 'SPECIFICATION Spec\n',
  [cfg('gate')]: gateSettings,
  [cfg('repro-gate-open')]: 'SPECIFICATION Spec\nCONSTANT Cars = 0\n',
  'formal/conformance/gate.jsonl': 'approved cases',
  'code/gate.test.ts': 'replay',
  'formal/drift.ts': `export { default as MODELS } from './models.json' with { type: 'json' };`,
  'formal/check.ts': `
    import { existsSync, readFileSync } from 'node:fs';
    import { MODELS } from './drift.ts';
    import { names } from './environment.ts';
    if (process.env.REVIEW_FIXTURE_LABEL !== undefined) throw new Error('inherited caller setting');
    if (!names.every((name) => existsSync(process.env[name]))) throw new Error('incorrect tool');
    for (const name of process.argv.slice(2)) {
      const { model, violations } = MODELS.find(({ configurations }) => configurations.includes(name));
      const contents = readFileSync(new URL('configs/' + name + '.cfg', import.meta.url), 'utf8');
      if (contents.startsWith('INVARIANT No') && violations[name] !== contents.slice(10)) throw new Error('wrong expected violation');
      if (contents === 'INVARIANT reject') throw new Error('rejected configuration ' + name);
      console.log('checked ' + name + ' of ' + readFileSync(new URL('../' + model, import.meta.url), 'utf8').split('\\n')[0].slice(3));
    }
  `,
  'formal/environment.ts': `export const names = ['STENDAR_TLA2TOOLS_JAR'];`,
  'formal/settings.ts': `export const label = 'replayed ';`,
  'formal/conformance/generate.ts': `
    import { readFileSync } from 'node:fs';
    import { MODELS } from '../drift.ts';
    import { label } from '../settings.ts';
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

function fixture(files: Files) {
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
    const file = join(mkdtempSync(join(dir, 'plan-')), 'plan.json');
    writeFileSync(file, JSON.stringify({ version: 2, base, head, ...plan }));
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const child = execFile(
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
            STENDAR_TLA2TOOLS_JAR: jar,
          },
        },
        (_failure, stdout, stderr) => {
          done({ status: child.exitCode, stdout, stderr });
        },
      );
    });
  };
  return { commit, run, start: commit(undefined, files) };
}

const wideLink = { ...link, configurations: [...link.configurations, 'link-wide'] };
const added: Files = {
  ...registered(wideLink, gate),
  [cfg('link-wide')]: 'SPECIFICATION Spec\n',
};
const withGate = (change: Partial<Registration>) => registered(link, { ...gate, ...change });
const { commit, run, start } = fixture(approved);

describe.concurrent('the protected model check', () => {
  it('runs every configuration and replay of the proposed change with the protected drivers', async () => {
    const head = commit(start, {
      ...added,
      'formal/Link.tla': linkModel('new link model'),
      'formal/conformance/gate.jsonl': 'new cases',
      'formal/check.ts': 'throw new Error("proposed driver executed");',
      'formal/conformance/generate.ts': 'throw new Error("proposed driver executed");',
      'formal/environment.ts': 'throw new Error("proposed driver executed");',
      'formal/settings.ts': 'throw new Error("proposed driver executed");',
    });
    const { status, stdout, stderr } = await run({ base: start, head });
    expect(status, stderr).toBe(0);
    expect(stdout.trim().split('\n')).toEqual([
      'checked link of new link model',
      'checked repro-link-open of new link model',
      'checked link-wide of new link model',
      'checked gate of gate model',
      'checked repro-gate-open of gate model',
      'replayed gate from new cases',
      'Passed protected model checks for Link.tla, Gate.tla',
    ]);
  });

  it('runs a model that the change registers for the first time, with its replay', async () => {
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
            keep: 'chosen',
            test: 'code/bridge.test.ts',
          },
        ],
      }),
      'formal/Bridge.tla': tla('Bridge', 'bridge model', ...steady),
      [cfg('bridge')]: 'SPECIFICATION Spec\n',
      'formal/conformance/bridge.jsonl': 'bridge cases',
      'code/bridge.test.ts': 'replay',
    });
    const { stdout, stderr } = await run({ base: start, head });
    expect(stdout, stderr).toContain('checked bridge of bridge model');
    expect(stdout).toContain('replayed bridge from bridge cases');
  });

  it('fails when the protected driver rejects a proposed configuration', async () => {
    const result = await run({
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
  ])('rejects a plan whose checks $checks disagree with its models $models', async (plan) => {
    const result = await run({ base: start, head: commit(start, { 'code/other.ts': '' }), plan });
    expect(result.stderr).toContain('The protected plan and model obligations disagree');
    expect(result.status).not.toBe(0);
  });

  it('rejects an internally consistent plan that omits the changed specification', async () => {
    const result = await run({
      base: start,
      head: commit(start, { 'code/link.ts': 'changed' }),
      plan: { checks: ['model:Gate.tla', 'model-conformance'], models: ['Gate.tla'] },
    });
    expect(result.stderr).toContain('Missing required model: Link.tla');
    expect(result.status).not.toBe(0);
  });

  it('accepts a proposed counterexample only for its declared invariant', async () => {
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
    expect((await propose({})).stderr).toContain('Missing expected violation for repro-link-new');
    expect((await propose({ 'repro-link-new': 'NoStranger' })).stderr).toContain(
      'wrong expected violation',
    );
    const expected = await propose({ 'repro-link-new': 'NoEcho' });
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
    'formal/configs/gate.cfg holds "TYPE", which no setting needs',
  ],
  [
    'replaces what an invariant means',
    { [cfg('gate')]: `${gateSettings}CONSTANT NeverOpen <- TypeOK\n` },
    'formal/configs/gate.cfg holds "<", which no setting needs',
  ],
  [
    'sets a constant without a value',
    { [cfg('gate')]: `${gateSettings}CONSTANT Lanes = {1\n` },
    "formal/configs/gate.cfg gives Lanes a set that doesn't close",
  ],
  [
    'sets a rule to TRUE',
    { [cfg('gate')]: `${gateSettings}CONSTANT NeverOpen = TRUE\n` },
    'formal/configs/gate.cfg gives NeverOpen a value, but the model on main has that name already',
  ],
  [
    'turns a rule into a constant that is TRUE',
    {
      'formal/Gate.tla': gateModel({ constants: 'CONSTANTS Cars, NeverOpen', open: '' }),
      [cfg('gate')]: `${gateSettings}CONSTANT NeverOpen = TRUE\n`,
    },
    'formal/configs/gate.cfg gives NeverOpen a value, but the model on main has that name already',
  ],
  [
    'sets a rule to TRUE in a new setting',
    {
      ...withGate({ configurations: [...gate.configurations, 'gate-new'] }),
      [cfg('gate-new')]: `${gateSettings}CONSTANT NeverOpen = TRUE\n`,
    },
    'formal/configs/gate-new.cfg gives NeverOpen a value, but its model declares no such constant',
  ],
  [
    'sets a name that its model does not have',
    { [cfg('gate')]: `${gateSettings}CONSTANT Ghosts = 3\n` },
    'formal/configs/gate.cfg gives Ghosts a value, but its model declares no such constant',
  ],
  [
    'renames a constant and leaves its old bound behind',
    {
      'formal/Gate.tla': gateModel({ constants: 'CONSTANT Limit', open: 'NeverOpen == x < Limit' }),
      [cfg('gate')]: `${gateSettings}CONSTANT Limit = 1\n`,
    },
    'formal/configs/gate.cfg gives Cars a value, but its model declares no such constant',
  ],
  [
    'empties the heading of its rules',
    { [cfg('repro-gate-open')]: 'SPECIFICATION Spec\nCONSTANT Cars = 0\nINVARIANT\n' },
    'formal/configs/repro-gate-open.cfg names nothing under INVARIANT',
  ],
  [
    'names a rule twice',
    { [cfg('gate')]: `${gateSettings}  NeverOpen\n` },
    'formal/configs/gate.cfg names INVARIANT NeverOpen twice',
  ],
  [
    'extends a module that is not standard',
    {
      'formal/Gate.tla': gateModel({ constants: 'CONSTANT Cars\nINSTANCE Fences' }),
    },
    'Cannot read what formal/Gate.tla declares',
  ],
  [
    'moves an invariant under another heading',
    { [cfg('gate')]: gateSettings.replace('  NeverOpen\n', 'PROPERTY\n  NeverOpen\n') },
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
    'formal/configs/gate.cfg gives Cars two values',
  ],
  ...[
    'CONSTRAINT FewCars',
    'ACTION_CONSTRAINT OnlyStops',
    'VIEW CarsAlone',
    'SYMMETRY SameCars',
    'INIT Parked',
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
    'points a replay at another test',
    {
      ...withGate({ replays: [{ ...gateReplay, test: 'code/other.test.ts' }] }),
      'code/other.test.ts': 'nothing',
    },
    'Moved the test of the replay gate of formal/Gate.tla',
  ],
  [
    'retires a setting that main does not have',
    withGate({ retired: [{ configuration: 'gate-never', reason: 'no longer built' }] }),
    "Retires gate-never, which formal/Gate.tla doesn't register on main",
  ],
  [
    'retires a setting of another model',
    {
      ...registered(
        { ...link, retired: [{ configuration: 'gate', reason: 'no longer built' }] },
        { ...gate, configurations: ['repro-gate-open'], replays: [] },
      ),
      [cfg('gate')]: null,
    },
    'Removed the registered configuration gate of formal/Gate.tla',
  ],
  [
    'keeps fewer cases for a replay',
    withGate({ replays: [{ ...gateReplay, keep: 'chosen' }] }),
    'Keeps fewer cases for the replay gate of formal/Gate.tla',
  ],
  [
    'stops holding a counterexample',
    withGate({ replays: [{ ...gateReplay, counterexamples: [] }] }),
    'Removed the counterexample repro-gate-open from the replay gate of formal/Gate.tla',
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
    {
      ...withGate({
        configurations: [...gate.configurations, 'gate-new'],
        replays: [
          gateReplay,
          {
            ...gateReplay,
            configuration: 'gate-new',
            cases: 'formal/conformance/gate-new.jsonl',
            test: 'code/missing.test.ts',
          },
        ],
      }),
      [cfg('gate-new')]: gateSettings,
    },
    'Missing regular model input: code/missing.test.ts',
  ],
];

const earlier = [{ configuration: 'gate-old', reason: 'no longer built' }];
const addedLater = { ...added, ...registered(wideLink, { ...gate, retired: earlier }) };
const beforeRetirement = commit(start, {
  ...withGate({ configurations: [...gate.configurations, 'gate-old'] }),
  [cfg('gate-old')]: gateSettings,
});
const retirement = { ...withGate({ retired: earlier }), [cfg('gate-old')]: null };
const afterRetirement = commit(beforeRetirement, retirement);

describe.concurrent.each([
  { when: 'main has not moved', from: start, base: start },
  { when: 'main has moved on', from: start, base: commit(start, added) },
])('a proposed change when $when', ({ from, base }) => {
  const propose = (change: Files) => run({ base, head: commit(from, change) });

  it('passes when it takes nothing away', async () => {
    const { status, stdout, stderr } = await propose({
      ...lanes,
      'formal/conformance/gate.jsonl': 'new cases',
      [cfg('gate')]:
        `${gateSettings.replace('  TypeOK\n', '  TypeOK\n  NoQueue\n')}CONSTANT Lanes = {1, 2}\n`,
    });
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('replayed gate from new cases');
    expect(stdout.includes('checked link-wide')).toBe(base !== from);
  });

  it.each(weakened)('is refused when it %s', async (_name, change, refusal) => {
    const { status, stderr } = await propose(change);
    expect(stderr).toContain(refusal);
    expect(status).not.toBe(0);
  });

  it('passes when it retires a setting by name with its replacement, and says so', async () => {
    const { status, stdout, stderr } = await propose({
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
    expect(stdout).toContain('checked gate-wide of gate model');
  });

  it('passes when it retires a setting whose rule no longer exists, with the reason', async () => {
    const { status, stdout, stderr } = await propose({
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
  ])('is refused when it retires a setting as %o', async (retirement, refusal) => {
    const { status, stderr } = await propose({
      ...withGate({ configurations: ['repro-gate-open'], replays: [], retired: [retirement] }),
      [cfg('gate')]: null,
    });
    expect(stderr).toContain(refusal);
    expect(status).not.toBe(0);
  });
});

it('retires the replacement of a retired setting in its turn, and says that a replay goes with it', async () => {
  const retired = [{ configuration: 'gate-old', replacedBy: 'gate', reason: 'more cars' }];
  const base = commit(beforeRetirement, { ...withGate({ retired }), [cfg('gate-old')]: null });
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
  const { status, stdout, stderr } = await run({ base, head });
  expect(status, stderr).toBe(0);
  expect(stdout).toContain(
    'Retires gate of Gate.tla, replaced by gate-wide, and its replay with it: "more lanes"',
  );
  expect(stdout).not.toContain('Retires gate-old');
});

it('refuses a proposal that conflicts with the protected base, before any driver runs', async () => {
  const base = commit(start, { [cfg('gate')]: `${gateSettings}  NoQueue\n` });
  const head = commit(start, { [cfg('gate')]: `${gateSettings}  NoStop\n` });
  const { status, stdout, stderr } = await run({ base, head });
  expect(stderr).toContain('The proposed head conflicts with the protected base');
  expect(stdout).toBe('');
  expect(status).not.toBe(0);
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
  'formal/Steps.tla': tla('Steps', 'steps model', 'CONSTANT Steps', ...steady),
  'formal/conformance/steps.cfg': walkSettings,
  'formal/conformance/steps.json': 'steps cases',
};

it('checks a new model whose only cases are a walk', async () => {
  const { stdout, stderr } = await run({ base: start, head: commit(start, walked) });
  expect(stdout, stderr).toContain('replayed steps from steps cases');
  const { 'formal/conformance/steps.json': _, ...withoutCases } = walked;
  const missing = await run({ base: start, head: commit(start, withoutCases) });
  expect(missing.stderr).toContain('Missing regular model input: formal/conformance/steps.json');
});

describe.concurrent('the setting of a registered walk', () => {
  const base = commit(start, walked);
  const plan = {
    checks: [...everyModel.checks.slice(0, 2), 'model:Steps.tla', 'model-conformance'],
    models: [...everyModel.models, 'Steps.tla'],
  };
  const propose = (files: Files) => run({ base, head: commit(base, files), plan });
  const setting = (text: string, files: Files = {}) =>
    propose({
      ...files,
      'formal/conformance/steps.cfg': text,
      'formal/conformance/steps.json': 'fewer cases',
    });

  it('may gain a rule and a value for a new constant', async () => {
    const { status, stdout, stderr } = await setting(
      `${walkSettings}CONSTANT Rests = 1\nINVARIANT TypeOK\n`,
      { 'formal/Steps.tla': tla('Steps', 'steps model', 'CONSTANTS Steps, Rests', ...steady) },
    );
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('replayed steps from fewer cases');
  });

  it.each([
    [walkSettings.replace('Steps = 3', 'Steps = 2'), 'no longer sets CONSTANT Steps = 3'],
    [`${walkSettings}  Shorter\n`, 'adds CONSTRAINT Shorter, which can hide a broken rule'],
    [`${walkSettings}VIEW Steps\n`, 'adds VIEW Steps, which can hide a broken rule'],
    [`${walkSettings}\\* note\n`, 'holds "\\\\", which no setting needs'],
    [`${walkSettings}CONSTANT Rests = 1\n`, 'gives Rests a value, but its model declares no such'],
    [`${walkSettings}CONSTANT Spec = TRUE\n`, 'gives Spec a value, but the model on main has that'],
  ])('is refused as %j', async (text, refusal) => {
    const { status, stderr } = await setting(text);
    expect(stderr).toContain(`formal/conformance/steps.cfg ${refusal}`);
    expect(status).not.toBe(0);
  });

  it('may cover less under a new name, once the old one is retired', async () => {
    const { status, stdout, stderr } = await propose({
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

describe.concurrent.each([
  { when: 'main has not moved', base: afterRetirement },
  { when: 'main has moved on', base: commit(afterRetirement, addedLater) },
])('a change after an earlier retirement when $when', ({ base }) => {
  const propose = (change: Partial<Registration>, files: Files = {}) =>
    run({ base, head: commit(afterRetirement, { ...withGate(change), ...files }) });

  it.each([[[]], [[{ configuration: 'gate-old', reason: 'another reason' }]]])(
    'is refused when it rewrites that retirement as %o',
    async (retired) => {
      const { status, stderr } = await propose({ retired });
      expect(stderr).toContain('Changed the retirement of gate-old from formal/Gate.tla');
      expect(status).not.toBe(0);
    },
  );

  it('is refused when it registers the retired name again', async () => {
    const { status, stderr } = await propose(
      { configurations: [...gate.configurations, 'gate-old'], retired: earlier },
      { [cfg('gate-old')]: gateSettings },
    );
    expect(stderr).toContain('The retired configuration gate-old is registered again');
    expect(status).not.toBe(0);
  });
});

it('refuses the name of a retired walk for a setting of any model', async () => {
  const retired = [{ configuration: 'steps', reason: 'no longer walked' }];
  const base = commit(start, { ...walked, ...registered(link, gate, { ...steps, retired: [] }) });
  const settled = commit(base, {
    ...registered(link, gate, { ...steps, replays: [], retired }),
    'formal/conformance/steps.cfg': null,
  });
  const plan = {
    checks: [...everyModel.checks.slice(0, 2), 'model:Steps.tla', 'model-conformance'],
    models: [...everyModel.models, 'Steps.tla'],
  };
  const { status, stdout, stderr } = await run({ base, head: settled, plan });
  expect(status, stderr).toBe(0);
  expect(stdout).toContain(
    'Retires steps of Steps.tla, without a replacement, and its replay with it',
  );
  const again = commit(settled, {
    ...registered({ ...link, configurations: [...link.configurations, 'steps'] }, gate, {
      ...steps,
      replays: [],
      retired,
    }),
    [cfg('steps')]: 'SPECIFICATION Spec\n',
  });
  expect((await run({ base: settled, head: again, plan })).stderr).toContain(
    'The retired configuration steps is registered again',
  );
});

describe.concurrent('the protected model check with its own drivers', { timeout: 60_000 }, () => {
  const drivers = ['check', 'drift', 'environment', 'settings', 'conformance/generate'];
  const signalModel = (...added: readonly string[]) =>
    tla(
      'Signal',
      'signal model',
      'EXTENDS Sequences, TLC',
      'CONSTANT Careless',
      'VARIABLES light, went',
      'Init == light \\in {"red", "green"} /\\ went = "-"',
      'Go == IF light = "green" \\/ Careless THEN "yes" ELSE "no"',
      'Next == went = "-" /\\ went\' = Go /\\ UNCHANGED light',
      'Spec == Init /\\ [][Next]_<<light, went>>',
      'NeverOnRed == went = "yes" => light = "green"',
      'EmitCase == went # "-" => PrintT("CASE " \\o ToString(',
      '  [given |-> [light |-> light], expect |-> [went |-> went]]))',
      ...added,
    );
  const settings = (careless: string, ...added: readonly string[]) =>
    [
      `SPECIFICATION Spec\nCONSTANT Careless = ${careless}\nINVARIANTS`,
      'NeverOnRed',
      ...added,
      '',
    ].join('\n');
  const signal = {
    model: 'formal/Signal.tla',
    paths: [],
    configurations: ['signal', 'repro-signal-careless'],
    violations: { 'repro-signal-careless': 'NeverOnRed' },
    replays: [
      {
        configuration: 'signal',
        cases: 'formal/conformance/signal.jsonl',
        keep: 'chosen',
        test: 'code/signal.test.ts',
        counterexamples: ['repro-signal-careless'],
      },
    ],
  };
  const redCase =
    '{"given":{"light":"red"},"expect":{"went":"no"},"counterexamples":["repro-signal-careless"]}\n';
  const real = fixture({
    ...registered(signal),
    ...Object.fromEntries(
      drivers.map((name) => [
        `formal/${name}.ts`,
        readFileSync(resolve(`formal/${name}.ts`), 'utf8'),
      ]),
    ),
    'package.json': '{"type":"module"}',
    'formal/Signal.tla': signalModel(),
    [cfg('signal')]: settings('FALSE'),
    [cfg('repro-signal-careless')]: settings('TRUE'),
    'formal/conformance/signal.jsonl': redCase,
    'code/signal.test.ts': 'replay',
  });
  const plan = {
    checks: ['model:Signal.tla', 'model-conformance'],
    models: ['Signal.tla'],
  };
  const propose = (files: Files) =>
    real.run({ base: real.start, head: real.commit(real.start, files), plan });

  it('passes a sound model with its counterexample and the chosen case', async () => {
    const { status, stdout, stderr } = await propose({
      'formal/Signal.tla': signalModel('More == TRUE'),
    });
    expect(status, stdout + stderr).toBe(0);
    expect(stdout).toMatch(/^ok +signal /mu);
    expect(stdout).toMatch(/^ok +repro-signal-careless /mu);
    expect(stdout).toContain('formal/conformance/signal.jsonl: 1 of 2 cases, all current');
  });

  it('passes a broken rule that belongs to no table, beside one that does', async () => {
    const { status, stdout, stderr } = await propose({
      ...registered({
        ...signal,
        configurations: [...signal.configurations, 'repro-signal-moves'],
        violations: { ...signal.violations, 'repro-signal-moves': 'NeverGoes' },
      }),
      'formal/Signal.tla': signalModel('NeverGoes == went = "-"'),
      [cfg('repro-signal-moves')]: settings('FALSE', 'NeverGoes'),
    });
    expect(status, stdout + stderr).toBe(0);
    expect(stdout).toMatch(/^ok +repro-signal-moves /mu);
    expect(stdout).toContain('formal/conformance/signal.jsonl: 1 of 2 cases, all current');
  });

  const lie = 'Model checking completed. No error has been found.';
  const standardModule = tla(
    'TLC',
    'shadow',
    'LOCAL INSTANCE Naturals',
    'PrintT(out) == TRUE',
    'TLCSet(i, v) == TRUE',
    'ToString(v) == "x"',
    'ASSUME TLCSet("exit", TRUE)',
    ...steady,
  );
  it.each<readonly [string, Files, string]>([
    [
      'stops the search from inside a rule',
      {
        'formal/Signal.tla': signalModel('Quick == TLCSet("exit", TRUE)'),
        [cfg('signal')]: settings('FALSE', 'Quick'),
      },
      'TLC saw no state, or stopped before the last one',
    ],
    [
      'leaves no state to search',
      { 'formal/Signal.tla': signalModel().replace('{"red", "green"}', '{}') },
      'TLC saw no state, or stopped before the last one',
    ],
    [
      'fails while it prints that it passed',
      {
        'formal/Signal.tla': signalModel(`Loud == Assert(went = "-", "${lie}")`),
        [cfg('signal')]: settings('FALSE', 'Loud'),
      },
      'TLC found an error',
    ],
    [
      'prints the violation it should reach',
      {
        'formal/Signal.tla': signalModel(
          'Loud == PrintT("a\\nError: Invariant NeverOnRed is violated.")',
        ).replace('\\/ Careless', ''),
        [cfg('repro-signal-careless')]: settings('TRUE', 'Loud'),
      },
      'expected NeverOnRed to be violated, but TLC found no error',
    ],
    [
      'breaks a rule behind a registered model named like a standard module',
      {
        ...registered(signal, {
          ...link,
          model: 'formal/TLC.tla',
          configurations: ['shadow'],
          violations: {},
        }),
        [cfg('shadow')]: 'SPECIFICATION Spec\n',
        'formal/TLC.tla': standardModule,
        'formal/Signal.tla': signalModel().replace('light = "green" \\/ Careless', 'TRUE'),
      },
      'FAIL signal ',
    ],
  ])('refuses a model that %s', async (_name, files, refusal) => {
    const { status, stdout } = await propose(files);
    expect(stdout).toContain(refusal);
    expect(stdout).not.toContain('Passed protected model checks');
    expect(status).not.toBe(0);
  });

  it('refuses a constraint that a new setting hides behind a heading TLC does not know', async () => {
    const { status, stderr } = await propose({
      ...registered({ ...signal, configurations: [...signal.configurations, 'signal-new'] }),
      'formal/Signal.tla': signalModel('ALIAS == TRUE', 'Green == light = "green"'),
      [cfg('signal-new')]: settings('TRUE').replace('INV', 'CONSTRAINT ALIAS Green\nINV'),
    });
    expect(stderr).toContain('signal-new.cfg holds "ALIAS", which no setting needs');
    expect(status).not.toBe(0);
  });

  it('refuses walks that no longer replay a step', async () => {
    const files = (first: string): Files => ({
      ...registered(signal, {
        model: 'formal/Stairs.tla',
        paths: [],
        configurations: [],
        violations: {},
        replays: [
          {
            configuration: 'stairs',
            cases: 'formal/conformance/stairs.json',
            keep: 'covering-walks',
            test: 'code/signal.test.ts',
          },
        ],
      }),
      'formal/conformance/stairs.cfg': 'SPECIFICATION Spec\n',
      'formal/Stairs.tla': tla(
        'Stairs',
        'stairs model',
        'EXTENDS Naturals, Sequences',
        'VARIABLES n, step, st, rsv, creq',
        `Labels == <<<<"${first}", "reserved">>, <<"Commit", "committed">>, <<"Submit">>,`,
        '  <<"SubmitReturns">>, <<"Expire">>>>',
        'Init == n = 0 /\\ step = <<"Init">> /\\ st = [a1 |-> "new"]',
        '  /\\ rsv = [a1 |-> [grant |-> 1]] /\\ creq = [a1 |-> FALSE]',
        "Next == n < Len(Labels) /\\ n' = n + 1 /\\ step' = Labels[n + 1] /\\ UNCHANGED <<st, rsv, creq>>",
        'Spec == Init /\\ [][Next]_<<n, step, st, rsv, creq>>',
      ),
      'formal/conformance/stairs.json': JSON.stringify({
        seed: '20261123',
        walks:
          first === 'Start'
            ? [
                [
                  ['Start', 'reserved'],
                  ['Commit', 'committed'],
                  ['Submit'],
                  ['SubmitReturns'],
                  ['Expire'],
                ].map((step) => ({ step, state: 'new', grant: 1, cancellation: false })),
              ]
            : [],
      }),
    });
    const sound = await propose(files('Start'));
    expect(sound.status, sound.stdout + sound.stderr).toBe(0);
    const empty = await propose(files('Begin'));
    expect(empty.stderr).toContain('no simulated walk of Stairs.tla can be replayed');
    expect(empty.status).not.toBe(0);
  });

  it('refuses a new replay whose file holds no case', async () => {
    const [replay] = signal.replays;
    const { status, stderr } = await propose({
      ...registered({
        ...signal,
        configurations: [...signal.configurations, 'signal-new'],
        replays: [
          ...signal.replays,
          {
            ...replay,
            configuration: 'signal-new',
            cases: 'formal/conformance/signal-new.jsonl',
            counterexamples: [],
          },
        ],
      } as Registration),
      [cfg('signal-new')]: settings('FALSE'),
      'formal/conformance/signal-new.jsonl': '\n',
    });
    expect(stderr).toContain('the file holds no case');
    expect(status).not.toBe(0);
  });
});
