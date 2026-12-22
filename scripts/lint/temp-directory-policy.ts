import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import { firstOption, type Node, type NodeOf, type Plugin, type SourceCode } from './plugin-api.ts';
import {
  binding,
  boundTo,
  globalIdentifier,
  memberName,
  specifierName,
  unwrapped,
} from './scope-binding.ts';

interface ModuleFunctions {
  readonly specifiers: ReadonlySet<unknown>;
  readonly nested?: string;
  readonly functions: ReadonlySet<unknown>;
}

const fsFunctions: ModuleFunctions = {
  specifiers: new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']),
  nested: 'promises',
  functions: new Set(['mkdtemp', 'mkdtempSync', 'mkdtempDisposable', 'mkdtempDisposableSync']),
};
const pathFunctions: ModuleFunctions = {
  specifiers: new Set(['path', 'node:path', 'path/posix', 'node:path/posix']),
  nested: 'posix',
  functions: new Set(['join', 'resolve']),
};
const osFunctions: ModuleFunctions = {
  specifiers: new Set(['os', 'node:os']),
  functions: new Set(['tmpdir']),
};
const moduleLocations: ReadonlySet<unknown> = new Set(['dirname', 'filename', 'url']);

const messages = {
  outside:
    'Found {{maker}} with a prefix inside the repository or relative to the working directory, which a test run sets inside the repository. A run that is killed leaves the directory in the working tree. There it fails the clean-checkout check, and a concurrent test or lint run can pick up its files. To lint a fixture at a repository path, use lintWorkspaceFixture or withWorkspaceFixture from tests/workspace-fixture.ts, which write it at that path inside a copy of the workspace under the system temp directory. Otherwise make the directory with join(tmpdir(), ...) from node:os. If the directory must sit inside the repository, add this file to the temp-directory-policy owners in .oxlintrc.json with its reason in a reviewed change. A suppression comment is not the fix.',
  shipped:
    'Shipped code never writes to the system temporary directory, where a crash can leave a copy of private data outside the owner-only state and config directories. Put the file in a directory of its own under the state directory, made with restrictOwnerDirectory, and remove it at the next start. If this file must read the system temporary directory, add it to the temp-directory-policy owners in .oxlintrc.json with its reason in a reviewed change. A suppression comment is not the fix.',
};

function moduleImport(
  node: Node | null | undefined,
  modules: ReadonlySet<unknown>,
  sourceCode: SourceCode,
): string | undefined {
  if (node?.type !== 'Identifier') return undefined;
  const definition = binding(node, sourceCode)?.defs[0];
  if (definition?.type !== 'ImportBinding') return undefined;
  const declaration = definition.parent;
  if (declaration?.type !== 'ImportDeclaration' || !modules.has(declaration.source.value))
    return undefined;
  const specifier = definition.node;
  if (specifier.type === 'ImportSpecifier') return specifierName(specifier.imported);
  if (specifier.type === 'ImportDefaultSpecifier') return 'default';
  return specifier.type === 'ImportNamespaceSpecifier' ? '*' : undefined;
}

function moduleObject(
  node: Node | null | undefined,
  module: ModuleFunctions,
  sourceCode: SourceCode,
): boolean {
  const current = unwrapped(node);
  if (current?.type === 'MemberExpression')
    return (
      module.nested !== undefined &&
      memberName(current, sourceCode) === module.nested &&
      moduleObject(current.object, module, sourceCode)
    );
  const name = moduleImport(current, module.specifiers, sourceCode);
  return name === '*' || name === 'default' || (name !== undefined && name === module.nested);
}

function moduleFunction(
  node: Node | null | undefined,
  module: ModuleFunctions,
  sourceCode: SourceCode,
): string | undefined {
  const current = unwrapped(node);
  const name =
    current?.type === 'MemberExpression' && moduleObject(current.object, module, sourceCode)
      ? memberName(current, sourceCode)
      : moduleImport(current, module.specifiers, sourceCode);
  return typeof name === 'string' && module.functions.has(name) ? name : undefined;
}

function moduleLocation(node: NodeOf<'MemberExpression'>, sourceCode: SourceCode): boolean {
  const meta = unwrapped(node.object);
  return (
    meta?.type === 'MetaProperty' &&
    meta.meta.name === 'import' &&
    meta.property.name === 'meta' &&
    moduleLocations.has(memberName(node, sourceCode))
  );
}

function workingDirectory(node: NodeOf<'CallExpression'>, sourceCode: SourceCode): boolean {
  const callee = unwrapped(node.callee);
  return (
    callee?.type === 'MemberExpression' &&
    memberName(callee, sourceCode) === 'cwd' &&
    globalIdentifier(unwrapped(callee.object), ['process'], sourceCode)
  );
}

function repositoryLocation(node: Node, sourceCode: SourceCode): boolean {
  if (node.type === 'Identifier')
    return globalIdentifier(node, ['__dirname', '__filename'], sourceCode);
  if (node.type === 'MemberExpression') return moduleLocation(node, sourceCode);
  return node.type === 'CallExpression' && workingDirectory(node, sourceCode);
}

const relativeText = (text: string): boolean => !text.startsWith('/');
const absoluteText = (text: string): boolean => text.startsWith('/');

function leadsWith(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  holds: (text: string) => boolean,
  visited: ReadonlySet<Node>,
): boolean {
  const current = unwrapped(node);
  if (!current || visited.has(current)) return false;
  const seen = new Set([...visited, current]);
  const follows = (next: Node | null | undefined): boolean =>
    leadsWith(next, sourceCode, holds, seen);
  if (current.type === 'Literal') return typeof current.value === 'string' && holds(current.value);
  if (current.type === 'TemplateLiteral') {
    const head = current.quasis[0]?.value.cooked;
    if (head === '' && current.expressions.length > 0) return follows(current.expressions[0]);
    return typeof head === 'string' && holds(head);
  }
  if (current.type === 'BinaryExpression' && current.operator === '+') return follows(current.left);
  if (current.type === 'Identifier') return boundTo(current, sourceCode, follows);
  if (current.type !== 'CallExpression') return false;
  const maker = moduleFunction(current.callee, pathFunctions, sourceCode);
  if (maker === 'join') return follows(current.arguments[0]);
  if (maker !== 'resolve') return false;
  const base = current.arguments.findLast(
    (argument) => !leadsWith(argument, sourceCode, relativeText, seen),
  );
  return follows(base ?? current.arguments[0]);
}

function absolute(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  return (
    (current?.type === 'CallExpression' &&
      moduleFunction(current.callee, osFunctions, sourceCode) !== undefined) ||
    (current !== null && current !== undefined && repositoryLocation(current, sourceCode)) ||
    leadsWith(current, sourceCode, absoluteText, new Set())
  );
}

function pathParts(node: Node, sourceCode: SourceCode): readonly (Node | null | undefined)[] {
  if (node.type === 'MemberExpression') return [node.object];
  if (node.type === 'CallExpression') {
    if (moduleFunction(node.callee, pathFunctions, sourceCode) === 'resolve') {
      const base = node.arguments.findLastIndex((argument) => absolute(argument, sourceCode));
      return node.arguments.slice(Math.max(base, 0));
    }
    const callee = unwrapped(node.callee);
    return callee?.type === 'MemberExpression'
      ? [...node.arguments, callee.object]
      : node.arguments;
  }
  if (node.type === 'NewExpression') return node.arguments;
  if (node.type === 'TemplateLiteral') return node.expressions;
  if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression')
    return [node.left, node.right];
  if (node.type === 'ConditionalExpression') return [node.consequent, node.alternate];
  if (node.type === 'AwaitExpression' || node.type === 'SpreadElement') return [node.argument];
  return [];
}

function fromRepository(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node>,
): boolean {
  const current = unwrapped(node);
  if (!current || visited.has(current)) return false;
  visited.add(current);
  const follows = (next: Node | null | undefined): boolean =>
    fromRepository(next, sourceCode, visited);
  return (
    repositoryLocation(current, sourceCode) ||
    (current.type === 'Identifier' && boundTo(current, sourceCode, follows)) ||
    pathParts(current, sourceCode).some(follows)
  );
}

function relativeToWorkingDirectory(
  node: Node | null | undefined,
  sourceCode: SourceCode,
): boolean {
  return leadsWith(node, sourceCode, relativeText, new Set());
}

const plugin: Plugin = {
  meta: { name: 'temp-directory-policy' },
  rules: {
    'outside-repository': {
      meta: { type: 'problem', schema: [reasonedOwnerSchema], messages },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        const sourceCode = context.sourceCode;
        return {
          CallExpression(node) {
            const maker = moduleFunction(node.callee, fsFunctions, sourceCode);
            const prefix = node.arguments[0];
            if (
              maker !== undefined &&
              (fromRepository(prefix, sourceCode, new Set()) ||
                relativeToWorkingDirectory(prefix, sourceCode))
            )
              context.report({ node, messageId: 'outside', data: { maker } });
          },
        };
      },
    },
    'no-shipped-temp-directory': {
      meta: { type: 'problem', schema: [reasonedOwnerSchema], messages },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        return {
          CallExpression(node) {
            if (moduleFunction(node.callee, osFunctions, context.sourceCode) !== undefined)
              context.report({ node, messageId: 'shipped' });
          },
        };
      },
    },
  },
};

export default plugin;
