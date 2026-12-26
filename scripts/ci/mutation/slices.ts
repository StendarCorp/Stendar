import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

interface DeclarationRange {
  readonly path: string;
  readonly from: string | undefined;
  readonly before: string | undefined;
}

type MutateTarget = string | DeclarationRange;

interface MutationSlice {
  readonly mutate: readonly [MutateTarget, ...MutateTarget[]];
  readonly tests: readonly [string, ...string[]];
  readonly excludeCompilerTests?: boolean;
  readonly testsInstrumentationBreaks: readonly string[];
  readonly sourcePackages: readonly string[];
  readonly dryRunMinutes: number;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));

const declaredName = (statement: ts.Statement): string | undefined => {
  if (ts.isVariableStatement(statement)) {
    const [declaration] = statement.declarationList.declarations;
    return declaration !== undefined && ts.isIdentifier(declaration.name)
      ? declaration.name.text
      : undefined;
  }
  return (ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement)) &&
    statement.name !== undefined
    ? statement.name.text
    : undefined;
};

const sourceFile = (path: string): ts.SourceFile =>
  ts.createSourceFile(path, readFileSync(`${root}${path}`, 'utf8'), ts.ScriptTarget.Latest, true);

const lineOf = (file: ts.SourceFile, position: number): number =>
  file.getLineAndCharacterOfPosition(position).line + 1;

const nestedStatement = (outer: ts.Node, name: string): ts.Statement | undefined =>
  ts.forEachChild(outer, (child) =>
    ts.isVariableStatement(child) && declaredName(child) === name
      ? child
      : nestedStatement(child, name),
  );

const boundaryStatement = (file: ts.SourceFile, boundary: string): ts.Statement => {
  const [name, inner, ...deeper] = boundary.split('.');
  const outer =
    deeper.length === 0
      ? file.statements.find((candidate) => declaredName(candidate) === name)
      : undefined;
  const statement =
    outer === undefined || inner === undefined ? outer : nestedStatement(outer, inner);
  if (statement === undefined) {
    throw new Error(
      `${file.fileName} has no declaration named ${boundary}; move the mutation slice boundary to a top-level declaration it has, or to outer.inner for a variable declared inside one`,
    );
  }
  return statement;
};

const lineRange = (range: DeclarationRange): string => {
  const file = sourceFile(range.path);
  const startOf = (boundary: string): number =>
    lineOf(file, boundaryStatement(file, boundary).getStart(file));
  const first = range.from === undefined ? 1 : startOf(range.from);
  const last = range.before === undefined ? lineOf(file, file.end) : startOf(range.before) - 1;
  return `${range.path}:${String(first)}-${String(last)}`;
};

export const nodesAcrossBoundary = (input: {
  readonly path: string;
  readonly boundary: string;
}): readonly string[] => {
  const file = sourceFile(input.path);
  const statement = boundaryStatement(file, input.boundary);
  const splitLine = lineOf(file, statement.getStart(file));
  const across: string[] = [];
  for (let node = statement.parent; !ts.isSourceFile(node); node = node.parent) {
    if (
      (ts.isFunctionLike(node) || ts.isBlock(node)) &&
      lineOf(file, node.getStart(file)) < splitLine
    ) {
      across.unshift(`${String(lineOf(file, node.getStart(file)))} ${ts.SyntaxKind[node.kind]}`);
    }
  }
  return across;
};

export const mutatePattern = (target: MutateTarget): string =>
  typeof target === 'string' ? target : lineRange(target);

const secretInput = 'interfaces/cli/src/integration/secret-input.ts';

const secretInputBoundaries = [
  'inlineValueOutsideCommandOptions',
  'rejectsSecretChannel',
  'tracksOpenDescriptors',
  'ReadFileDescriptor',
  'readOwnedChunk',
  'readOwnedChunk.take',
  'EchoLayout',
  'readWaitedLine',
  'ProtectedTerminalMode',
  'inRawTerminalMode',
] as const;

const cliSlice = (mutate: MutationSlice['mutate']): MutationSlice => ({
  mutate,
  tests: ['interfaces/cli/tests/*.test.ts'],
  excludeCompilerTests: true,
  testsInstrumentationBreaks: [
    'interfaces/cli/tests/acceptance-proof.test.ts',
    'interfaces/cli/tests/consent-prompt-guard.test.ts',
    'interfaces/cli/tests/held-process-lock.test.ts',
    'interfaces/cli/tests/proposal-approval-proof.test.ts',
    'interfaces/cli/tests/real-terminal-proofs.test.ts',
    'interfaces/cli/tests/release-version.test.ts',
    'interfaces/cli/tests/terms-text-types.test.ts',
  ],
  sourcePackages: [],
  dryRunMinutes: 60,
});

const secretInputSlices = [undefined, ...secretInputBoundaries].map(
  (from, index): readonly [string, MutationSlice] => [
    `cli-secret-input-${String(index + 1)}`,
    cliSlice([{ path: secretInput, from, before: secretInputBoundaries[index] }]),
  ],
);

export const mutationSlices: ReadonlyMap<string, MutationSlice> = new Map([
  [
    'kernel',
    {
      mutate: [
        'control/src/authority/policy/index.ts',
        'control/src/authority/reservations/index.ts',
        'control/src/authority/reservations/assembly.ts',
        'control/src/authority/capability-controls/index.ts',
      ],
      tests: [
        'control/tests/authority-policy-evaluator.test.ts',
        'control/tests/authority-capability-controls.test.ts',
        'control/tests/authority-policy-properties.test.ts',
        'control/tests/authority-reservation-properties.test.ts',
        'control/tests/authority-reservations.test.ts',
        'control/tests/authority-capability-control-operations.test.ts',
        'control/tests/authority-financial-operation-programs.test.ts',
        'control/tests/coordination-*.test.ts',
        'apps/local-runtime/tests/redesign/authority-standing-authorizations.test.ts',
        'apps/local-runtime/tests/redesign/control-change-capability-controls.test.ts',
        'apps/local-runtime/tests/redesign/coordination-*.test.ts',
      ],
      testsInstrumentationBreaks: [],
      sourcePackages: ['control'],
      dryRunMinutes: 5,
    },
  ],
  [
    'cli-consent-prompt',
    cliSlice([
      'interfaces/cli/src/integration/consent-prompt.ts',
      'interfaces/cli/src/integration/watched-screen.ts',
    ]),
  ],
  [
    'cli-terms-screens',
    cliSlice([
      'interfaces/cli/src/integration/proposal-terms.ts',
      'interfaces/cli/src/integration/terminal-terms.ts',
    ]),
  ],
  ['cli-terms-confirmation', cliSlice(['interfaces/cli/src/integration/terms-confirmation.ts'])],
  ['cli-request-terms', cliSlice(['interfaces/cli/src/integration/curated-request-terms.ts'])],
  ...secretInputSlices,
  [
    'listener',
    {
      mutate: ['apps/local-runtime/src/adapters/client-protocol-listener.ts'],
      tests: ['apps/local-runtime/tests/redesign/client-protocol-listener*.test.ts'],
      testsInstrumentationBreaks: [],
      sourcePackages: [],
      dryRunMinutes: 5,
    },
  ],
  [
    'exchange-evidence',
    {
      mutate: ['features/exchange/src/binding.ts', 'features/exchange/src/interpretation.ts'],
      tests: ['features/exchange/tests/*.test.ts'],
      testsInstrumentationBreaks: ['features/exchange/tests/contract-entrypoints.test.ts'],
      sourcePackages: ['control', 'features/exchange'],
      dryRunMinutes: 5,
    },
  ],
]);

export const reloadsModules = (source: string): boolean => /\bvi\.resetModules\(/u.test(source);

const runsTypeScriptCompiler = (source: string): boolean => source.includes('typescript/bin/tsc');

const testsWhoseSource = (
  matches: (source: string) => boolean,
  slice: MutationSlice,
): readonly string[] =>
  slice.tests
    .flatMap((pattern) => globSync(pattern, { cwd: root }))
    .filter((path) => matches(readFileSync(`${root}${path}`, 'utf8')));

export const testsReloadingModules = (slice: MutationSlice): readonly string[] =>
  testsWhoseSource(reloadsModules, slice);

export const testsRunningTypeScriptCompiler = (slice: MutationSlice): readonly string[] =>
  slice.excludeCompilerTests === true ? testsWhoseSource(runsTypeScriptCompiler, slice) : [];

export const sliceSetting = 'STENDAR_MUTATION_SLICE';

export const selectedMutationSlice = (): {
  readonly name: string;
  readonly slice: MutationSlice;
} => {
  const name = process.env[sliceSetting];
  const slice = name === undefined ? undefined : mutationSlices.get(name);
  if (name === undefined || slice === undefined) {
    throw new Error(
      `${sliceSetting} must name a mutation slice: ${[...mutationSlices.keys()].join(', ')}`,
    );
  }
  return { name, slice };
};
