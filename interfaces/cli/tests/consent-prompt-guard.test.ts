import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { consentSites, type ConsentRouteStep } from './consent-inventory.js';

const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));

const helperModules = new Set(['integration/consent-prompt.ts', 'integration/secret-input.ts']);

const answerReads = new Set([
  'readOwnedProtectedLine',
  'readProtectedLine',
  'readRawTerminalLine',
  'withProtectedTerminalPrompt',
  'echoedAnswerAfterPrompt',
  'drainTypedAhead',
  'inRawTerminalMode',
  'readCommandSecret',
  'createInterface',
  'question',
]);

const helperEntryPoints = new Set(['askConsent', 'askProtectedLine', 'askProtectedChoice']);

interface DataEntryRead {
  readonly file: string;
  readonly scope: string;
  readonly reads: string;
  readonly calledFrom: readonly string[];
}

const dataEntryReads: readonly DataEntryRead[] = [
  {
    file: 'integration/curated.ts',
    scope: 'readBotToken',
    reads: 'the Telegram bot token',
    calledFrom: ['connect', 'tokenReplace'],
  },
  {
    file: 'integration/curated.ts',
    scope: 'readAdmission',
    reads: 'the relay shared secret or admission token',
    calledFrom: ['enable'],
  },
  {
    file: 'integration/execute.ts',
    scope: 'runPrepared',
    reads: 'a command secret',
    calledFrom: ['program'],
  },
  {
    file: 'integration/login-passphrase.ts',
    scope: 'readLoginPassphrase',
    reads: 'the login passphrase',
    calledFrom: ['connectCuratedRuntime', 'runPrepared', 'readNewLoginPassphrase'],
  },
  {
    file: 'integration/unlock-passphrase.ts',
    scope: 'prompted',
    reads: 'the unlock passphrase',
    calledFrom: ['fromTerminal'],
  },
  {
    file: 'integration/curated-connections.ts',
    scope: 'protectedLine',
    reads: 'the Coinbase API key name and each line of the Coinbase EC private key',
    calledFrom: ['terminalAnswer', 'readPemLines'],
  },
  {
    file: 'integration/curated-connections.ts',
    scope: 'terminalKey',
    reads: 'the Coinbase EC private key',
    calledFrom: ['readKey'],
  },
];

const dataEntryWrappers: readonly DataEntryRead[] = [
  {
    file: 'integration/curated-connections.ts',
    scope: 'terminalAnswer',
    reads: 'the Coinbase API key name through protectedLine',
    calledFrom: ['promptedKeyName'],
  },
];

const sourceFiles = (directory: string): readonly string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });

const functionName = (fn: ts.Node): string | undefined => {
  if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) {
    return fn.name !== undefined && ts.isIdentifier(fn.name) ? fn.name.text : undefined;
  }
  const holder = fn.parent;
  if (
    (ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder)) &&
    ts.isIdentifier(holder.name)
  ) {
    return holder.name.text;
  }
  return undefined;
};

const enclosingScope = (node: ts.Node): string => {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (!ts.isFunctionLike(parent)) continue;
    const name = functionName(parent);
    if (name !== undefined) return name;
  }
  return '<module>';
};

const calledName = (call: ts.CallExpression): string | undefined => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
};

interface CallSite {
  readonly file: string;
  readonly scope: string;
  readonly called: string;
  readonly context: string;
}

const caseLabels = (node: ts.Node): string => {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return '';
    if (!ts.isCaseClause(parent)) continue;
    const clauses = parent.parent.clauses;
    const labels: string[] = [];
    for (let at = clauses.indexOf(parent); at >= 0; at -= 1) {
      const clause = clauses[at];
      if (clause === undefined || !ts.isCaseClause(clause)) break;
      if (clause !== parent && clause.statements.length > 0) break;
      labels.push(clause.expression.getText());
    }
    return labels.join(' ');
  }
  return '';
};

const callSites = (): readonly CallSite[] =>
  sourceFiles(sourceRoot).flatMap((path) => {
    const file = relative(sourceRoot, path).split('\\').join('/');
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const found: CallSite[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const called = calledName(node);
        if (called !== undefined) {
          found.push({
            file,
            scope: enclosingScope(node),
            called,
            context: `${caseLabels(node)} ${node.getText()}`,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  });

const sites = callSites();

const isDataEntry = (site: CallSite): boolean =>
  dataEntryReads.some((entry) => entry.file === site.file && entry.scope === site.scope);

describe('every consent and accept prompt in the CLI reads its answer through the consent helper', () => {
  it('reads a terminal answer outside the helper modules only for the listed secret and data-entry inputs', () => {
    const bypassing = sites.filter(
      (site) => answerReads.has(site.called) && !helperModules.has(site.file) && !isDataEntry(site),
    );

    expect(bypassing).toEqual([]);
  });

  it.each(dataEntryReads)(
    'still reads $reads in $scope of $file, so the data-entry list has no stale entry',
    (entry) => {
      expect(
        sites.some(
          (site) =>
            site.file === entry.file && site.scope === entry.scope && answerReads.has(site.called),
        ),
      ).toBe(true);
    },
  );

  it.each([...dataEntryReads, ...dataEntryWrappers])(
    'calls $scope, which reads $reads, only from its listed callers, so no consent prompt reads its answer through it',
    (entry) => {
      const callers = new Set(
        sites.filter((site) => site.called === entry.scope).map((site) => site.scope),
      );

      expect([...callers].toSorted()).toEqual([...entry.calledFrom].toSorted());
    },
  );

  it('reaches the consent helper on every route the inventory lists', () => {
    const missing = consentSites.flatMap(({ site, route }) =>
      route.flatMap((step, at) => {
        const next = route[at + 1];
        const reaches = (call: CallSite): boolean =>
          call.file === step.file &&
          call.scope === step.scope &&
          (next === undefined
            ? helperEntryPoints.has(call.called)
            : call.called === next.scope &&
              (next.when === undefined || call.context.includes(next.when)));
        return sites.some(reaches)
          ? []
          : [`${site}: ${step.scope} -> ${next?.scope ?? 'a helper entry point'}`];
      }),
    );

    expect(missing).toEqual([]);
  });

  it('reads no answer outside the helper on any step of an inventory route', () => {
    const steps = consentSites.flatMap(({ route }) => route);
    const reading = sites.filter(
      (call) =>
        answerReads.has(call.called) &&
        steps.some((step) => step.file === call.file && step.scope === call.scope),
    );

    expect(reading).toEqual([]);
  });

  it('calls the helper only from the last step of an inventory route', () => {
    const lastSteps = consentSites.flatMap(({ route }) => route.slice(-1));
    const unlisted = sites.filter(
      (call) =>
        helperEntryPoints.has(call.called) &&
        !helperModules.has(call.file) &&
        !lastSteps.some((step) => step.file === call.file && step.scope === call.scope),
    );

    expect(unlisted).toEqual([]);
  });

  it('lists every call into a consent route step, so a new command, proposal kind or setup choice cannot reach the helper unlisted', () => {
    const links = consentSites.flatMap(({ route }) =>
      route
        .slice(1)
        .flatMap((step, at): readonly (readonly [ConsentRouteStep, ConsentRouteStep])[] => {
          const from = route[at];
          return from === undefined ? [] : [[from, step]];
        }),
    );
    const linkedScopes = new Set(links.map(([, step]) => step.scope));
    const unlisted = sites.filter(
      (call) =>
        linkedScopes.has(call.called) &&
        !links.some(
          ([from, step]) =>
            from.file === call.file &&
            from.scope === call.scope &&
            step.scope === call.called &&
            (step.when === undefined || call.context.includes(step.when)),
        ),
    );

    expect(unlisted).toEqual([]);
  });

  it('lists a concrete site for every proposal kind that requests decide can accept', () => {
    const source = ts.createSourceFile(
      'curated.ts',
      readFileSync(join(sourceRoot, 'integration/curated.ts'), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const kinds: string[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'acceptanceKinds' &&
        node.initializer !== undefined &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        for (const property of node.initializer.properties) {
          if (property.name !== undefined && ts.isIdentifier(property.name)) {
            kinds.push(property.name.text);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    expect(kinds.length).toBeGreaterThan(0);
    expect(consentSites.flatMap((site) => site.proposalKind ?? []).toSorted()).toEqual(
      kinds.toSorted(),
    );
  });
});

describe('every consent screen and page layout decides fit with one predicate', () => {
  it('counts rows against the screen only inside readableAfterResize', () => {
    const counting = sites
      .filter((site) => ['fitsOnScreen', 'readableOnScreen'].includes(site.called))
      .map(({ file, scope, called }) => ({ file, scope, called }));

    expect(counting).toEqual([
      { file: 'integration/terminal-terms.ts', scope: 'readableOnScreen', called: 'fitsOnScreen' },
      {
        file: 'integration/terminal-terms.ts',
        scope: 'readableAfterResize',
        called: 'fitsOnScreen',
      },
      {
        file: 'integration/terminal-terms.ts',
        scope: 'readableAfterResize',
        called: 'readableOnScreen',
      },
    ]);
  });
});

const notAnswerReads = new Set(['inRawTerminalMode', 'createInterface', 'question']);

const answerPrompts = new Set(
  [
    ...answerReads,
    ...helperEntryPoints,
    ...[...dataEntryReads, ...dataEntryWrappers].map((entry) => entry.scope),
  ].filter((name) => !notAnswerReads.has(name)),
);

const promptReads = (): ReadonlySet<string> => {
  const reads = new Set(answerPrompts);
  for (let added = reads.size, before = 0; added !== before; added = reads.size) {
    before = reads.size;
    for (const wrapper of sites.filter(
      (site) => reads.has(site.called) && site.scope !== '<module>',
    )) {
      reads.add(wrapper.scope);
    }
  }
  return reads;
};

const promptReadNames = promptReads();

const refusalConstructors = new Set(['rejected']);

const readEndingText = new Set(['unfinishedLineMessage']);

const refusalShaped = (node: ts.ObjectLiteralExpression): boolean => {
  const names = node.properties.map((property) =>
    property.name !== undefined && ts.isIdentifier(property.name) ? property.name.text : '',
  );
  return names.includes('message') && names.every((name) => name === 'message' || name === 'kind');
};

const refusalLike = (node: ts.Node): boolean => {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
    return refusalLike(node.expression);
  if (ts.isObjectLiteralExpression(node)) return refusalShaped(node);
  if (!ts.isCallExpression(node)) return false;
  const called = calledName(node);
  return called !== undefined && refusalConstructors.has(called);
};

const refusalMessage = (node: ts.Node): ts.Expression | undefined => {
  if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (
        ts.isPropertyAssignment(property) &&
        ts.isIdentifier(property.name) &&
        property.name.text === 'message'
      ) {
        return property.initializer;
      }
    }
    return undefined;
  }
  return ts.isCallExpression(node) ? node.arguments[0] : undefined;
};

const forwardsTheRead = (node: ts.Node, bound: ReadonlySet<string>): boolean => {
  const value = refusalMessage(node);
  if (value === undefined) return false;
  if (ts.isIdentifier(value)) return bound.has(value.text);
  if (ts.isPropertyAccessExpression(value)) {
    return (
      value.name.text === 'message' &&
      ts.isIdentifier(value.expression) &&
      bound.has(value.expression.text)
    );
  }
  if (ts.isCallExpression(value)) {
    const called = calledName(value);
    return (
      called !== undefined &&
      readEndingText.has(called) &&
      value.arguments.some((argument) => ts.isIdentifier(argument) && bound.has(argument.text))
    );
  }
  return false;
};

const insideArgumentsOf = (node: ts.Node, call: ts.CallExpression): boolean => {
  for (let parent: ts.Node | undefined = node; parent !== undefined; parent = parent.parent) {
    if (parent === call) return true;
    if (ts.isFunctionLike(parent)) return false;
  }
  return false;
};

const drainedExits = new Set(['refusalAfterProtectedRead', 'refused', 'drained']);

const moduleNames = (source: ts.SourceFile): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const bindings = statement.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) names.add(element.name.text);
      }
      continue;
    }
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      names.add(statement.name.text);
      continue;
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
    }
  }
  return names;
};

const enclosingBody = (node: ts.Node): ts.Node | undefined => {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent;
  }
  return undefined;
};

interface MintedRefusal {
  readonly file: string;
  readonly scope: string;
  readonly refusal: string;
}

const boundByTheRead = (read: ts.CallExpression): string | undefined => {
  for (let parent: ts.Node | undefined = read; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return undefined;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  }
  return undefined;
};

const effectResults = new Set(['succeed', 'fail']);

const returnedAsIs = (node: ts.Node): boolean => {
  for (let child = node, parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isReturnStatement(parent)) return true;
    if (ts.isParenthesizedExpression(parent) || ts.isYieldExpression(parent)) {
      child = parent;
      continue;
    }
    if (ts.isBinaryExpression(parent) && parent.right === child) {
      child = parent;
      continue;
    }
    if (ts.isCallExpression(parent)) {
      const called = calledName(parent);
      if (called === undefined || !effectResults.has(called)) return false;
      child = parent;
      continue;
    }
    return false;
  }
  return false;
};

const afterAReadInTheSameBody = (
  node: ts.Node,
  reads: readonly ts.CallExpression[],
): readonly ts.CallExpression[] =>
  reads.filter((read) => enclosingBody(read) === enclosingBody(node) && node.pos > read.pos);

const stepAccepted = 'answered';

const outcomeUnions = ['ConsentOutcome', 'ConsentRefusal', 'StepOutcome'];

const consentOutcomes = (): ReadonlySet<string> => {
  const path = join(sourceRoot, 'integration/consent-prompt.ts');
  const source = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isTypeAliasDeclaration(node) &&
      outcomeUnions.includes(node.name.text) &&
      ts.isUnionTypeNode(node.type)
    ) {
      for (const member of node.type.types) {
        if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) {
          names.add(member.literal.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
};

const outcomeNames = consentOutcomes();

const mintedWhereAnswersAreRead = (): readonly MintedRefusal[] =>
  sourceFiles(sourceRoot).flatMap((path) => {
    const file = relative(sourceRoot, path).split('\\').join('/');
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const declared = moduleNames(source);
    const reading: ts.CallExpression[] = [];
    const draining: ts.CallExpression[] = [];
    const minted: ts.Node[] = [];
    const refusalConstants = new Set<string>();
    const refusingHelpers = new Set<string>();
    const drainingScopes = new Set<string>();
    const returned: ts.Identifier[] = [];
    const outcomes: ts.StringLiteral[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const called = calledName(node);
        if (called !== undefined && promptReadNames.has(called) && declared.has(called)) {
          reading.push(node);
        }
        if (called !== undefined && drainedExits.has(called)) {
          drainingScopes.add(enclosingScope(node));
          draining.push(node);
        }
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        refusalLike(node.initializer)
      ) {
        refusalConstants.add(node.name.text);
      }
      if (refusalLike(node)) {
        minted.push(node);
        const scope = enclosingScope(node);
        if (scope !== '<module>' && declared.has(scope)) refusingHelpers.add(scope);
      }
      if (ts.isReturnStatement(node) && node.expression !== undefined) {
        const value = ts.isYieldExpression(node.expression)
          ? (node.expression.expression ?? node.expression)
          : node.expression;
        if (ts.isIdentifier(value) && refusalConstants.has(value.text)) returned.push(value);
        if (
          ts.isStringLiteral(value) &&
          outcomeNames.has(value.text) &&
          value.text !== stepAccepted
        ) {
          outcomes.push(value);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    const forwarded = (node: ts.Node, reads: readonly ts.CallExpression[]): boolean =>
      forwardsTheRead(
        node,
        new Set([...reads, ...draining].flatMap((read) => boundByTheRead(read) ?? [])),
      );
    const throughAHelper = minted
      .map((node) => enclosingScope(node))
      .filter((scope) => refusingHelpers.has(scope) && !drainingScopes.has(scope));
    const helperCalls: ts.CallExpression[] = [];
    const findCalls = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const called = calledName(node);
        if (called !== undefined && throughAHelper.includes(called) && returnedAsIs(node)) {
          helperCalls.push(node);
        }
      }
      ts.forEachChild(node, findCalls);
    };
    findCalls(source);
    const built = helperModules.has(file) ? [] : [...minted, ...returned, ...helperCalls];
    return [...new Set([...built, ...outcomes])]
      .map((node) => ({ node, reads: afterAReadInTheSameBody(node, reading) }))
      .filter(({ reads }) => reads.length > 0)
      .filter(({ node }) => !reading.some((read) => insideArgumentsOf(node, read)))
      .filter(({ node, reads }) => !forwarded(node, reads))
      .map(({ node }) => ({
        file,
        scope: enclosingScope(node),
        refusal: node.getText().replace(/\s+/gu, ' '),
      }));
  });

describe('every CLI prompt that refuses the answer it read takes the input still arriving first', () => {
  it('builds no refusal of its own where it reads a terminal answer, so each one leaves through the drained refusal', () => {
    expect(mintedWhereAnswersAreRead()).toEqual([]);
  });
});
