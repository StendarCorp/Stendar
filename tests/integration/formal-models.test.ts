import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { problemWith, relevantSpecifications, specificationFor } from '../../formal/check.ts';
import { decodeModelRegistry, driftProblem, MODELS, touchedModels } from '../../formal/drift.ts';
import { cachedJar } from '../../formal/tools.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';

const root = resolve(import.meta.dirname, '..', '..');

const pathOf = (model: string): string => {
  const entry = MODELS.find((candidate) => candidate.model.endsWith(model));
  const path = entry?.paths[0];
  if (path === undefined) throw new Error(`no modelled path for ${model}`);
  return path;
};

describe('the formal models and the code each one describes', () => {
  it('accepts a newly registered counterexample only for the invariant TLC actually violates', async ({
    onTestFinished,
  }) => {
    const dir = mkdtempSync(resolve(tmpdir(), 'stendar-counterexample-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const name = 'repro-new-pairing';
    for (const file of readdirSync(resolve(root, 'formal')))
      if (file.endsWith('.ts') || file === 'Pairing.tla')
        copyFileSync(resolve(root, 'formal', file), resolve(dir, file));
    mkdirSync(resolve(dir, 'configs'));
    copyFileSync(
      resolve(root, 'formal/configs/repro-pairing-phone-count.cfg'),
      resolve(dir, 'configs', name + '.cfg'),
    );
    const jar = await cachedJar();
    const check = (property: string) => {
      const model = {
        model: 'formal/Pairing.tla',
        paths: [],
        configurations: [name],
        violations: { [name]: property },
        replays: [],
      };
      writeFileSync(resolve(dir, 'models.json'), JSON.stringify([model]));
      return spawnSync(process.execPath, ['check.ts', name], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, STENDAR_TLA2TOOLS_JAR: jar },
      });
    };
    const match = check('GuessesWithinAttempts');
    expect(match.status, match.stdout + match.stderr).toBe(0);
    const mismatch = check('TypeOK');
    expect(mismatch.status).toBe(1);
    expect(mismatch.stdout).toContain(
      'expected TypeOK to be violated, got: Error: Invariant GuessesWithinAttempts',
    );
  });

  it('runs every configuration in formal/configs against the one model that lists it', () => {
    const configurations = readdirSync(resolve(root, 'formal/configs'))
      .filter((file) => file.endsWith('.cfg'))
      .map((file) => file.slice(0, -'.cfg'.length));

    expect(MODELS.flatMap(({ configurations: listed }) => [...listed]).toSorted()).toEqual(
      configurations.toSorted(),
    );

    for (const { model, configurations: listed } of MODELS)
      for (const name of listed) expect(specificationFor(name)).toBe(model.slice('formal/'.length));
  });

  it('refuses a configuration that no model lists', () => {
    expect(() => specificationFor('repro-not-listed')).toThrow(
      'formal/configs/repro-not-listed.cfg belongs to no model in formal/models.json',
    );
  });

  it('checks the money model for a change to the worker, restart classification, reconciliation, model or replay', () => {
    expect(
      [
        'control/src/coordination/action-worker.ts',
        'control/src/coordination/restart-classification.ts',
        'control/src/coordination/reconciliation.ts',
        'formal/MoneyActions.tla',
        'formal/conformance/interrupted.json',
      ].map((path) => relevantSpecifications([path]).has('MoneyActions.tla')),
    ).toEqual([true, true, true, true, true]);
  });

  it('reports a change to the code of one model that leaves that model unchanged, even when another model changed', () => {
    const problem = driftProblem({
      changedPaths: [pathOf('Pairing.tla'), 'formal/MoneyActions.tla'],
      commitMessages: ['fix: a change'],
    });

    expect(problem).toContain(`This change touches modelled code but not formal/Pairing.tla:`);
    expect(problem).not.toContain('but not formal/MoneyActions.tla');
  });

  it('accepts a change to modelled code that changes its model, or that says why the model still holds', () => {
    expect([
      driftProblem({
        changedPaths: [pathOf('Pairing.tla'), 'formal/Pairing.tla'],
        commitMessages: ['fix: a change'],
      }),
      driftProblem({
        changedPaths: [pathOf('MoneyActions.tla')],
        commitMessages: ['fix: a change\n\nModel-Unchanged: renames a local variable'],
      }),
    ]).toEqual([null, null]);
  });

  it.each([
    'Model-Unchanged:\nCo-Authored-By: Signaller <signaller@localhost>',
    'Model-Unchanged: \t\r\n\r\nThe rest of the message',
    'Model-Unchanged:',
  ])('does not take %j for a reason why the model still holds', (trailer) => {
    const problem = driftProblem({
      changedPaths: [pathOf('MoneyActions.tla')],
      commitMessages: [`fix: a change\n\n${trailer}`],
    });
    expect(problem).toContain('This change touches modelled code but not formal/MoneyActions.tla:');
  });

  it.each(['check.ts', 'conformance/generate.ts'])(
    'has formal/%s check a model whose code main has renamed since the change was made',
    (driver) => {
      const dir = mkdtempSync(resolve(tmpdir(), 'stendar-renamed-code-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const git = (...args: string[]) => {
        const identity = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost'];
        const { status, stdout, stderr } = spawnSync(
          'git',
          [...identity, '-c', 'commit.gpgSign=false', ...args],
          {
            cwd: dir,
            encoding: 'utf8',
            env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
          },
        );
        expect(status, stderr).toBe(0);
        return stdout.trim();
      };
      const commit = (path: string, text: string) => {
        mkdirSync(dirname(resolve(dir, path)), { recursive: true });
        writeFileSync(resolve(dir, path), text);
        git('add', '--all');
        git('commit', '-qm', 'change');
        return git('rev-parse', 'HEAD');
      };
      const code = 'export const gauge = 1435;\nexport const sleepers = 1700;\n';
      git('init', '-q');
      const start = commit('src/former-name.ts', code);
      const head = commit('src/former-name.ts', code.replace('1700', '1800'));
      git('checkout', '-q', '--detach', start);
      git('rm', '-q', 'src/former-name.ts');
      const base = commit(pathOf('MoneyActions.tla'), code);
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [resolve(root, 'formal', driver), '--check', '--if-changed', base, head].filter(
          (argument) => driver !== 'check.ts' || argument !== '--check',
        ),
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...isolatedChildEnvironment(),
            PATH: process.env.PATH,
            STENDAR_TLA2TOOLS_JAR: resolve(dir, 'none.jar'),
          },
        },
      );
      expect(stdout).toBe('');
      expect(stderr).toContain('STENDAR_TLA2TOOLS_JAR names a missing file');
      expect(status).not.toBe(0);
    },
  );
});

describe('the judge of a TLC run', () => {
  const ended = 'Model checking completed. No error has been found.';
  const progress =
    'Progress(9) at 2026-12-26 02:00:00: 90 states generated (90 s/min), 40 distinct states found (40 ds/min), 7 states left on queue.';
  const counted = (found: string, left: string) =>
    `90 states generated, ${found} distinct states found, ${left} states left on queue.`;
  const judge = (...lines: readonly string[]) =>
    problemWith({ kind: 'pass' }, { status: 0, output: lines.join('\n') });

  it('accepts one summary that leaves nothing, whatever progress came before it', () => {
    expect(judge(progress, progress, ended, counted('1,040', '0'), 'Finished in 9s')).toBeNull();
  });

  it.each([
    ['no summary', [ended]],
    ['only progress', [progress, ended]],
    ['a summary with states left', [ended, counted('40', '7')]],
    ['a summary without a state', [ended, counted('0', '0')]],
    ['a count of zeros', [ended, counted('00', '0')]],
    ['a count of grouped zeros', [ended, counted('0,0', '0')]],
    ['a count without a digit', [ended, counted(',', '0')]],
    ['a count with digits missing', [ended, counted('1,04', '0')]],
    ['a second summary that contradicts it', [ended, counted('40', '0'), counted('40', '7')]],
    ['a second summary without a state', [ended, counted('40', '0'), counted('0', '0')]],
    ['a second summary with digits missing', [ended, counted('40', '0'), counted('1,04', '0')]],
    ['an earlier summary that contradicts it', [ended, counted('40', '7'), counted('40', '0')]],
    ['a summary from before the end', [counted('40', '0'), ended]],
  ])('refuses a run with %s', (_name, lines) => {
    expect(judge(...lines)).toBe('TLC saw no state, or stopped before the last one');
  });
});

describe('the judge of how a TLC run ended', () => {
  const passed = [
    'Model checking completed. No error has been found.',
    '90 states generated, 40 distinct states found, 0 states left on queue.',
  ];
  const violated = ['Error: Invariant NeverOpen is violated.'];

  it.each([
    [{ kind: 'pass' }, 0, passed, null],
    [{ kind: 'pass' }, 1, passed, 'TLC found an error'],
    [{ kind: 'pass' }, null, passed, 'TLC found an error'],
    [{ kind: 'violation', property: 'NeverOpen' }, 12, violated, null],
    [
      { kind: 'violation', property: 'NeverOpen' },
      1,
      violated,
      'expected NeverOpen to be violated, got: Error: Invariant NeverOpen is violated.',
    ],
    [
      { kind: 'violation', property: 'NeverOpen' },
      null,
      violated,
      'expected NeverOpen to be violated, got: Error: Invariant NeverOpen is violated.',
    ],
    [{ kind: 'simulation' }, 0, ['Finished in 9s'], null],
    [{ kind: 'simulation' }, 1, ['Finished in 9s'], 'the simulation failed'],
    [{ kind: 'simulation' }, null, ['Finished in 9s'], 'the simulation failed'],
    [{ kind: 'simulation' }, 0, violated, 'the simulation failed'],
  ] as const)('gives a %o that ended with %s and %j the verdict %j', (...row) => {
    const [expected, status, lines, verdict] = row;
    expect(problemWith(expected, { status, output: lines.join('\n') })).toBe(verdict);
  });
});

describe('the registry of formal models', () => {
  const table = {
    configuration: 'gate',
    cases: 'formal/conformance/gate.jsonl',
    keep: 'every',
    test: 'signals/gate.test.ts',
    counterexamples: ['repro-gate-open'],
  };
  const walk = {
    configuration: 'steps',
    cases: 'formal/conformance/steps.json',
    keep: 'covering-walks',
    test: 'signals/gate.test.ts',
  };
  const gate = {
    model: 'formal/Gate.tla',
    paths: [],
    configurations: ['gate', 'repro-gate-open'],
    violations: { 'repro-gate-open': 'NeverOpen' },
    replays: [table],
  };
  const decode = (...entries: readonly object[]) => decodeModelRegistry(JSON.stringify(entries));

  it('accepts a model with a table, a model with a walk and a model that says it has no replay', () => {
    const decoded = decode(
      gate,
      { ...gate, model: 'formal/Steps.tla', configurations: [], violations: {}, replays: [walk] },
      { ...gate, model: 'formal/Link.tla', configurations: [], violations: {}, replays: [] },
    );
    expect(decoded.map(({ replays }) => replays)).toEqual([[table], [walk], []]);
  });

  it('gives a change the models whose code it touches, and every model for a change under formal/', () => {
    const models = decode(
      { ...gate, paths: ['signals/gate.ts', 'signals/lamp.ts'] },
      {
        ...gate,
        model: 'formal/Link.tla',
        paths: ['signals/link.ts'],
        configurations: [],
        violations: {},
        replays: [],
      },
    );
    const touched = (path: string) => touchedModels([path], models).map(({ model }) => model);
    expect(
      ['signals/lamp.ts', 'signals/link.ts', 'formal/configs/gate.cfg', 'docs/README.md'].map(
        touched,
      ),
    ).toEqual([
      ['formal/Gate.tla'],
      ['formal/Link.tla'],
      ['formal/Gate.tla', 'formal/Link.tla'],
      [],
    ]);
  });

  it.each([
    [{ replays: undefined }, 'List the replays of formal/Gate.tla, or []'],
    [{ replays: [{ ...table, keep: 'some' }] }, 'Invalid cases to keep for the replay gate'],
    [{ replays: [{ ...table, cases: walk.cases }] }, 'Invalid cases to keep for the replay gate'],
    [{ replays: [{ ...table, cases: '../gate.jsonl' }] }, 'Invalid cases to keep'],
    [
      { replays: [table, { ...walk, counterexamples: ['repro-gate-open'] }] },
      'Invalid cases to keep for the replay steps',
    ],
    [{ replays: [{ ...table, test: '../gate.test.ts' }] }, 'Invalid replay registration'],
    [{ replays: [{ ...table, test: 'signals/gate.ts' }] }, 'Invalid replay registration'],
    [{ replays: [{ ...table, configuration: 'other' }] }, 'names no passing configuration'],
    [
      { replays: [{ ...table, configuration: 'repro-gate-open' }] },
      'names no passing configuration',
    ],
    [{ replays: [{ ...table, counterexamples: ['gate'] }] }, 'names no counterexample gate'],
    [
      { replays: [table, { ...table, cases: 'formal/conformance/other.jsonl' }] },
      'formal/Gate.tla lists two replays of one configuration',
    ],
    [
      {
        replays: [
          table,
          { ...walk, cases: 'formal/conformance/steps.json' },
          { ...walk, configuration: 'stairs' },
        ],
      },
      'Two replays keep their cases in formal/conformance/steps.json',
    ],
    [
      { retired: [{ configuration: 'gate', reason: 'slow' }] },
      'The retired configuration gate is registered again',
    ],
    [
      {
        replays: [table, walk],
        retired: [{ configuration: 'steps', reason: 'slow', replacedBy: 'gate' }],
      },
      'The retired configuration steps is registered again',
    ],
    [
      { replays: [table, { ...walk, configuration: 'gate' }] },
      'formal/Gate.tla lists two replays of one configuration',
    ],
    [{ retired: [{ configuration: 'old', reason: ' ' }] }, 'Invalid retired configuration'],
    [{ retired: null }, 'Expected a list of retired configurations'],
    [{ replays: [{ ...table, counterexamples: null }] }, 'Invalid replay registration'],
    [{ retierd: [] }, '"retierd" means nothing in the registration of formal/Gate.tla'],
    [
      { replays: [{ ...table, counterexample: [] }] },
      '"counterexample" means nothing in the registration of a replay of formal/Gate.tla',
    ],
    [
      { retired: [{ configuration: 'old', reason: 'slow', replacedby: 'gate' }] },
      '"replacedby" means nothing in the registration of a retired configuration of formal/Gate.tla',
    ],
  ])('refuses a model registered with %o', (change, refusal) => {
    expect(() => decode({ ...gate, ...change })).toThrow(refusal);
  });

  it('refuses a model that is registered twice', () => {
    expect(() =>
      decode(gate, { ...gate, configurations: [], violations: {}, replays: [] }),
    ).toThrow('Duplicate formal model registration: formal/Gate.tla');
  });

  it('refuses a walk that has the name of a setting of another model', () => {
    expect(() =>
      decode(gate, {
        ...gate,
        model: 'formal/Steps.tla',
        configurations: [],
        violations: {},
        replays: [{ ...walk, configuration: 'gate' }],
      }),
    ).toThrow('Duplicate model configuration: gate');
  });
});
