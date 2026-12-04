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

const notAnswerReads = new Set([
  'drainTypedAhead',
  'inRawTerminalMode',
  'createInterface',
  'question',
]);

const answerPrompts = new Set(
  [
    ...answerReads,
    ...helperEntryPoints,
    ...[...dataEntryReads, ...dataEntryWrappers].map((entry) => entry.scope),
  ].filter((name) => !notAnswerReads.has(name)),
);

const refusalConstructors = new Set(['rejected']);

const refusalShaped = (node: ts.ObjectLiteralExpression): boolean => {
  const names = node.properties.map((property) =>
    property.name !== undefined && ts.isIdentifier(property.name) ? property.name.text : '',
  );
  return names.includes('message') && names.every((name) => name === 'message' || name === 'kind');
};

const inside = (node: ts.Node, ancestor: ts.Node): boolean => {
  for (let parent: ts.Node | undefined = node; parent !== undefined; parent = parent.parent) {
    if (parent === ancestor) return true;
  }
  return false;
};

interface MintedRefusal {
  readonly file: string;
  readonly scope: string;
  readonly refusal: string;
}

const readBindings = (reads: readonly ts.CallExpression[]): Map<string, Set<string>> => {
  const bound = new Map<string, Set<string>>();
  for (const read of reads) {
    for (let parent: ts.Node | undefined = read; parent !== undefined; parent = parent.parent) {
      if (ts.isFunctionLike(parent)) break;
      if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name)) continue;
      const scope = enclosingScope(read);
      bound.set(scope, (bound.get(scope) ?? new Set<string>()).add(parent.name.text));
      break;
    }
  }
  return bound;
};

const mentionsAny = (node: ts.Node, names: ReadonlySet<string>): boolean => {
  if (ts.isIdentifier(node)) return names.has(node.text);
  return ts.forEachChild(node, (child) => (mentionsAny(child, names) ? true : undefined)) ?? false;
};

const mintedWhereAnswersAreRead = (): readonly MintedRefusal[] =>
  sourceFiles(sourceRoot).flatMap((path) => {
    const file = relative(sourceRoot, path).split('\\').join('/');
    if (helperModules.has(file)) return [];
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const reading: ts.CallExpression[] = [];
    const minted: ts.Node[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const called = calledName(node);
        if (called !== undefined && answerPrompts.has(called)) reading.push(node);
        if (called !== undefined && refusalConstructors.has(called)) minted.push(node);
      }
      if (ts.isObjectLiteralExpression(node) && refusalShaped(node)) minted.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    const readingScopes = new Set(reading.map(enclosingScope));
    const bound = readBindings(reading);
    return minted
      .filter((node) => readingScopes.has(enclosingScope(node)))
      .filter((node) => !reading.some((read) => inside(node, read)))
      .filter((node) => !mentionsAny(node, bound.get(enclosingScope(node)) ?? new Set()))
      .map((node) => ({
        file,
        scope: enclosingScope(node),
        refusal: node.getText().replace(/\s+/g, ' '),
      }));
  });

describe('every CLI prompt that refuses the answer it read takes the input still arriving first', () => {
  it('builds no refusal of its own where it reads a terminal answer, so each one leaves through the drained refusal', () => {
    expect(mintedWhereAnswersAreRead()).toEqual([]);
  });
});
