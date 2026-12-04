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

const readlineReads = new Set(['createInterface', 'question']);

const nothingReadWitness = 'nothingReadBeforeThePrompt';

interface WitnessClaim {
  readonly file: string;
  readonly scope: string;
  readonly says: string;
}

const claimsNothingWasRead: readonly WitnessClaim[] = [
  {
    file: 'integration/ceremony.ts',
    scope: 'chosenWithoutAPrompt',
    says: 'setup took the install profile from a flag, a record, or a terminal without the agent marker, so no prompt read it',
  },
  {
    file: 'integration/ceremony.ts',
    scope: 'refusedWithoutAProfilePrompt',
    says: 'setup took the install profile from a flag or a record, so no prompt read it',
  },
  {
    file: 'integration/consent-prompt.ts',
    scope: 'answeredStep',
    says: 'the terminal is too small for this step, so its prompt was never written',
  },
  {
    file: 'integration/consent-prompt.ts',
    scope: 'askConsent',
    says: 'stderr is not a terminal and no step was shown',
  },
  {
    file: 'integration/consent-prompt.ts',
    scope: 'refusedBeforeTheLine',
    says: 'the prompt line does not fit, or its output is not a terminal, so it was never written',
  },
  {
    file: 'integration/curated-connections.ts',
    scope: 'missingKeySource',
    says: 'the command named no place to read the private key from',
  },
  {
    file: 'integration/curated-connections.ts',
    scope: 'terminalKey',
    says: 'the terminal gave no raw mode, so the key prompt was never written',
  },
  {
    file: 'integration/curated-connections.ts',
    scope: 'answersFor',
    says: 'stdin is not a terminal, so the key name prompt was never written',
  },
  {
    file: 'integration/login-passphrase.ts',
    scope: 'refusedBeforeThePrompt',
    says: 'no controlling terminal opened, so the confirmation prompt was never written',
  },
];

const witnessClaims = (): readonly { readonly file: string; readonly scope: string }[] =>
  sourceFiles(sourceRoot).flatMap((path) => {
    const file = relative(sourceRoot, path).split('\\').join('/');
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const found: { readonly file: string; readonly scope: string }[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && calledName(node) === nothingReadWitness) {
        found.push({ file, scope: enclosingScope(node) });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  });

const claimKey = (claim: { readonly file: string; readonly scope: string }): string =>
  `${claim.file} ${claim.scope}`;

describe('the witness that no prompt read the terminal is claimed only where this list says why', () => {
  it('claims it in no scope the list leaves out, so a refusal after a read cannot borrow it', () => {
    const listed = new Set(claimsNothingWasRead.map(claimKey));
    const unlisted = [...new Set(witnessClaims().map(claimKey))].filter(
      (claim) => !listed.has(claim),
    );

    expect(unlisted).toEqual([]);
  });

  it.each(claimsNothingWasRead)(
    'still claims in $scope of $file that $says, so the list has no stale entry',
    (claim) => {
      expect(witnessClaims().map(claimKey)).toContain(claimKey(claim));
    },
  );

  it('names only readers the sources still call, and no readline reader at all, so the reader list has no stale entry', () => {
    const called = new Set(sites.map((site) => site.called));
    const stale = [...answerReads].filter((name) => !called.has(name) && !readlineReads.has(name));

    expect({ stale, readline: [...readlineReads].filter((name) => called.has(name)) }).toEqual({
      stale: [],
      readline: [],
    });
  });
});

const drainedWitness = 'nothingUnreadByTheRead';

interface DrainedMark {
  readonly scope: string;
  readonly says: string;
  readonly calledFrom?: readonly string[];
}

const marksNothingLeftUnread: readonly DrainedMark[] = [
  {
    scope: 'readEnded',
    says: 'the terminal input ended, so nothing is left to read',
  },
  {
    scope: 'pastLimitLine',
    says: 'discardedPastLimit read past the limit to the end of the line and then until the terminal was quiet',
    calledFrom: ['scanProtectedLine'],
  },
  {
    scope: 'echoedRefusal',
    says: 'the echoed read ended, failed, or drained past its limit until the terminal was quiet',
    calledFrom: ['echoedPastLimit', 'echoedLine'],
  },
  {
    scope: 'untilQuiet',
    says: 'the drain read the terminal until it was quiet, or gave up while input kept arriving',
  },
  {
    scope: 'drainedAfterInterrupt',
    says: 'the drain read the terminal after Ctrl-C until it was quiet',
  },
  {
    scope: 'refusedAfterTheRead',
    says: 'the held terminal mode drained the terminal until it was quiet',
  },
  {
    scope: 'cancelled',
    says: 'the held terminal mode drained the terminal until it was quiet',
  },
];

const markScope = (node: ts.Node): string => {
  let outermost = '<module>';
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    const name = ts.isFunctionLike(parent)
      ? functionName(parent)
      : ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)
        ? parent.name.text
        : undefined;
    if (name !== undefined) outermost = name;
  }
  return outermost;
};

const drainedMarks = (): readonly string[] => {
  const path = join(sourceRoot, 'integration/secret-input.ts');
  const source = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const namesTheWitness =
      ts.isIdentifier(node) &&
      node.text === drainedWitness &&
      !(ts.isVariableDeclaration(node.parent) && node.parent.name === node);
    const marksDrained =
      ts.isNewExpression(node) &&
      node.expression.getText() === 'SettledRefusal' &&
      node.arguments?.[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === 'drained';
    if (namesTheWitness || marksDrained) found.push(markScope(node));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

const secretInputSites = sites.filter((site) => site.file === 'integration/secret-input.ts');

describe('a refusal says the read left nothing unread only where a read ended or drained the terminal', () => {
  it('marks nothing left unread in no scope the list leaves out, so a refusal that drained nothing cannot claim it', () => {
    const listed = new Set(marksNothingLeftUnread.map((mark) => mark.scope));

    expect([...new Set(drainedMarks())].filter((scope) => !listed.has(scope))).toEqual([]);
  });

  it.each(marksNothingLeftUnread)(
    'still marks nothing left unread in $scope because $says, so the list has no stale entry',
    (mark) => {
      expect(drainedMarks()).toContain(mark.scope);
    },
  );

  it.each(marksNothingLeftUnread.filter((mark) => mark.calledFrom !== undefined))(
    'calls $scope only from its listed callers, each of which ended or drained the read first',
    (mark) => {
      const callers = new Set(
        secretInputSites.filter((site) => site.called === mark.scope).map((site) => site.scope),
      );

      expect([...callers].toSorted()).toEqual([...(mark.calledFrom ?? [])].toSorted());
    },
  );
});

const witnessConstructors = [
  'nothingReadBeforeThePrompt',
  'nothingReadAtTheTerminal',
  'nothingReadOffTheTerminal',
];

const knownWitnessWrappers = [
  'refusedBeforeTheLine',
  'refusedBeforeThePrompt',
  'refusedWithoutAProfilePrompt',
  'missingKeySource',
  'chosenWithoutAPrompt',
];

interface PlacedCall {
  readonly file: string;
  readonly scope: string;
  readonly outermost: string;
  readonly called: string;
  readonly start: number;
  readonly end: number;
  readonly loop: { readonly start: number; readonly end: number } | undefined;
  readonly line: number;
}

const enclosingLoop = (
  node: ts.Node,
): { readonly start: number; readonly end: number } | undefined => {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionLike(parent) && functionName(parent) !== undefined) return undefined;
    if (ts.isIterationStatement(parent, false)) {
      return { start: parent.getStart(), end: parent.getEnd() };
    }
  }
  return undefined;
};

const placedCalls = (): readonly PlacedCall[] =>
  sourceFiles(sourceRoot).flatMap((path) => {
    const file = relative(sourceRoot, path).split('\\').join('/');
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const found: PlacedCall[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const called = calledName(node);
        if (called !== undefined) {
          found.push({
            file,
            scope: enclosingScope(node),
            outermost: markScope(node),
            called,
            start: node.getStart(),
            end: node.getEnd(),
            loop: enclosingLoop(node),
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  });

const closedOver = (
  calls: readonly PlacedCall[],
  seeds: Iterable<string>,
  excluded: ReadonlySet<string>,
): ReadonlySet<string> => {
  const names = new Set(seeds);
  for (let grew = true; grew; ) {
    grew = false;
    for (const call of calls) {
      if (
        names.has(call.called) &&
        call.scope !== '<module>' &&
        !names.has(call.scope) &&
        !excluded.has(call.scope)
      ) {
        names.add(call.scope);
        grew = true;
      }
    }
  }
  return names;
};

const witnessAfterARead = (): {
  readonly producers: ReadonlySet<string>;
  readonly claims: readonly string[];
} => {
  const calls = placedCalls();
  const readers = closedOver(calls, [...answerReads, ...helperEntryPoints], new Set());
  const producers = closedOver(calls, witnessConstructors, readers);
  const scopes = Map.groupBy(calls, (call) => `${call.file} ${call.outermost}`);
  const claims = [...scopes.values()].flatMap((inScope) => {
    const reads = inScope.filter((call) => readers.has(call.called));
    if (reads.length === 0) return [];
    const firstReadEnds = Math.min(...reads.map((read) => read.end));
    return inScope
      .filter((call) => producers.has(call.called))
      .filter(
        (claim) =>
          claim.start >= firstReadEnds ||
          reads.some(
            (read) =>
              claim.loop !== undefined &&
              read.start >= claim.loop.start &&
              read.end <= claim.loop.end,
          ),
      )
      .map((claim) => `${claim.file}:${String(claim.line)} ${claim.outermost} ${claim.called}`);
  });
  return { producers, claims };
};

describe('a witness that nothing was read is never claimed after a terminal read', () => {
  it('finds every known witness wrapper, so a wrapper cannot hide a claim from the check', () => {
    const { producers } = witnessAfterARead();

    expect(knownWitnessWrappers.filter((name) => !producers.has(name))).toEqual([]);
  });

  it('claims no witness after a terminal read in the same function, or in a loop that reads, so a refusal after a read drains the terminal', () => {
    expect(witnessAfterARead().claims).toEqual([]);
  });
});
