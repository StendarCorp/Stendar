import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { parseScript } from '../ci/typescript-source.ts';
import { fieldOf } from '../ci/unknown-fields.ts';
import {
  enumerateWorkspacePackages,
  gitTrackedFiles,
} from '../open-source/check-readiness-classifications.ts';

export const generatedModulePath = 'control/src/resources/log-error-tags.generated.ts';

const sqliteDriver = 'better-sqlite3-multiple-ciphers';
const sqliteDriverHome = 'apps/local-runtime/package.json';
const sqliteCodeSource = 'src/util/constants.cpp';
const sqliteCodeDeclaration = /SetCode\(env, [A-Z_0-9]+, "([A-Z_0-9]+)"\)/gu;
const literalName = /^[A-Za-z][A-Za-z0-9_]*$/u;

export interface LoggedErrorNames {
  readonly names: readonly string[];
  readonly codes: readonly string[];
  readonly sqliteCodes: readonly string[];
}

interface ClassShape {
  readonly file: string;
  readonly line: number;
  readonly className: string;
  readonly base?: string;
  readonly tagged: boolean;
  readonly reads?: string;
  readonly unreadable: readonly string[];
}

export interface SourceShapes {
  readonly classes: readonly ClassShape[];
  readonly names: readonly string[];
  readonly codes: readonly string[];
  readonly problems: readonly string[];
}

const staticText = (node: ts.Node | undefined): string | undefined =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;

const calledName = (expression: ts.Expression): string | undefined => {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
};

const taggedErrorArgument = (expression: ts.Expression): ts.Expression | undefined => {
  if (!ts.isCallExpression(expression)) return undefined;
  const callee = expression.expression;
  const factory =
    calledName(callee)?.endsWith('TaggedError') === true ||
    (ts.isCallExpression(callee) &&
      calledName(callee.expression)?.endsWith('TaggedError') === true);
  return factory ? (expression.arguments[0] ?? expression) : undefined;
};

const extendedExpression = (node: ts.ClassLikeDeclaration): ts.Expression | undefined =>
  node.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]
    ?.expression;

interface MemberWrite {
  readonly member: string;
  readonly value: ts.Expression | undefined;
  readonly target: ts.Expression;
  readonly onThis: boolean;
}

const writtenMemberName = (target: ts.Expression): string | undefined => {
  if (ts.isPropertyAccessExpression(target)) return target.name.text;
  if (ts.isElementAccessExpression(target)) return staticText(target.argumentExpression);
  return undefined;
};

const assigns = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) &&
  node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
  node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;

const assignedMember = (node: ts.Node, members: readonly string[]): MemberWrite | undefined => {
  if (!assigns(node)) return undefined;
  const target = node.left;
  if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) {
    return undefined;
  }
  const member = writtenMemberName(target);
  if (member === undefined || !members.includes(member)) return undefined;
  return {
    member,
    value: node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? node.right : undefined,
    target: target.expression,
    onThis: target.expression.kind === ts.SyntaxKind.ThisKeyword,
  };
};

const unreadableMemberWrite = (node: ts.Node): ts.Expression | undefined => {
  if (!assigns(node)) return undefined;
  const target = node.left;
  return ts.isElementAccessExpression(target) && writtenMemberName(target) === undefined
    ? target.expression
    : undefined;
};

const errorConstructorName = /Error$|^DOMException$/u;

const unwrapped = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) ||
  ts.isParenthesizedExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isTypeAssertionExpression(node)
    ? unwrapped(node.expression)
    : node;

const namesError = (type: ts.TypeNode | undefined, source: ts.SourceFile): boolean => {
  if (type === undefined) return false;
  if (ts.isUnionTypeNode(type)) return type.types.some((member) => namesError(member, source));
  return ts.isTypeReferenceNode(type) && errorConstructorName.test(type.typeName.getText(source));
};

const errorSubclassNames = (parsed: ts.SourceFile): ReadonlySet<string> => {
  const bases = new Map<string, string>();
  const errors = new Set<string>();
  const visit = (node: ts.Node): void => {
    const extended = ts.isClassLike(node) ? extendedExpression(node) : undefined;
    const className = ts.isClassLike(node) ? node.name?.text : undefined;
    if (className !== undefined && extended !== undefined) {
      if (taggedErrorArgument(extended) !== undefined) errors.add(className);
      else if (ts.isIdentifier(extended)) bases.set(className, extended.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  for (const [className, base] of bases) {
    let current: string | undefined = base;
    for (let link = 0; current !== undefined && link < chainLimit; link += 1) {
      if (errorConstructorName.test(current) || errors.has(current)) {
        errors.add(className);
        break;
      }
      current = bases.get(current);
    }
  }
  return errors;
};

const constructsError = (node: ts.Expression, subclasses: ReadonlySet<string>): boolean => {
  if (!ts.isNewExpression(node)) return false;
  const constructed = calledName(node.expression) ?? '';
  return errorConstructorName.test(constructed) || subclasses.has(constructed);
};

const holdsDeclaredError = (
  declaration: ts.VariableDeclaration | ts.ParameterDeclaration,
  parsed: ts.SourceFile,
  subclasses: ReadonlySet<string>,
): boolean => {
  const written = declaration.initializer;
  return (
    namesError(declaration.type, parsed) ||
    (written !== undefined &&
      ((ts.isAsExpression(written) && namesError(written.type, parsed)) ||
        constructsError(unwrapped(written), subclasses)))
  );
};

const plainKeywordTypes: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.StringKeyword,
  ts.SyntaxKind.NumberKeyword,
  ts.SyntaxKind.BooleanKeyword,
  ts.SyntaxKind.BigIntKeyword,
  ts.SyntaxKind.SymbolKeyword,
  ts.SyntaxKind.UndefinedKeyword,
  ts.SyntaxKind.NullKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.NeverKeyword,
]);

const memberNameText = (name: ts.PropertyName): string | undefined => {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return staticText(name.expression);
  return undefined;
};

const declaresName = (member: ts.TypeElement): boolean => {
  if (member.name === undefined) return ts.isIndexSignatureDeclaration(member);
  const text = memberNameText(member.name);
  return text === 'name' || (text === undefined && ts.isComputedPropertyName(member.name));
};

const namesPlainType = (type: ts.TypeNode): boolean => {
  if (plainKeywordTypes.has(type.kind)) return true;
  if (ts.isLiteralTypeNode(type)) return true;
  if (ts.isTypeLiteralNode(type)) return !type.members.some(declaresName);
  if (ts.isArrayTypeNode(type)) return namesPlainType(type.elementType);
  if (ts.isTupleTypeNode(type)) {
    return type.elements.every(
      (element) => !ts.isNamedTupleMember(element) && namesPlainType(element),
    );
  }
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) {
    return type.types.every(namesPlainType);
  }
  if (ts.isParenthesizedTypeNode(type) || ts.isTypeOperatorNode(type)) {
    return namesPlainType(type.type);
  }
  return false;
};

const holdsPlainValue = (
  declaration: ts.VariableDeclaration | ts.ParameterDeclaration,
): boolean => {
  const written = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  const literal =
    written !== undefined &&
    (ts.isObjectLiteralExpression(unwrapped(written)) ||
      ts.isArrayLiteralExpression(unwrapped(written)));
  const declared = declaration.type;
  if (declared === undefined) return literal;
  return namesPlainType(declared) || (literal && ts.isTypeLiteralNode(declared));
};

const otherBinding = (node: ts.Node): ts.Identifier | undefined => {
  if (ts.isBindingElement(node)) return ts.isIdentifier(node.name) ? node.name : undefined;
  if (ts.isImportClause(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
    return node.name;
  }
  if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) return node.name;
  if (ts.isImportEqualsDeclaration(node) || ts.isEnumDeclaration(node)) return node.name;
  return undefined;
};

interface ErrorHoldingLocals {
  readonly errors: ReadonlySet<string>;
  readonly plainValues: ReadonlySet<string>;
}

const errorHoldingLocals = (
  parsed: ts.SourceFile,
  subclasses: ReadonlySet<string>,
): ErrorHoldingLocals => {
  const errors = new Set<string>();
  const plain = new Set<string>();
  const unclassified = new Set<string>();
  const visit = (node: ts.Node): void => {
    const caught = ts.isCatchClause(node) ? node.variableDeclaration?.name : undefined;
    if (caught !== undefined && ts.isIdentifier(caught)) errors.add(caught.text);
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
      if (holdsDeclaredError(node, parsed, subclasses)) errors.add(node.name.text);
      else if (holdsPlainValue(node)) plain.add(node.name.text);
      else unclassified.add(node.name.text);
    }
    const bound = otherBinding(node);
    if (bound !== undefined) unclassified.add(bound.text);
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  const plainValues = new Set(
    [...plain].filter((name) => !errors.has(name) && !unclassified.has(name)),
  );
  return { errors, plainValues };
};

const comparedName = (node: ts.Node): string | undefined => {
  if (!ts.isBinaryExpression(node)) return undefined;
  const equality =
    node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken;
  if (!equality) return undefined;
  const named = (side: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(side) && side.name.text === 'name';
  if (named(node.left)) return staticText(node.right);
  if (named(node.right)) return staticText(node.left);
  return undefined;
};

const writtenBagMember = (property: ts.ObjectLiteralElementLike): string | undefined =>
  (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
  (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
    ? property.name.text
    : undefined;

const assignedLiterals = (
  argument: ts.Expression,
  member: string,
): readonly (ts.Expression | undefined)[] =>
  ts.isObjectLiteralExpression(argument)
    ? argument.properties
        .filter((property) => writtenBagMember(property) === member)
        .map((property) => (ts.isPropertyAssignment(property) ? property.initializer : undefined))
    : [];

const unreadableBag = (argument: ts.Expression): ts.Node | undefined =>
  ts.isObjectLiteralExpression(argument)
    ? argument.properties.find(
        (property) => ts.isSpreadAssignment(property) || writtenBagMember(property) === undefined,
      )
    : argument;

export function errorShapesOf(file: string, source: string): SourceShapes {
  const parsed = parseScript(file, source);
  if (parsed === undefined) return { classes: [], names: [], codes: [], problems: [] };
  const classes: ClassShape[] = [];
  const names: string[] = [];
  const codes: string[] = [];
  const problems: string[] = [];
  const place = (node: ts.Node): string =>
    `${file}:${String(parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1)}`;
  const unreadable = (node: ts.Node, shape: string): string =>
    `${place(node)} builds ${shape} from an expression this check cannot read. The daemon log classifies a logged failure by that name, so write it as a plain string literal.`;
  const literal = (value: ts.Expression | undefined): string | undefined => {
    const text = staticText(value);
    return text !== undefined && literalName.test(text) ? text : undefined;
  };
  const readClass = (node: ts.ClassLikeDeclaration): void => {
    const extended = extendedExpression(node);
    const taggedArgument = extended === undefined ? undefined : taggedErrorArgument(extended);
    const unread: string[] = [];
    let tagValue: string | undefined;
    let nameValue: string | undefined;
    const classify = (holder: ts.Node, member: string, value: ts.Expression | undefined): void => {
      const text = literal(value);
      if (text === undefined) {
        if (member !== 'code') unread.push(unreadable(holder, `the ${member} of an error`));
        return;
      }
      if (member === 'name') nameValue = text;
      else if (member === 'code') codes.push(text);
      else tagValue = text;
    };
    if (taggedArgument !== undefined) classify(node, '_tag', taggedArgument);
    for (const member of node.members) {
      const named =
        ts.isPropertyDeclaration(member) ||
        ts.isGetAccessorDeclaration(member) ||
        ts.isSetAccessorDeclaration(member);
      if (!named || (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) !== 0) {
        continue;
      }
      const key = member.name.getText(parsed);
      if (key !== 'name' && key !== '_tag' && key !== 'code') continue;
      const written = ts.isPropertyDeclaration(member) ? member.initializer : undefined;
      if (written === undefined && ts.isPropertyDeclaration(member)) continue;
      classify(member, key, written);
    }
    const readBody = (child: ts.Node): void => {
      if (child !== node && ts.isClassLike(child)) return;
      const assigned = assignedMember(child, ['name', '_tag', 'code']);
      if (assigned?.onThis === true) classify(child, assigned.member, assigned.value);
      ts.forEachChild(child, readBody);
    };
    ts.forEachChild(node, readBody);
    const reads = tagValue ?? nameValue;
    classes.push({
      file,
      line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
      className: node.name?.text ?? '',
      ...(extended !== undefined && ts.isIdentifier(extended) ? { base: extended.text } : {}),
      tagged: taggedArgument !== undefined,
      ...(reads === undefined ? {} : { reads }),
      unreadable: unread,
    });
  };
  const subclasses = errorSubclassNames(parsed);
  const locals = errorHoldingLocals(parsed, subclasses);
  const holdsError = (node: ts.Expression): boolean => {
    if (ts.isAsExpression(node) && namesError(node.type, parsed)) return true;
    const target = unwrapped(node);
    return (
      constructsError(target, subclasses) ||
      (ts.isIdentifier(target) && locals.errors.has(target.text))
    );
  };
  const holdsPlainLocal = (node: ts.Expression): boolean => {
    const target = unwrapped(node);
    return ts.isIdentifier(target) && locals.plainValues.has(target.text);
  };
  const takesName = (node: ts.Expression): boolean => ts.isNewExpression(node) || holdsError(node);
  const read = (node: ts.Node): void => {
    if (ts.isClassLike(node)) readClass(node);
    const assigned = assignedMember(node, ['name', 'code']);
    if (assigned !== undefined && !assigned.onThis) {
      const written = literal(assigned.value);
      if (written !== undefined && assigned.member === 'name') names.push(written);
      else if (written !== undefined) codes.push(written);
      else if (
        assigned.member === 'name' &&
        (holdsError(assigned.target) || !holdsPlainLocal(assigned.target))
      ) {
        problems.push(unreadable(node, 'the name of an error'));
      }
    }
    const opaqueMember = unreadableMemberWrite(node);
    if (opaqueMember !== undefined && holdsError(opaqueMember)) {
      problems.push(unreadable(node, 'the name of an error'));
    }
    const compared = comparedName(node);
    if (compared !== undefined) names.push(compared);
    if (ts.isNewExpression(node) && calledName(node.expression) === 'DOMException') {
      const given = node.arguments?.[1];
      const exception = given === undefined ? undefined : literal(given);
      if (exception !== undefined) names.push(exception);
      else if (given !== undefined) problems.push(unreadable(node, 'the name of a DOMException'));
    }
    if (
      ts.isCallExpression(node) &&
      calledName(node.expression) === 'assign' &&
      node.arguments[0] !== undefined &&
      takesName(node.arguments[0])
    ) {
      for (const argument of node.arguments.slice(1)) {
        const opaque = unreadableBag(argument);
        if (opaque !== undefined) {
          problems.push(unreadable(opaque, 'the name of an error'));
          continue;
        }
        for (const value of assignedLiterals(argument, 'name')) {
          const given = literal(value);
          if (given !== undefined) names.push(given);
          else problems.push(unreadable(argument, 'the name of an error'));
        }
        for (const value of assignedLiterals(argument, 'code')) {
          const given = literal(value);
          if (given !== undefined) codes.push(given);
        }
      }
    }
    if (ts.isCallExpression(node) && calledName(node.expression) === 'defineProperty') {
      const [target, member, descriptor] = node.arguments;
      const defined = member === undefined ? undefined : staticText(member);
      if (
        target !== undefined &&
        takesName(target) &&
        (defined === undefined || defined === 'name')
      ) {
        const values = descriptor === undefined ? [] : assignedLiterals(descriptor, 'value');
        const given = values.length === 1 ? literal(values[0]) : undefined;
        if (defined === 'name' && given !== undefined) names.push(given);
        else problems.push(unreadable(node, 'the name of an error'));
      }
    }
    if (ts.isCallExpression(node) && calledName(node.expression) === 'defineProperties') {
      const [target, bag] = node.arguments;
      if (target !== undefined && takesName(target)) {
        const described = bag === undefined ? [] : assignedLiterals(bag, 'name');
        const descriptor = described.length === 1 ? described[0] : undefined;
        const values = descriptor === undefined ? [] : assignedLiterals(descriptor, 'value');
        const given = values.length === 1 ? literal(values[0]) : undefined;
        if (given !== undefined) names.push(given);
        else if (bag === undefined || unreadableBag(bag) !== undefined || described.length > 0) {
          problems.push(unreadable(node, 'the name of an error'));
        }
      }
    }
    if (ts.isCallExpression(node) && !ts.isExpressionWithTypeArguments(node.parent)) {
      const tag = taggedErrorArgument(node);
      if (tag !== undefined && literal(tag) === undefined)
        problems.push(unreadable(node, 'an error tag'));
    }
    ts.forEachChild(node, read);
  };
  read(parsed);
  return { classes, names, codes, problems };
}

const chainLimit = 16;

export const resolvedClassNames = ({
  classes,
  roots,
}: {
  readonly classes: readonly ClassShape[];
  readonly roots: readonly string[];
}): { readonly names: readonly string[]; readonly problems: readonly string[] } => {
  const byName = new Map(classes.map((shape) => [shape.className, shape]));
  const names: string[] = [];
  const problems: string[] = [];
  for (const shape of classes) {
    const chain: ClassShape[] = [shape];
    for (let current = shape; chain.length < chainLimit; ) {
      const next = current.base === undefined ? undefined : byName.get(current.base);
      if (next === undefined || chain.includes(next)) break;
      chain.push(next);
      current = next;
    }
    const root = chain.find(
      (link) => link.tagged || (link.base !== undefined && roots.includes(link.base)),
    );
    if (root === undefined) continue;
    problems.push(...shape.unreadable);
    const reads = chain.find((link) => link.reads !== undefined)?.reads;
    if (reads === undefined) {
      problems.push(
        `${shape.file}:${String(shape.line)} class ${shape.className} extends ${root.base ?? 'Error'} and sets no name, so a failure it carries reaches the daemon log under the name of ${root.base ?? 'Error'}. Give it an override readonly name property or a this.name assignment holding ${shape.className}.`,
      );
      continue;
    }
    names.push(reads);
  }
  return { names, problems };
};

const prototypeErrorName = (constructor: unknown): string | undefined => {
  if (typeof constructor !== 'function') return undefined;
  const prototype: unknown = Reflect.get(constructor, 'prototype');
  if (typeof prototype !== 'object' || prototype === null) return undefined;
  if (!(prototype instanceof Error) && prototype !== Error.prototype) return undefined;
  try {
    const name: unknown = Reflect.get(prototype, 'name');
    return typeof name === 'string' && literalName.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
};

const ECMASCRIPT_ERROR_CONSTRUCTORS = [
  AggregateError,
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
];

export const globalErrorNames = (): readonly string[] =>
  ECMASCRIPT_ERROR_CONSTRUCTORS.map(prototypeErrorName).filter(
    (name): name is string => name !== undefined,
  );

export const runtimeErrorNames = (
  modules: readonly Readonly<Record<string, unknown>>[],
): readonly string[] =>
  modules.flatMap((module) =>
    Object.values(module)
      .flatMap((exported) =>
        typeof exported === 'object' && exported !== null
          ? Object.values(exported as Readonly<Record<string, unknown>>)
          : [exported],
      )
      .map(prototypeErrorName)
      .filter((name): name is string => name !== undefined),
  );

export const sqliteResultCodes = (driverSource: string): readonly string[] => {
  const codes = Array.from(driverSource.matchAll(sqliteCodeDeclaration), (found) => found[1] ?? '');
  if (codes.length === 0) {
    throw new Error(
      `${sqliteCodeSource} declares no SetCode result code, so a daemon log line would carry no SQLite code. Read the installed ${sqliteDriver} source and update the result-code pattern in scripts/security/check-log-error-names.ts.`,
    );
  }
  return codes;
};

const sorted = (values: Iterable<string>): readonly string[] => [...new Set(values)].sort();

const literalList = (name: string, values: readonly string[], printWidth: number): string => {
  const quoted = values.map((value) => `'${value}'`);
  const inline = `export const ${name} = [${quoted.join(', ')}] as const;`;
  return inline.length <= printWidth
    ? inline
    : [`export const ${name} = [`, ...quoted.map((value) => `  ${value},`), '] as const;'].join(
        '\n',
      );
};

export const renderGeneratedModule = ({
  listed,
  printWidth,
}: {
  readonly listed: LoggedErrorNames;
  readonly printWidth: number;
}): string =>
  `${[
    literalList('PRODUCED_ERROR_NAMES', listed.names, printWidth),
    literalList('PRODUCED_ERROR_CODES', listed.codes, printWidth),
    literalList('SQLITE_RESULT_CODES', listed.sqliteCodes, printWidth),
  ].join('\n\n')}\n`;

export function loggedErrorNames({
  repoRoot,
  trackedFiles,
  runtimeModules,
  driverSource,
}: {
  readonly repoRoot: string;
  readonly trackedFiles: readonly string[];
  readonly runtimeModules: readonly Readonly<Record<string, unknown>>[];
  readonly driverSource: string;
}): { readonly listed: LoggedErrorNames; readonly problems: readonly string[] } {
  const packages = enumerateWorkspacePackages(
    repoRoot,
    readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const sources = trackedFiles.filter(
    (file) =>
      /\.[cm]?tsx?$/u.test(file) &&
      packages.some((packagePath) => file.startsWith(`${packagePath}/src/`)),
  );
  const shapes = sources.map((file) =>
    errorShapesOf(file, readFileSync(join(repoRoot, file), 'utf8')),
  );
  const builtIn = globalErrorNames();
  const resolved = resolvedClassNames({
    classes: shapes.flatMap((shape) => shape.classes),
    roots: builtIn,
  });
  return {
    listed: {
      names: sorted([
        ...resolved.names,
        ...shapes.flatMap((shape) => shape.names),
        ...builtIn,
        ...runtimeErrorNames(runtimeModules),
      ]),
      codes: sorted(shapes.flatMap((shape) => shape.codes)),
      sqliteCodes: sorted(sqliteResultCodes(driverSource)),
    },
    problems: [...resolved.problems, ...shapes.flatMap((shape) => shape.problems)].sort(),
  };
}

const formatPrintWidth = (repoRoot: string): number => {
  const configured: unknown = JSON.parse(readFileSync(join(repoRoot, '.oxfmtrc.json'), 'utf8'));
  const printWidth = fieldOf(configured, 'printWidth');
  if (typeof printWidth !== 'number') {
    throw new Error(
      '.oxfmtrc.json sets no numeric printWidth, so the generated module would not match the format the repository checks. Set printWidth there.',
    );
  }
  return printWidth;
};

const installedDriver = (
  repoRoot: string,
): { readonly source: string; readonly module: Readonly<Record<string, unknown>> } => {
  const home = pathToFileURL(join(repoRoot, sqliteDriverHome));
  const manifest = findPackageJSON(sqliteDriver, home);
  if (manifest === undefined) {
    throw new Error(
      `${sqliteDriver} has no package manifest under ${sqliteDriverHome}, so the SQLite result codes a daemon log line can carry are unknown. Install the workspace dependencies and run the check again.`,
    );
  }
  const driverRoot = dirname(manifest);
  const loaded: unknown = createRequire(home)(sqliteDriver);
  return {
    source: readFileSync(join(driverRoot, sqliteCodeSource), 'utf8'),
    module: { SqliteError: Reflect.get(loaded as object, 'SqliteError') },
  };
};

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const argument = process.argv[2];
  if (process.argv.length > 3 || (argument !== undefined && argument !== '--write')) {
    throw new Error('Usage: node scripts/security/check-log-error-names.ts [--write]');
  }
  const repoRoot = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
  const trackedFiles = gitTrackedFiles(repoRoot);
  if (trackedFiles === null) {
    throw new Error(`git ls-files could not list the tracked files of ${repoRoot}`);
  }
  const driver = installedDriver(repoRoot);
  const { listed, problems } = loggedErrorNames({
    repoRoot,
    trackedFiles,
    runtimeModules: [await import('effect'), driver.module],
    driverSource: driver.source,
  });
  for (const problem of problems) {
    process.stderr.write(`Logged error names: ${problem}\n`);
    process.exitCode = 1;
  }
  const generated = renderGeneratedModule({ listed, printWidth: formatPrintWidth(repoRoot) });
  const committed = readFileSync(join(repoRoot, generatedModulePath), 'utf8');
  if (committed !== generated && argument === '--write') {
    writeFileSync(join(repoRoot, generatedModulePath), generated);
  } else if (committed !== generated) {
    process.stderr.write(
      `Logged error names: ${generatedModulePath} drifted from the error names, codes and SQLite result codes its producers declare. The producers own that list, so change a producer and run node scripts/security/check-log-error-names.ts --write; never edit the generated module by hand.\n`,
    );
    process.exitCode = 1;
  } else if (problems.length === 0) {
    process.stdout.write(
      `Logged error names passed: ${generatedModulePath} holds the ${String(listed.names.length)} error names, ${String(listed.codes.length)} error codes and ${String(listed.sqliteCodes.length)} SQLite result codes that producer source declares.\n`,
    );
  }
}
