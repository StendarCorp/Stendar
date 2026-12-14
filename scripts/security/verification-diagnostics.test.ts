import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Schema } from 'effect';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { load } from 'js-yaml';
import type ts from 'typescript';
import {
  describeFailures,
  loadFailureMessages,
  loadVerifierCatalog,
  sanitizeVerifierSummary,
} from '../ci/verification-diagnostics.ts';
import { requireLane } from '../../tests/applicability.js';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';

const reportedEntry = Schema.Struct({ id: Schema.String, status: Schema.String });
const diagnosticsOutput = Schema.Struct({
  status: Schema.String,
  features: Schema.Array(reportedEntry),
  invariants: Schema.Array(reportedEntry),
  counts: Schema.Record(Schema.String, Schema.Number),
  exits: Schema.Record(Schema.String, Schema.Number),
  versions: Schema.Record(Schema.String, Schema.String),
});
const parseOutput = (text: string) =>
  Schema.decodeUnknownSync(diagnosticsOutput, { onExcessProperty: 'preserve' })(JSON.parse(text));
const executionRecord = Schema.Struct({ exitCode: Schema.Number, durationMs: Schema.Number });

const catalog = new Map([
  ['daemon-and-doctor', new Set(['daemon-isolated-startup', 'daemon-tls-liveness'])],
]);
const harnessPnpmVersion = '9.15.4';
const harnessTools = mkdtempSync(join(tmpdir(), 'verification-diagnostics-tools-'));
writeFileSync(join(harnessTools, 'pnpm'), `#!/bin/sh\nprintf '${harnessPnpmVersion}\\n'\n`, {
  mode: 0o700,
});
afterAll(() => rmSync(harnessTools, { recursive: true, force: true }));
const commandPathFor = (ambient: string) =>
  [harnessTools, dirname(process.execPath), ambient].join(delimiter);
const commandPath = commandPathFor(process.env.PATH ?? '');

const scratch: string[] = [];
afterEach(() => {
  for (const root of scratch.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'verification-diagnostics-'));
  scratch.push(root);
  const evidence = join(root, 'stendar-verifier-evidence', '20261107T000000Z-1');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(
    join(root, 'stendar-verifier-execution.json'),
    JSON.stringify({ exitCode: 17, durationMs: 1200, secret: 'PRIVATE_CANARY' }),
  );
  const summary = {
    schemaVersion: 1,
    result: 'failed',
    scenarios: [
      {
        name: 'daemon-and-doctor',
        invariants: [{ id: 'daemon-isolated-startup', status: 'failed', detail: 'PRIVATE_CANARY' }],
      },
    ],
    skipped: [],
    detail: 'PRIVATE_CANARY',
    runtime: { baseUrl: 'PRIVATE_CANARY', startupNonce: 'PRIVATE_CANARY' },
  };
  writeFileSync(join(evidence, 'summary.json'), JSON.stringify(summary));
  return {
    root,
    evidence,
    summary,
    output: join(root, 'stendar-verifier-diagnostics', 'summary.json'),
    run: (overrides: NodeJS.ProcessEnv = {}) =>
      spawnSync(
        process.execPath,
        [new URL('../ci/verification-diagnostics.ts', import.meta.url).pathname],
        {
          encoding: 'utf8',
          env: {
            PATH: commandPath,
            HOME: root,
            RUNNER_TEMP: root,
            VERIFIER_OUTCOME: 'failure',
            ImageOS: 'ubuntu24',
            ImageVersion: '20261101.1.0',
            PRIVATE_ENV_CANARY: 'PRIVATE_CANARY',
            GITHUB_OUTPUT: '',
            ...overrides,
          },
        },
      ),
  };
};

const executableDirectory = (root: string, name: string, script: string) => {
  const directory = join(root, `${name}-bin`);
  mkdirSync(directory);
  writeFileSync(join(directory, 'pnpm'), `#!/bin/sh\n${script}`, { mode: 0o700 });
  return directory;
};

const coldCorepackShim = "printf 'PRIVATE_CANARY\\n' >&2\nexit 1\n";

describe('CI verifier catalog', () => {
  const scenarioTree = (scenario: string) => {
    const root = mkdtempSync(join(tmpdir(), 'verification-catalog-'));
    scratch.push(root);
    const scenarios = join(root, 'scenarios');
    mkdirSync(scenarios);
    writeFileSync(
      join(scenarios, 'registry.ts'),
      "import { fixtureScenario } from './fixture.js';\nexport const productionScenarios = [fixtureScenario];\n",
    );
    writeFileSync(join(scenarios, 'other.ts'), "export const ids = ['fixture-first'] as const;\n");
    writeFileSync(join(scenarios, 'fixture.ts'), scenario);
    writeFileSync(join(root, 'required-end-states.ts'), 'export const requiredEndStates = [];\n');
    return pathToFileURL(`${scenarios}/`);
  };
  const scenarioNamed = (invariantIds: string) =>
    `export const fixtureScenario = {\n  name: 'fixture',\n  invariantIds: ${invariantIds},\n};\n`;

  it.each([
    ['an inline array', scenarioNamed("['fixture-first', 'fixture-second']")],
    [
      'an unannotated same-file const array with as const',
      `const ids = ['fixture-first', 'fixture-second'] as const;\n${scenarioNamed('ids')}`,
    ],
  ])('reads every invariant ID from %s', async (_form, scenario) => {
    const catalog = await loadVerifierCatalog(scenarioTree(scenario));

    expect(catalog).toEqual(new Map([['fixture', new Set(['fixture-first', 'fixture-second'])]]));
  });

  it.each([
    ['a let declaration', `let ids = ['fixture-first'] as const;\n${scenarioNamed('ids')}`],
    ['a var declaration', `var ids = ['fixture-first'] as const;\n${scenarioNamed('ids')}`],
    ['an unasserted const array', `const ids = ['fixture-first'];\n${scenarioNamed('ids')}`],
    ['an imported array', `import { ids } from './other.js';\n${scenarioNamed('ids')}`],
    [
      'a spread of a const array',
      `const ids = ['fixture-first'] as const;\n${scenarioNamed('[...ids]')}`,
    ],
    [
      'a satisfies expression',
      `const ids = ['fixture-first'] satisfies readonly string[];\n${scenarioNamed('ids')}`,
    ],
    [
      'a const array whose mutable string[] annotation lets the file push IDs the loader never sees',
      `export const ids: string[] = ['fixture-first'] as const;\nids.push('fixture-second');\n${scenarioNamed('ids')}`,
    ],
    [
      'a const array with a mutable Array<string> annotation',
      `const ids: Array<string> = ['fixture-first'] as const;\n${scenarioNamed('ids')}`,
    ],
    [
      'a const array with any explicit annotation, even a readonly one',
      `const ids: readonly string[] = ['fixture-first'] as const;\n${scenarioNamed('ids')}`,
    ],
  ])('refuses invariant IDs named by %s', async (_form, scenario) => {
    await expect(loadVerifierCatalog(scenarioTree(scenario))).rejects.toThrow(
      'Invalid verifier diagnostics',
    );
  });
});

describe('CI verifier failure messages', () => {
  const sourceTree = (files: Readonly<Record<string, string>>) => {
    const root = mkdtempSync(join(tmpdir(), 'verification-messages-'));
    scratch.push(root);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    return pathToFileURL(`${root}/`);
  };
  const failedSummary = (details: Readonly<Record<string, string>>) => {
    const raw = {
      schemaVersion: 1,
      result: 'failed',
      scenarios: [
        {
          name: 'daemon-and-doctor',
          invariants: ['daemon-isolated-startup', 'daemon-tls-liveness'].map((id) => {
            const detail = details[id];
            return detail === undefined
              ? { id, status: 'passed', detail: 'PRIVATE_CANARY' }
              : { id, status: 'failed', detail };
          }),
        },
      ],
      skipped: [],
    };
    return { raw, summary: sanitizeVerifierSummary(raw, catalog) };
  };
  const supportSource = [
    "export const reasonSeparator = '; ';",
    'export const verdict = (id: string, f: string[]) => ({ id, f });',
    '',
  ].join('\n');
  const scenarioFile = (...lines: string[]) =>
    [
      "import { verdict } from '../support.js';",
      ...lines,
      "export const startup = (f: string[]) => verdict('daemon-isolated-startup', f);",
      "export const liveness = (f: string[]) => verdict('daemon-tls-liveness', f);",
      "export const doctorScenario = { name: 'daemon-and-doctor', invariantIds: ['daemon-isolated-startup', 'daemon-tls-liveness'], prerequisites: [] };",
      '',
    ].join('\n');
  const expectNoRunValues = (failures: unknown) => {
    expect(JSON.stringify(failures)).not.toContain('PRIVATE_CANARY');
  };

  it('names each failed check by the message written in the verifier source, never by the values the run filled in', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'scenarios/conflict.ts': scenarioFile(
          'export const reason = (x: string) => `status reported the conflict ${x}, expected webhook_set`;',
          "export const edited = 'the notice with buttons was not edited to remove them';",
          'export const replaced = (k: string, e: number) => `token replace ended ${k} with exit ${e}; expected replaced`;',
          'export const vague = (x: string) => `${x}: ${x}`;',
        ),
      }),
    );
    const { raw, summary } = failedSummary({
      'daemon-tls-liveness': [
        'status reported the conflict PRIVATE_CANARY, expected webhook_set',
        'token replace ended PRIVATE_CANARY with exit 1; expected replaced',
        'PRIVATE_CANARY: PRIVATE_CANARY',
        'the notice with buttons was not edited to remove them',
      ].join('; '),
    });

    const failures = describeFailures(raw, summary, messages);

    expect(failures).toStrictEqual([
      {
        id: 'daemon-tls-liveness',
        checks: [
          'status reported the conflict …, expected webhook_set',
          'token replace ended … with exit …; expected replaced',
          'the notice with buttons was not edited to remove them',
        ],
        unmatched: 1,
      },
    ]);
    expectNoRunValues(failures);
  });

  it('labels two checks that share one message shape under their own invariants without naming the operation of either', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'scenarios/decision.ts': scenarioFile(
          'export const approved = (approve: { submits: number }) => `the venue recorded ${String(approve.submits)} submissions`;',
          'export const repeated = (repeat: { submits: number }) => `the venue recorded ${String(repeat.submits)} submissions`;',
        ),
      }),
    );
    const { raw, summary } = failedSummary({
      'daemon-isolated-startup': 'the venue recorded 2 submissions',
      'daemon-tls-liveness': 'the venue recorded 3 submissions',
    });

    const failures = describeFailures(raw, summary, messages);

    expect(failures).toStrictEqual([
      {
        id: 'daemon-isolated-startup',
        checks: ['the venue recorded … submissions'],
        unmatched: 0,
      },
      { id: 'daemon-tls-liveness', checks: ['the venue recorded … submissions'], unmatched: 0 },
    ]);
    expect(JSON.stringify(failures)).not.toMatch(/approve|repeat|[23]/u);
  });

  it('does not guess between equally specific messages with different wording', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'scenarios/decision.ts': scenarioFile(
          'export const one = (a: string) => `the approval for ${a} failed`;',
          'export const two = (a: string) => `the approval ${a} for failed`;',
        ),
      }),
    );
    const { raw, summary } = failedSummary({
      'daemon-tls-liveness': 'the approval for PRIVATE_CANARY for failed',
    });

    expect(describeFailures(raw, summary, messages)).toStrictEqual([
      { id: 'daemon-tls-liveness', checks: [], unmatched: 1 },
    ]);
  });

  it('reads messages only from the source that declares the invariant and the modules it imports', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': `${supportSource}export const waited = (label: string) => \`\${label} after the restart window\`;\n`,
        'scenarios/card.ts': scenarioFile(
          'export const card = (label: string, json: string) => `${label} card was ${json}`;',
        ),
        'scenarios/other.ts':
          'export const other = (label: string, json: string) => `${label} card was ${json} after the restart`;\n',
      }),
    );
    const { raw, summary } = failedSummary({
      'daemon-isolated-startup': 'PRIVATE_CANARY after the restart window',
      'daemon-tls-liveness': 'the first proposal card was PRIVATE_CANARY after the restart',
    });

    const failures = describeFailures(raw, summary, messages);

    expect(failures).toStrictEqual([
      { id: 'daemon-isolated-startup', checks: ['… after the restart window'], unmatched: 0 },
      { id: 'daemon-tls-liveness', checks: ['… card was …'], unmatched: 0 },
    ]);
    expectNoRunValues(failures);
  });

  it('keeps a single short reason and every separate reason in a joined detail', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'scenarios/card.ts': scenarioFile(
          'export const card = (label: string, json: string) => `${label} card was ${json}`;',
          'export const ended = (k: string) => `token replace ended ${k}`;',
          "export const edited = 'the notice was not edited';",
        ),
      }),
    );
    const { raw, summary } = failedSummary({
      'daemon-isolated-startup': 'the first proposal card was PRIVATE_CANARY',
      'daemon-tls-liveness': [
        'token replace ended PRIVATE_CANARY',
        'PRIVATE_CANARY gave an unknown reason',
        'the notice was not edited',
        'the second proposal card was PRIVATE_CANARY',
      ].join('; '),
    });

    const failures = describeFailures(raw, summary, messages);

    expect(failures).toStrictEqual([
      { id: 'daemon-isolated-startup', checks: ['… card was …'], unmatched: 0 },
      {
        id: 'daemon-tls-liveness',
        checks: ['token replace ended …', 'the notice was not edited', '… card was …'],
        unmatched: 1,
      },
    ]);
    expectNoRunValues(failures);
  });

  it('counts a failure the verifier source never wrote as unmatched instead of publishing its text', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'scenarios/card.ts': scenarioFile(),
        'runner.ts': "export const reached = 'not reached';\n",
      }),
    );
    const { raw, summary } = failedSummary({ 'daemon-tls-liveness': 'PRIVATE_CANARY not reached' });

    expect(describeFailures(raw, summary, messages)).toStrictEqual([
      { id: 'daemon-tls-liveness', checks: [], unmatched: 1 },
    ]);
  });

  it('names a runner failure that applies to every invariant', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'scenarios/card.ts': scenarioFile(),
        'runner.ts': "export const unproved = 'invariant was not proved';\n",
      }),
    );
    const { raw, summary } = failedSummary({ 'daemon-tls-liveness': 'invariant was not proved' });

    expect(describeFailures(raw, summary, messages)).toStrictEqual([
      { id: 'daemon-tls-liveness', checks: ['invariant was not proved'], unmatched: 0 },
    ]);
  });

  const chainedSummary = (details: Readonly<Record<string, string>>) => {
    const chained = new Map([
      ['base', new Set(['base-ready'])],
      ['dependent', new Set(['dependent-ready'])],
    ]);
    const raw = {
      schemaVersion: 1,
      result: 'failed',
      scenarios: [
        { name: 'base', invariants: [{ id: 'base-ready', status: 'passed' }] },
        {
          name: 'dependent',
          invariants: [{ id: 'dependent-ready', status: 'failed', detail: details.dependent }],
        },
      ],
      skipped: [],
    };
    return { raw, summary: sanitizeVerifierSummary(raw, chained) };
  };

  it('names a reason that the runner forwards from its own helpers, without reading the scenarios the runner composes', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'runner.ts': [
          "import { capability } from './privilege.js';",
          "import { doctorScenario } from './scenarios/card.js';",
          "import { otherScenario } from './scenarios/other.js';",
          'export const run = [capability, doctorScenario, otherScenario];',
          '',
        ].join('\n'),
        'privilege.ts':
          'export const capability = (missing: string) => `${missing} is not on PATH, and the exchange needs it`;\n',
        'scenarios/card.ts': scenarioFile(),
        'scenarios/other.ts': [
          'export const late = (x: string) => `${x} is not on PATH, and the exchange needs it after the restart`;',
          "export const otherScenario = { name: 'other', invariantIds: ['other-ready'], prerequisites: [] };",
          '',
        ].join('\n'),
      }),
    );
    const { raw, summary } = failedSummary({
      'daemon-tls-liveness': [
        'PRIVATE_CANARY is not on PATH, and the exchange needs it',
        'PRIVATE_CANARY is not on PATH, and the exchange needs it after the restart',
      ].join('; '),
    });

    const failures = describeFailures(raw, summary, messages);

    expect(failures).toStrictEqual([
      {
        id: 'daemon-tls-liveness',
        checks: ['… is not on PATH, and the exchange needs it'],
        unmatched: 1,
      },
    ]);
    expectNoRunValues(failures);
  });

  it('names a reason raised by a prerequisite scenario on the invariants that depend on it', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'runner.ts': "export const prerequisiteFailed = 'prerequisite failed';\n",
        'scenarios/root.ts': [
          'export const described = (op: string) => `describe ${op} failed at the root`;',
          "export const rootScenario = { name: 'root', invariantIds: ['root-ready'], prerequisites: [] };",
          '',
        ].join('\n'),
        'scenarios/base.ts': [
          'export const described = (op: string) => `describe ${op} failed`;',
          "export const baseScenario = { name: 'base', invariantIds: ['base-ready'], prerequisites: ['root'] };",
          '',
        ].join('\n'),
        'scenarios/dependent.ts': [
          "import { verdict } from '../support.js';",
          "export const ready = (f: string[]) => verdict('dependent-ready', f);",
          "export const dependentScenario = { name: 'dependent', invariantIds: ['dependent-ready'], prerequisites: ['base'] };",
          '',
        ].join('\n'),
        'scenarios/unrelated.ts': [
          'export const described = (op: string) => `describe ${op} failed twice`;',
          "export const unrelatedScenario = { name: 'unrelated', invariantIds: ['unrelated-ready'], prerequisites: [] };",
          '',
        ].join('\n'),
      }),
    );
    const { raw, summary } = chainedSummary({
      dependent: [
        'describe PRIVATE_CANARY failed',
        'describe PRIVATE_CANARY failed at the root',
        'describe PRIVATE_CANARY failed twice',
      ].join('; '),
    });

    const failures = describeFailures(raw, summary, messages);

    expect(failures).toStrictEqual([
      {
        id: 'dependent-ready',
        checks: ['describe … failed', 'describe … failed at the root'],
        unmatched: 1,
      },
    ]);
    expectNoRunValues(failures);
  });

  it('keeps every separate reason apart and never splits one written message at its commas', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'scenarios/books.ts': scenarioFile(
          'export const fees = (a: string, b: string) => `the books fees were ${a}, expected ${b}`;',
          "export const missing = 'credential revocation missing';",
          "export const audit = 'audit verification failed, so the chain was not read';",
        ),
      }),
    );
    const { raw, summary } = failedSummary({
      'daemon-tls-liveness': [
        'credential revocation missing',
        'the books fees were PRIVATE_CANARY, PRIVATE_CANARY, expected PRIVATE_CANARY',
        'audit verification failed, so the chain was not read',
      ].join('; '),
    });

    const failures = describeFailures(raw, summary, messages);

    expect(failures).toStrictEqual([
      {
        id: 'daemon-tls-liveness',
        checks: [
          'credential revocation missing',
          'the books fees were …, expected …',
          'audit verification failed, so the chain was not read',
        ],
        unmatched: 0,
      },
    ]);
    expectNoRunValues(failures);
  });

  it('names the written reason that another message wraps, and keeps a wrapped run value as a hole', async () => {
    const messages = await loadFailureMessages(
      sourceTree({
        'support.ts': supportSource,
        'runner.ts': [
          'export const opened = (cause: string) => `the exchange did not open: ${cause}`;',
          'export const capability = (missing: string) => `${missing} is not on PATH, and the exchange needs it`;',
          '',
        ].join('\n'),
        'scenarios/card.ts': scenarioFile(),
      }),
    );
    const { raw, summary } = failedSummary({
      'daemon-isolated-startup':
        'the exchange did not open: PRIVATE_CANARY is not on PATH, and the exchange needs it',
      'daemon-tls-liveness': 'the exchange did not open: PRIVATE_CANARY',
    });

    const failures = describeFailures(raw, summary, messages);

    expect(failures).toStrictEqual([
      {
        id: 'daemon-isolated-startup',
        checks: ['the exchange did not open: … is not on PATH, and the exchange needs it'],
        unmatched: 0,
      },
      { id: 'daemon-tls-liveness', checks: ['the exchange did not open: …'], unmatched: 0 },
    ]);
    expectNoRunValues(failures);
  });

  const separateReasonJoins = async (root: URL): Promise<string[]> => {
    const { default: typescript } = await import('typescript');
    const sinks = new Set(['failed', 'failScenario', 'failDependents', 'blankSummary']);
    const files = (prefix: string): string[] =>
      readdirSync(new URL(prefix, root), { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? files(`${prefix}${entry.name}/`)
          : entry.name.endsWith('.ts')
            ? [`${prefix}${entry.name}`]
            : [],
      );
    return files('').flatMap((name) => {
      const file = typescript.createSourceFile(
        name,
        readFileSync(new URL(name, root), 'utf8'),
        typescript.ScriptTarget.Latest,
        true,
        typescript.ScriptKind.TS,
      );
      const initializers = new Map<string, ts.Expression[]>();
      const collect = (node: ts.Node): void => {
        if (
          typescript.isVariableDeclaration(node) &&
          typescript.isIdentifier(node.name) &&
          node.initializer
        )
          initializers.set(node.name.text, [
            ...(initializers.get(node.name.text) ?? []),
            node.initializer,
          ]);
        typescript.forEachChild(node, collect);
      };
      collect(file);
      const found: string[] = [];
      const check = (expression: ts.Expression, seen: ReadonlySet<string>): void => {
        if (
          typescript.isParenthesizedExpression(expression) ||
          typescript.isAsExpression(expression) ||
          typescript.isNonNullExpression(expression) ||
          typescript.isSatisfiesExpression(expression)
        )
          return check(expression.expression, seen);
        if (typescript.isBinaryExpression(expression)) {
          const operator = expression.operatorToken.kind;
          if (
            operator === typescript.SyntaxKind.BarBarToken ||
            operator === typescript.SyntaxKind.QuestionQuestionToken
          ) {
            check(expression.left, seen);
            check(expression.right, seen);
          }
          return;
        }
        if (typescript.isConditionalExpression(expression)) {
          check(expression.whenTrue, seen);
          check(expression.whenFalse, seen);
          return;
        }
        if (typescript.isIdentifier(expression) && !seen.has(expression.text)) {
          for (const value of initializers.get(expression.text) ?? [])
            check(value, new Set([...seen, expression.text]));
          return;
        }
        if (
          typescript.isCallExpression(expression) &&
          typescript.isPropertyAccessExpression(expression.expression) &&
          expression.expression.name.text === 'join'
        ) {
          const { line } = file.getLineAndCharacterOfPosition(expression.getStart());
          found.push(`${name}:${String(line + 1)}`);
        }
      };
      const visit = (node: ts.Node): void => {
        if (typescript.isCallExpression(node) && typescript.isIdentifier(node.expression)) {
          if (sinks.has(node.expression.text))
            for (const argument of node.arguments) check(argument, new Set());
        }
        if (
          typescript.isPropertyAssignment(node) &&
          typescript.isIdentifier(node.name) &&
          node.name.text === 'detail'
        )
          check(node.initializer, new Set());
        typescript.forEachChild(node, visit);
      };
      visit(file);
      return found;
    });
  };

  it('finds separate reasons joined into one failure detail by anything but the verifier reason separator', async () => {
    const root = sourceTree({
      'joined.ts': [
        "export const direct = (f: string[]) => failed('one', f.join(', '));",
        "export const fallback = (f: string[]) => failed('two', f.join(', ') || 'nothing ran');",
        "export const named = (f: string[]) => { const detail = f.join(', '); return failed('three', detail); };",
        "export const runner = (f: string[]) => ({ id: 'four', status: 'failed', detail: f.join('; ') });",
        "export const listed = (m: string[]) => failed('five', `the report lacked ${m.join(', ')}`);",
        "export const spread = (f: [string, ...string[]]) => failed('six', ...f);",
        '',
      ].join('\n'),
    });

    expect(await separateReasonJoins(root)).toStrictEqual([
      'joined.ts:1',
      'joined.ts:2',
      'joined.ts:3',
      'joined.ts:4',
    ]);
  });

  it('keeps every separate verifier failure reason apart with the one reason separator the diagnostics read', async () => {
    const verifierSource = new URL('../../tooling/verify-stendar/src/', import.meta.url);

    expect(await separateReasonJoins(verifierSource)).toStrictEqual([]);
    expect((await loadFailureMessages(verifierSource)).separator).toBe('; ');
  });
});

describe('CI verifier diagnostic publication', () => {
  it('publishes the harness pnpm version even when the ambient PATH starts with a Corepack shim that cannot download pnpm under a cold HOME', () => {
    const f = fixture();
    const ambient = executableDirectory(f.root, 'cold-corepack', coldCorepackShim);
    const run = f.run({ PATH: commandPathFor(`${ambient}${delimiter}${process.env.PATH ?? ''}`) });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(parseOutput(run.stdout).versions.pnpm).toBe(harnessPnpmVersion);
  });

  it('publishes only catalogued IDs and statuses while discarding credential-bearing unknown fields', () => {
    const result = sanitizeVerifierSummary(
      {
        schemaVersion: 1,
        result: 'failed',
        scenarios: [
          {
            name: 'daemon-and-doctor',
            detail: 'PRIVATE_CANARY',
            invariants: [
              { id: 'daemon-isolated-startup', status: 'passed', detail: 'PRIVATE_CANARY' },
              { id: 'daemon-tls-liveness', status: 'failed', secret: 'PRIVATE_CANARY' },
            ],
          },
        ],
        skipped: [],
        runtime: { baseUrl: 'PRIVATE_CANARY', startupNonce: 'PRIVATE_CANARY' },
        credentials: 'PRIVATE_CANARY',
      },
      catalog,
    );
    expect(result).toStrictEqual({
      status: 'failed',
      features: [{ id: 'daemon-and-doctor', status: 'failed' }],
      invariants: [
        { id: 'daemon-isolated-startup', status: 'passed' },
        { id: 'daemon-tls-liveness', status: 'failed' },
      ],
      counts: { passed: 1, failed: 1, skipped: 0 },
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY');
  });

  it('publishes a fresh sanitized artifact and stdout with only bounded metrics and validated versions after verifier failure', () => {
    const f = fixture();
    const run = f.run();
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    const output = parseOutput(run.stdout);
    expect(output).toMatchObject({
      status: 'failed',
      features: [{ id: 'daemon-and-doctor', status: 'failed' }],
      invariants: [{ id: 'daemon-isolated-startup', status: 'failed' }],
      durationMs: 1200,
      exits: { verifier: 17, diagnostics: 0 },
      versions: { node: process.version, osImage: 'ubuntu24', osImageVersion: '20261101.1.0' },
    });
    expect(output.versions.pnpm).toBe(harnessPnpmVersion);
    expect(readFileSync(f.output, 'utf8')).toBe(run.stdout);
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
    expect(statSync(f.output).mode & 0o777).toBe(0o600);
    expect(statSync(join(f.root, 'stendar-verifier-diagnostics')).mode & 0o777).toBe(0o700);
  });

  it('prints the failed invariant and the verifier message for each failed check in the job log and the artifact', () => {
    const f = fixture();
    writeFileSync(
      join(f.evidence, 'summary.json'),
      JSON.stringify({
        ...f.summary,
        scenarios: [
          {
            name: 'daemon-and-doctor',
            invariants: [
              {
                id: 'daemon-isolated-startup',
                status: 'failed',
                detail: 'composed daemon did not answer liveness; PRIVATE_CANARY',
              },
            ],
          },
        ],
      }),
    );
    const run = f.run();
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(parseOutput(run.stdout)).toMatchObject({
      failures: [
        {
          id: 'daemon-isolated-startup',
          checks: ['composed daemon did not answer liveness'],
          unmatched: 1,
        },
      ],
    });
    expect(readFileSync(f.output, 'utf8')).toBe(run.stdout);
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
  });

  it.each([
    [
      'an uncatalogued ID with valid identifier syntax',
      { id: 'private-canary-valid-syntax', status: 'failed' },
    ],
    ['a credential-bearing status', { id: 'daemon-isolated-startup', status: 'PRIVATE_CANARY' }],
    ['a missing invariant status', { id: 'daemon-isolated-startup' }],
    [
      'a workflow command appended to a catalogued ID',
      { id: 'daemon-isolated-startup\n::error::PRIVATE_CANARY', status: 'failed' },
    ],
    [
      'terminal escapes around a catalogued ID',
      { id: '\u001b[31mdaemon-isolated-startup\u001b[0m', status: 'failed' },
    ],
  ])('fails closed without echoing %s', (_name, invariant) => {
    const f = fixture();
    writeFileSync(
      join(f.evidence, 'summary.json'),
      JSON.stringify({
        ...f.summary,
        scenarios: [{ name: 'daemon-and-doctor', invariants: [invariant] }],
      }),
    );
    const run = f.run();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('');
    expect(parseOutput(run.stdout)).toMatchObject({
      status: 'failed',
      features: [],
      invariants: [],
      counts: { invalidInputs: 1 },
      exits: { diagnostics: 1 },
    });
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
    expect(run.stdout).not.toContain('private-canary-valid-syntax');
    expect(run.stdout.split('\n')).toHaveLength(2);
    expect(run.stdout).not.toContain('::');
    expect(run.stdout).not.toContain('\u001b');
    expect(readFileSync(f.output, 'utf8')).toBe(run.stdout);
  });

  it('retains catalogued skipped and failed feature statuses while dropping gate and skip messages', () => {
    const result = sanitizeVerifierSummary(
      {
        schemaVersion: 1,
        result: 'failed',
        scenarios: [],
        skipped: [{ name: 'daemon-and-doctor', reason: 'PRIVATE_CANARY' }],
        gateFailures: [
          { name: 'required-feature', reason: 'PRIVATE_CANARY', detail: 'PRIVATE_CANARY' },
        ],
      },
      new Map([...catalog, ['required-feature', new Set()]]),
    );
    expect(result).toStrictEqual({
      status: 'failed',
      features: [
        { id: 'daemon-and-doctor', status: 'skipped' },
        { id: 'required-feature', status: 'failed' },
      ],
      invariants: [],
      counts: { passed: 0, failed: 0, skipped: 1 },
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY');
  });

  it('rejects duplicate invariant statuses instead of publishing ambiguous results', () => {
    expect(() =>
      sanitizeVerifierSummary(
        {
          schemaVersion: 1,
          result: 'failed',
          skipped: [],
          scenarios: [
            {
              name: 'daemon-and-doctor',
              invariants: [
                { id: 'daemon-isolated-startup', status: 'passed' },
                { id: 'daemon-isolated-startup', status: 'failed' },
              ],
            },
          ],
        },
        catalog,
      ),
    ).toThrow('Invalid verifier diagnostics');
  });

  it.each([
    [
      'an incomplete claimed pass',
      {
        schemaVersion: 1,
        result: 'passed',
        scenarios: [{ name: 'daemon-and-doctor', invariants: [] }],
        skipped: [],
      },
    ],
    [
      'an uncatalogued scenario',
      {
        schemaVersion: 1,
        result: 'failed',
        scenarios: [{ name: 'private-canary', invariants: [] }],
        skipped: [],
      },
    ],
    [
      'an uncatalogued skipped feature',
      { schemaVersion: 1, result: 'failed', scenarios: [], skipped: [{ name: 'private-canary' }] },
    ],
    [
      'an uncatalogued gate failure',
      {
        schemaVersion: 1,
        result: 'failed',
        scenarios: [],
        skipped: [],
        gateFailures: [{ name: 'private-canary' }],
      },
    ],
  ])('rejects %s rather than publishing unverified IDs or a false pass', (_name, input) => {
    expect(() => sanitizeVerifierSummary(input, catalog)).toThrow('Invalid verifier diagnostics');
  });

  it.each([
    ['malformed JSON', '{"detail":"PRIVATE_CANARY"'],
    ['an oversized report', 'PRIVATE_CANARY'.repeat(100_000)],
  ])('fails closed for %s without publishing raw contents', (_name, input) => {
    const f = fixture();
    writeFileSync(join(f.evidence, 'summary.json'), input);
    const run = f.run();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('');
    expect(parseOutput(run.stdout).counts.invalidInputs).toBe(1);
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
  });

  it.each([
    ['a negative duration', { exitCode: 17, durationMs: -1 }],
    ['a string duration', { exitCode: 17, durationMs: 'PRIVATE_CANARY' }],
    ['an out-of-range exit', { exitCode: 256, durationMs: 1 }],
  ])('rejects %s without exposing malformed metric values', (_name, execution) => {
    const f = fixture();
    writeFileSync(join(f.root, 'stendar-verifier-execution.json'), JSON.stringify(execution));
    const run = f.run();
    expect(run.status).toBe(1);
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
    expect(parseOutput(run.stdout).exits).toEqual({ diagnostics: 1 });
  });

  it.each([
    ['freeform annotations', 'PRIVATE_CANARY\n::error::PRIVATE_CANARY'],
    ['a trailing newline', '20261101.1.0\n'],
  ])('rejects version values containing %s instead of publishing them', (_name, version) => {
    const run = fixture().run({ ImageVersion: version });
    expect(run.status).toBe(1);
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
    expect(parseOutput(run.stdout).versions).toEqual({ node: process.version });
    expect(run.stderr).toBe('');
  });

  it.each([
    [
      'is missing from PATH',
      (root: string) => {
        const empty = join(root, 'empty-bin');
        mkdirSync(empty);
        return empty;
      },
    ],
    [
      'is a Corepack shim that cannot download pnpm under a cold HOME',
      (root: string) => executableDirectory(root, 'cold-corepack', coldCorepackShim),
    ],
    [
      'reports a freeform value instead of a version',
      (root: string) =>
        executableDirectory(root, 'freeform', "printf '9.15.4 ::error::PRIVATE_CANARY\\n'\n"),
    ],
  ])('fails closed without publishing versions when pnpm %s', (_name, tools) => {
    const f = fixture();
    const run = f.run({ PATH: tools(f.root) });
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('');
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
    expect(parseOutput(run.stdout)).toMatchObject({
      status: 'failed',
      features: [],
      invariants: [],
      counts: { invalidInputs: 1 },
      exits: { diagnostics: 1 },
    });
    expect(parseOutput(run.stdout).versions).toEqual({ node: process.version });
  });

  it('reports a missing verifier summary after early failure without reading sidecar files', () => {
    const f = fixture();
    unlinkSync(join(f.evidence, 'summary.json'));
    writeFileSync(join(f.evidence, 'manifest.json'), 'PRIVATE_CANARY');
    writeFileSync(join(f.evidence, 'daemon.stderr.log'), 'PRIVATE_CANARY');
    const run = f.run();
    expect(run.status).toBe(0);
    expect(parseOutput(run.stdout)).toMatchObject({
      status: 'failed',
      features: [],
      invariants: [],
      counts: { missingReports: 1 },
      exits: { verifier: 17 },
    });
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
  });

  it('does not guess which verifier run to publish when multiple runs exist', () => {
    const f = fixture();
    mkdirSync(join(f.root, 'stendar-verifier-evidence', '20261107T000001Z-2'));
    const run = f.run();
    expect(run.status).toBe(1);
    expect(parseOutput(run.stdout).invariants).toEqual([]);
  });

  it('refuses symlinked input summaries instead of following them into private files', () => {
    const f = fixture();
    const target = join(f.root, 'private-summary.json');
    writeFileSync(target, JSON.stringify(f.summary));
    unlinkSync(join(f.evidence, 'summary.json'));
    symlinkSync(target, join(f.evidence, 'summary.json'));
    const run = f.run();
    expect(run.status).toBe(1);
    expect(parseOutput(run.stdout).invariants).toEqual([]);
    expect(run.stderr).toBe('');
  });

  it('rejects named-pipe reports without blocking on untrusted filesystem input', () => {
    const f = fixture();
    const input = join(f.evidence, 'summary.json');
    unlinkSync(input);
    expect(
      spawnSync('mkfifo', [input], { env: { ...isolatedChildEnvironment(), PATH: commandPath } })
        .status,
    ).toBe(0);
    const run = spawnSync(
      process.execPath,
      [new URL('../ci/verification-diagnostics.ts', import.meta.url).pathname],
      {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          PATH: commandPath,
          HOME: f.root,
          RUNNER_TEMP: f.root,
          VERIFIER_OUTCOME: 'failure',
          GITHUB_OUTPUT: '',
        },
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('');
    expect(parseOutput(run.stdout).counts.invalidInputs).toBe(1);
  });

  it('refuses a symlinked run directory even if it contains a valid verifier report', () => {
    const f = fixture();
    rmSync(f.evidence, { recursive: true });
    const privateDirectory = join(f.root, 'private-session');
    mkdirSync(privateDirectory);
    writeFileSync(join(privateDirectory, 'summary.json'), JSON.stringify(f.summary));
    symlinkSync(privateDirectory, f.evidence);
    const run = f.run();
    expect(run.status).toBe(1);
    expect(parseOutput(run.stdout).features).toEqual([]);
  });

  it('refuses a symlinked evidence parent even if it leads to a valid verifier report', () => {
    const f = fixture();
    const parent = join(f.root, 'stendar-verifier-evidence');
    const privateDirectory = join(f.root, 'private-state');
    renameSync(parent, privateDirectory);
    symlinkSync(privateDirectory, parent);
    const run = f.run();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('');
    expect(parseOutput(run.stdout)).toMatchObject({
      features: [],
      invariants: [],
      counts: { invalidInputs: 1 },
    });
  });

  it.each([
    ['a relative path', (_root: string) => 'relative-runner-temp'],
    [
      'a symlink',
      (root: string) => {
        const link = join(root, 'runner-temp-link');
        symlinkSync(root, link);
        return link;
      },
    ],
  ])('publishes nothing when the runner temporary directory is %s', (_name, runnerTemp) => {
    const f = fixture();
    const githubOutput = join(f.root, 'github-output');
    writeFileSync(githubOutput, '');
    const run = f.run({ RUNNER_TEMP: runnerTemp(f.root), GITHUB_OUTPUT: githubOutput });
    expect(run.status).toBe(2);
    expect(run.stderr).toBe('');
    expect(parseOutput(run.stdout).exits).toEqual({ diagnostics: 2 });
    expect(existsSync(join(f.root, 'stendar-verifier-diagnostics'))).toBe(false);
    expect(readFileSync(githubOutput, 'utf8')).toBe('');
  });

  it.each([
    [
      'outside the runner temporary directory',
      ({ outside }: { root: string; outside: string }) => join(outside, 'github-output'),
    ],
    [
      'that escapes the runner temporary directory through traversal',
      ({ root, outside }: { root: string; outside: string }) =>
        `${root}/../${basename(outside)}/github-output`,
    ],
  ])('refuses to write the upload marker to a workflow output file %s', (_name, location) => {
    const f = fixture();
    const outside = mkdtempSync(join(tmpdir(), 'verification-diagnostics-outside-'));
    scratch.push(outside);
    const marker = join(outside, 'github-output');
    writeFileSync(marker, '');
    const run = f.run({ GITHUB_OUTPUT: location({ root: f.root, outside }) });
    expect(run.status).toBe(2);
    expect(run.stderr).toBe('');
    expect(readFileSync(marker, 'utf8')).toBe('');
  });

  it('refuses an existing or symlinked publication directory without overwriting or publishing its contents', () => {
    const f = fixture();
    const privateDirectory = join(f.root, 'private-wallet');
    mkdirSync(privateDirectory);
    writeFileSync(join(privateDirectory, 'summary.json'), 'PRIVATE_CANARY');
    symlinkSync(privateDirectory, join(f.root, 'stendar-verifier-diagnostics'));
    const run = f.run();
    expect(run.status).toBe(2);
    expect(run.stderr).toBe('');
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
    expect(readFileSync(join(privateDirectory, 'summary.json'), 'utf8')).toBe('PRIVATE_CANARY');
  });

  it('emits skipped status without reading stale or unsafe evidence when the verifier never ran', () => {
    const f = fixture();
    writeFileSync(join(f.evidence, 'summary.json'), 'PRIVATE_CANARY');
    const run = f.run({ VERIFIER_OUTCOME: 'skipped' });
    expect(run.status).toBe(0);
    expect(parseOutput(run.stdout)).toMatchObject({
      status: 'skipped',
      features: [],
      invariants: [],
    });
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
  });

  it('does not follow a symlinked workflow output file or modify its private target', () => {
    const f = fixture();
    const privateFile = join(f.root, 'private-workflow-file');
    const marker = join(f.root, 'github-output');
    writeFileSync(privateFile, 'PRIVATE_CANARY');
    symlinkSync(privateFile, marker);
    const run = f.run({ GITHUB_OUTPUT: marker });
    expect(run.status).toBe(2);
    expect(run.stderr).toBe('');
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
    expect(readFileSync(privateFile, 'utf8')).toBe('PRIVATE_CANARY');
  });
});

const object = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected object');
  return value as Record<string, unknown>;
};

const steps = () => {
  const ci = object(
    load(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')),
  );
  const verify = object(object(ci.jobs)['verify-stendar']);
  if (!Array.isArray(verify.steps)) throw new Error('Expected steps');
  return verify.steps.map(object);
};

const step = (id: string): Record<string, unknown> & { run: string } => {
  const found = steps().find((s) => s.id === id);
  if (!found || typeof found.run !== 'string') throw new Error('Expected executable step');
  return { ...found, run: found.run };
};

const runVerifierStep = ({
  root,
  verifier,
  pathVariable = commandPath,
  runnerTemp = root,
}: {
  root: string;
  verifier: string;
  pathVariable?: string;
  runnerTemp?: string;
}) => {
  const helpers = join(root, '.agents/skills/verify-stendar/helpers');
  mkdirSync(helpers, { recursive: true });
  mkdirSync(join(root, 'scripts/ci'), { recursive: true });
  writeFileSync(
    join(root, 'scripts/ci/verification-diagnostics.ts'),
    readFileSync(new URL('../ci/verification-diagnostics.ts', import.meta.url)),
  );
  writeFileSync(join(helpers, 'verify-stendar.sh'), verifier);
  return spawnSync('bash', ['-c', step('verify_stendar').run], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: pathVariable, HOME: root, RUNNER_TEMP: runnerTemp },
  });
};

const annotation = (exit: number, refusals: string) =>
  `::error::verify-stendar helper exited ${exit}; recognised refusals: ${refusals}\n`;

const fixtureWithoutExecutionRecord = () => {
  const f = fixture();
  unlinkSync(join(f.root, 'stendar-verifier-execution.json'));
  return f;
};

const refusingVerifier = (exit: number) =>
  `printf 'verify-stendar: PRIVATE_CANARY\\n' >&2\nexit ${exit}\n`;

const helperOutputFiles = (root: string) =>
  readdirSync(root).filter((name) => name.startsWith('stendar-verifier-output'));

const classify = (args: string[], input: string | Buffer) =>
  spawnSync(
    process.execPath,
    [
      new URL('../ci/verification-diagnostics.ts', import.meta.url).pathname,
      '--classify-helper-output',
      ...args,
    ],
    { encoding: 'utf8', input, env: { ...isolatedChildEnvironment(), PATH: commandPath } },
  );

describe('CI helper refusal annotation', () => {
  it.each([
    [
      'a Node runtime rejection',
      'Error: verify-stendar requires Node 26, the major version in .nvmrc, received v20.1.0 /PRIVATE_CANARY modules=115',
      'node-runtime-rejected',
    ],
    [
      'a scratch cleanup refusal',
      'Refusing to remove unverified scratch path: /PRIVATE_CANARY',
      'scratch-cleanup-refused',
    ],
    [
      'a refused empty or relative PATH entry',
      'verify-stendar: PATH entry "PRIVATE_CANARY" is empty or relative.',
      'path-entry-refused',
    ],
    [
      'an unusable .nvmrc version',
      'verify-stendar: /PRIVATE_CANARY/.nvmrc must name an exact MAJOR.MINOR.PATCH Node version.',
      'nvmrc-version-invalid',
    ],
    [
      'a missing pinned Node',
      'verify-stendar: neither nvm nor PATH provides Node PRIVATE_CANARY from .nvmrc. Run "nvm install PRIVATE_CANARY", then rerun the helper.',
      'pinned-node-unavailable',
    ],
    [
      'a missing pnpm',
      'verify-stendar: pnpm is not on PATH or next to the chosen Node in /PRIVATE_CANARY. Put pnpm on PATH, then rerun the helper.',
      'pnpm-unavailable',
    ],
    [
      'a missing Corepack',
      'verify-stendar: corepack is not on PATH. Node 25 and later do not ship it; run node scripts/ci/install-corepack.ts to install the pinned version.',
      'corepack-unavailable',
    ],
    [
      'any other helper preflight refusal',
      'verify-stendar: PRIVATE_CANARY',
      'helper-preflight-refused',
    ],
  ])(
    'names %s in the workflow log by a fixed reason code without echoing any helper text',
    (_name, line, code) => {
      const f = fixtureWithoutExecutionRecord();
      const execution = runVerifierStep({
        root: f.root,
        verifier: `printf 'PRIVATE_CANARY stdout\\n'\nprintf '%s\\n' '${line}' >&2\nexit 1\n`,
      });
      expect(execution.status).toBe(1);
      expect(execution.stderr).toBe('');
      expect(execution.stdout).toBe(annotation(1, code));
    },
  );

  it('names the real helper Node runtime rejection by its reason code', () => {
    const f = fixtureWithoutExecutionRecord();
    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'node'),
      `#!/bin/sh\nif [ "$1" = -p ]; then printf 'v20.1.0 /PRIVATE_CANARY modules=115\\n'; exit 0; fi\nexec '${process.execPath}' "$@"\n`,
      { mode: 0o700 },
    );
    writeFileSync(join(f.root, '.nvmrc'), readFileSync(new URL('../../.nvmrc', import.meta.url)));
    spawnSync('git', ['init', '-q', f.root]);
    const execution = runVerifierStep({
      root: f.root,
      verifier: readFileSync(
        new URL('../../.agents/skills/verify-stendar/helpers/verify-stendar.sh', import.meta.url),
        'utf8',
      ),
      pathVariable: `${bin}${delimiter}${commandPath}`,
    });
    expect(execution.status).toBe(1);
    expect(execution.stderr).toBe('');
    expect(execution.stdout).toBe(annotation(1, 'node-runtime-rejected'));
  });

  it('keeps a passing verifier step silent and leaves no captured helper output', () => {
    const f = fixtureWithoutExecutionRecord();
    const execution = runVerifierStep({ root: f.root, verifier: refusingVerifier(0) });
    expect(execution.status).toBe(0);
    expect(execution.stdout).toBe('');
    expect(execution.stderr).toBe('');
    expect(helperOutputFiles(f.root)).toEqual([]);
  });

  it('captures helper output only in an owner-only RUNNER_TEMP file that is removed after the step', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the helper observes its own output file through /proc and GNU stat',
    });
    const f = fixtureWithoutExecutionRecord();
    const observed = join(f.root, 'observed');
    const execution = runVerifierStep({
      root: f.root,
      verifier: `printf 'PRIVATE_CANARY\\n'\nstat -L -c '%a %F' "/proc/$$/fd/1" >'${observed}'\nreadlink -f "/proc/$$/fd/2" >>'${observed}'\nexit 1\n`,
    });
    expect(execution.status).toBe(1);
    const [mode, target] = readFileSync(observed, 'utf8').trim().split('\n');
    expect(mode).toBe('600 regular file');
    expect(dirname(target ?? '')).toBe(realpathSync(f.root));
    expect(existsSync(target ?? '')).toBe(false);
  });

  it('preserves the verifier exit, prints no helper text and removes the capture when the classifier cannot run', () => {
    const f = fixtureWithoutExecutionRecord();
    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const execution = runVerifierStep({
      root: f.root,
      verifier: refusingVerifier(17),
      pathVariable: `${bin}${delimiter}${commandPath}`,
    });
    expect(execution.status).toBe(17);
    expect(execution.stdout).toBe('');
    expect(execution.stderr).toBe('');
    expect(helperOutputFiles(f.root)).toEqual([]);
  });

  it('discards helper output and still annotates the exit after the record failure when no capture file can be created', () => {
    const f = fixture();
    const missing = join(f.root, 'missing');
    const execution = runVerifierStep({
      root: f.root,
      verifier: refusingVerifier(17),
      runnerTemp: missing,
    });
    expect(execution.status).toBe(17);
    expect(execution.stderr).toBe('');
    expect(execution.stdout).not.toContain('PRIVATE_CANARY');
    const [recordFailure, ...rest] = execution.stdout.split('\n');
    expect(parseOutput(recordFailure ?? '').exits).toEqual({ diagnostics: 2 });
    expect(rest.join('\n')).toBe(annotation(17, 'none'));
    expect(existsSync(missing)).toBe(false);
  });

  it('reports a listed preflight refusal without the generic code for its follow-up advice line', () => {
    const run = classify(
      ['1'],
      [
        'verify-stendar: PATH entry "PRIVATE_CANARY" is empty or relative.',
        'verify-stendar: remove empty and relative PATH entries, then rerun the helper.',
      ].join('\n'),
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(annotation(1, 'path-entry-refused'));
  });

  it('lists every recognised refusal once in a stable order', () => {
    const run = classify(
      ['1'],
      [
        'Refusing to remove unverified scratch path: /a',
        'verify-stendar: one',
        'Error: verify-stendar requires Node 26, the major version in .nvmrc, received v20',
        'verify-stendar: PATH entry "" is empty or relative.',
        'verify-stendar: two',
        'Refusing to remove unverified scratch path: /b',
      ].join('\n'),
    );
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.stdout).toBe(
      annotation(1, 'node-runtime-rejected, path-entry-refused, scratch-cleanup-refused'),
    );
  });

  it('never forwards workflow commands found in helper output', () => {
    const run = classify(
      ['9'],
      [
        '::add-mask::PRIVATE_CANARY',
        '::stop-commands::PRIVATE_CANARY',
        '::error::PRIVATE_CANARY',
      ].join('\n'),
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(annotation(9, 'none'));
    expect(run.stderr).toBe('');
  });

  it.each([
    ['indented', ' verify-stendar: indented'],
    [
      'quoted in echoed source',
      '  throw new Error(`verify-stendar requires Node ${major}, the major version in .nvmrc, received ${value}`);',
    ],
    ['after other text', 'note Refusing to remove unverified scratch path: /PRIVATE_CANARY'],
    ['after a carriage return', 'PRIVATE_CANARY\rverify-stendar: hidden'],
  ])('does not recognise a refusal phrase %s because it does not start a line', (_name, line) => {
    const run = classify(['9'], `${line}\n`);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(annotation(9, 'none'));
  });

  it('does not recognise a Node runtime rejection without its full fixed prefix', () => {
    const run = classify(
      ['9'],
      'Error: verify-stendar requires Node 26, the major version in .nvmrc\n',
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(annotation(9, 'none'));
  });

  it('classifies large and non-UTF-8 helper output without echoing it', () => {
    const run = classify(
      ['3'],
      Buffer.concat([
        Buffer.from(`${'PRIVATE_CANARY '.repeat(400_000)}\n`),
        Buffer.from([0xff, 0xfe, 0x0a]),
        Buffer.from('Refusing to remove unverified scratch path: /x\n'),
      ]),
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(annotation(3, 'scratch-cleanup-refused'));
  });

  it.each([[[]], [['0']], [['256']], [['01']], [['1', '2']], [['PRIVATE_CANARY']], [['-1']]])(
    'refuses the invalid exit arguments %j without printing an annotation',
    (args) => {
      const run = classify(args, 'verify-stendar: refused\n');
      expect(run.status).toBe(2);
      expect(run.stdout).toBe('');
      expect(run.stderr).toBe('');
    },
  );
});

describe('CI diagnostic workflow boundary', () => {
  it('does not authorize a preexisting artifact when Node fails before the sanitizer starts', () => {
    const f = fixture();
    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    mkdirSync(join(f.root, 'stendar-verifier-diagnostics'));
    writeFileSync(f.output, 'PRIVATE_CANARY');
    const githubOutput = join(f.root, 'github-output');
    writeFileSync(githubOutput, '');
    const execution = spawnSync('/bin/bash', ['-c', step('verifier_diagnostics').run], {
      encoding: 'utf8',
      cwd: new URL('../../', import.meta.url).pathname,
      env: {
        ...isolatedChildEnvironment(),
        RUNNER_TEMP: f.root,
        GITHUB_OUTPUT: githubOutput,
        PATH: `${bin}${delimiter}${commandPath}`,
      },
    });
    expect(execution.status).toBe(1);
    expect(readFileSync(githubOutput, 'utf8')).toBe('');
    expect(execution.stdout).not.toContain('PRIVATE_CANARY');
    expect(readFileSync(f.output, 'utf8')).toBe('PRIVATE_CANARY');
  });
  it('preserves the verifier exit and numeric duration while replacing raw stdout and stderr with one fixed annotation', () => {
    const f = fixtureWithoutExecutionRecord();
    const execution = runVerifierStep({
      root: f.root,
      verifier: 'printf "PRIVATE_CANARY\\n"\nprintf "PRIVATE_CANARY\\n" >&2\nexit 17\n',
    });
    expect(execution.status).toBe(17);
    expect(execution.stdout).toBe(annotation(17, 'none'));
    expect(execution.stderr).toBe('');
    const recorded = Schema.decodeUnknownSync(executionRecord, { onExcessProperty: 'error' })(
      JSON.parse(readFileSync(join(f.root, 'stendar-verifier-execution.json'), 'utf8')),
    );
    expect(recorded.exitCode).toBe(17);
    expect(statSync(join(f.root, 'stendar-verifier-execution.json')).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['a passing verifier', 0, 2],
    ['a failing verifier', 17, 17],
  ])(
    'keeps the verifier step failing with any verifier exit preserved when the record write fails after %s',
    (_name, verifierExit, status) => {
      const f = fixture();
      const record = join(f.root, 'stendar-verifier-execution.json');
      const existing = readFileSync(record, 'utf8');
      const execution = runVerifierStep({ root: f.root, verifier: `exit ${verifierExit}\n` });
      expect(execution.status).toBe(status);
      expect(execution.stderr).toBe('');
      expect(execution.stdout).not.toContain('PRIVATE_CANARY');
      const [published, ...rest] = execution.stdout.split('\n');
      expect(parseOutput(published ?? '').exits).toEqual({ diagnostics: 2 });
      expect(rest.join('\n')).toBe(verifierExit === 0 ? '' : annotation(verifierExit, 'none'));
      expect(readFileSync(record, 'utf8')).toBe(existing);
    },
  );

  it('does not follow or overwrite an existing execution-record symlink', () => {
    const f = fixture();
    const privateFile = join(f.root, 'private-key');
    writeFileSync(privateFile, 'PRIVATE_CANARY');
    unlinkSync(join(f.root, 'stendar-verifier-execution.json'));
    symlinkSync(privateFile, join(f.root, 'stendar-verifier-execution.json'));
    const run = spawnSync(
      process.execPath,
      [
        new URL('../ci/verification-diagnostics.ts', import.meta.url).pathname,
        '--record-execution',
        '17',
        '1200',
      ],
      { encoding: 'utf8', env: { ...isolatedChildEnvironment(), RUNNER_TEMP: f.root } },
    );
    expect(run.status).toBe(2);
    expect(run.stderr).toBe('');
    expect(run.stdout).not.toContain('PRIVATE_CANARY');
    expect(readFileSync(privateFile, 'utf8')).toBe('PRIVATE_CANARY');
  });

  it.each([
    ['a valid report', undefined, false, 0, 'sanitized=1\n'],
    ['a malformed report', 'PRIVATE_CANARY', false, 1, ''],
    ['an unsafe artifact destination', 'PRIVATE_CANARY', true, 2, ''],
  ])(
    'gates the upload marker on successful sanitization after verifier failure for %s',
    (_name, report, unsafe, status, marker) => {
      const f = fixture();
      const githubOutput = join(f.root, 'github-output');
      writeFileSync(githubOutput, '');
      if (report !== undefined) writeFileSync(join(f.evidence, 'summary.json'), report);
      if (unsafe) symlinkSync(f.evidence, join(f.root, 'stendar-verifier-diagnostics'));
      const diagnostic = step('verifier_diagnostics');
      const execution = spawnSync('bash', ['-c', diagnostic.run], {
        cwd: new URL('../../', import.meta.url).pathname,
        encoding: 'utf8',
        env: {
          PATH: commandPath,
          HOME: f.root,
          RUNNER_TEMP: f.root,
          VERIFIER_OUTCOME: 'failure',
          GITHUB_OUTPUT: githubOutput,
        },
      });
      expect(execution.status).toBe(status);
      expect(execution.stderr).toBe('');
      expect(execution.stdout).not.toContain('PRIVATE_CANARY');
      expect(readFileSync(githubOutput, 'utf8')).toBe(marker);
      expect(diagnostic.if).toBe('always()');
      const upload = steps().find((s) => s.name === 'Upload allowlisted verifier diagnostics');
      expect(upload?.if).toBe("always() && steps.verifier_diagnostics.outputs.sanitized == '1'");
      expect(object(upload?.with).path).toBe(
        '${{ runner.temp }}/stendar-verifier-diagnostics/summary.json',
      );
      expect(object(upload?.with)['if-no-files-found']).toBe('error');
      expect(existsSync(f.output)).toBe(true);
    },
  );
});
