import { listedOwner, reasonedOwners } from './owner-modules.ts';
import {
  firstOption,
  type Node,
  type NodeOf,
  type Plugin,
  type SourceCode,
  type Variable,
} from './plugin-api.ts';
import {
  binding,
  boundTo,
  calleePath,
  fileUrl,
  globalIdentifier,
  memberName,
  moduleName,
  namedCall,
  outermost,
  specifierName,
  staticString,
  unwrapped,
  valueReference,
} from './scope-binding.ts';

const processModules: ReadonlySet<unknown> = new Set(['process', 'node:process']);
const globalObjects = ['globalThis', 'global'];
const loaderMembers: ReadonlySet<unknown> = new Set(['require', 'getBuiltinModule']);
const forwarders: ReadonlySet<unknown> = new Set(['call', 'apply']);
const loaderProperties: ReadonlySet<unknown> = new Set(['resolve', 'cache', 'main']);
const loaderOwners = ['module', ...globalObjects];
const exportedGlobals = ['process', ...globalObjects];
const processMembers: ReadonlySet<unknown> = new Set([
  'kill',
  'default',
  'getBuiltinModule',
  'mainModule',
]);
const globalMembers: ReadonlySet<unknown> = new Set(['process']);
const propertyReaders: ReadonlySet<unknown> = new Set([
  'spyOn',
  'vi.spyOn',
  'Object.defineProperty',
  'Object.getOwnPropertyDescriptor',
  'Reflect.defineProperty',
  'Reflect.deleteProperty',
  'Reflect.get',
  'Reflect.getOwnPropertyDescriptor',
  'Reflect.has',
  'Reflect.set',
]);

const childProcessModules: ReadonlySet<unknown> = new Set(['child_process', 'node:child_process']);
const pidReturningRunners: ReadonlySet<string> = new Set(['spawnSync']);
const waitingRunners: ReadonlySet<string> = new Set(['spawnSync', 'execFileSync', 'execSync']);
const printedPid = /process\.pid|\$\$|\$!/u;

const exitedPidMessages = {
  exitedPid:
    'Found the pid of a process that spawnSync, execFileSync or execSync already waited for, read from its result or printed by the process. Once that process exits, the kernel can give its pid to another process, so a lock, pid file or signal that names the bare pid can match a stranger. Record the process with recordProcess from @stendar/control/resources/process-signal while it runs and keep its start time with the pid; a test that needs a process that has exited uses exitedProcess from tests/processes.ts. A suppression comment is not the fix.',
};

const signalOwnerSchema = {
  type: 'object',
  properties: { owners: reasonedOwners },
  additionalProperties: false,
} as const;

const messages = {
  unreadableLoad:
    'Found a module load whose name this rule cannot read, so it may be the process module and may hand this file process.kill. Load a name this rule can read. A suppression comment is not the fix.',
  signal:
    'Found {{what}} outside the process-signal owner. Use processRunning, signalProcess, signalProcessGroup, stopProcess or stopChild from @stendar/control/resources/process-signal: they read the process state instead of signal 0, which a zombie still answers, signal only a process whose recorded start time still matches, signal a group only while it is still ours, and never signal a child by PID after its exit was seen. A suppression comment is not the fix.',
};

type Property = Extract<NodeOf<'ObjectPattern'>['properties'][number], { type: 'Property' }>;

function propertyKey(property: Property, sourceCode: SourceCode): string | null | undefined {
  if (!property.computed && property.key.type === 'Identifier') return property.key.name;
  return staticString(property.key, sourceCode);
}

const plugin: Plugin = {
  meta: { name: 'process-signal-policy' },
  rules: {
    'exited-pid': {
      meta: { type: 'problem', schema: [], messages: exitedPidMessages },
      create(context) {
        const sourceCode = context.sourceCode;
        const importedName = (callee: NodeOf<'Identifier'>): string | undefined => {
          const definition = binding(callee, sourceCode)?.defs[0];
          return definition?.type === 'ImportBinding' &&
            definition.node.type === 'ImportSpecifier' &&
            definition.parent?.type === 'ImportDeclaration' &&
            childProcessModules.has(definition.parent.source.value)
            ? specifierName(definition.node.imported)
            : undefined;
        };
        const waitedCall = (
          node: Node | null | undefined,
          names: ReadonlySet<string>,
        ): NodeOf<'CallExpression'> | undefined => {
          const current = unwrapped(node);
          if (current?.type !== 'CallExpression') return undefined;
          const callee = unwrapped(current.callee);
          const name =
            callee?.type === 'Identifier'
              ? (importedName(callee) ?? callee.name)
              : callee?.type === 'MemberExpression'
                ? memberName(callee, sourceCode)
                : undefined;
          return typeof name === 'string' && names.has(name) ? current : undefined;
        };
        const waitedSpawn = (node: Node | null | undefined): boolean =>
          waitedCall(node, pidReturningRunners) !== undefined;
        const waitedResult = (node: Node | null | undefined): boolean => {
          const current = unwrapped(node);
          if (waitedSpawn(current)) return true;
          return current?.type === 'Identifier' && boundTo(current, sourceCode, waitedSpawn);
        };
        const printsPid = (node: Node | null | undefined, seen: Set<Node> = new Set()): boolean => {
          const current = unwrapped(node);
          if (!current || seen.has(current)) return false;
          seen.add(current);
          if (current.type === 'ArrayExpression')
            return current.elements.some((element) => printsPid(element, seen));
          if (current.type === 'ObjectExpression')
            return current.properties.some(
              (property) =>
                property.type === 'Property' &&
                !property.computed &&
                property.key.type === 'Identifier' &&
                property.key.name === 'input' &&
                printsPid(property.value, seen),
            );
          if (current.type === 'Identifier') {
            const definition = binding(current, sourceCode)?.defs[0];
            if (
              definition?.type === 'Variable' &&
              definition.parent?.type === 'VariableDeclaration' &&
              definition.parent.kind === 'const' &&
              definition.node.type === 'VariableDeclarator'
            )
              return printsPid(definition.node.init, seen);
            return false;
          }
          const text = staticString(current, sourceCode);
          return typeof text === 'string' && printedPid.test(text);
        };
        const reportPidProperty = (pattern: NodeOf<'ObjectPattern'>) => {
          for (const property of pattern.properties)
            if (property.type === 'Property' && propertyKey(property, sourceCode) === 'pid')
              context.report({ node: property, messageId: 'exitedPid' });
        };
        return {
          CallExpression(node) {
            if (
              waitedCall(node, waitingRunners) !== undefined &&
              node.arguments.some((argument) => printsPid(argument))
            )
              context.report({ node, messageId: 'exitedPid' });
          },
          MemberExpression(node) {
            if (memberName(node, sourceCode) === 'pid' && waitedResult(node.object))
              context.report({ node, messageId: 'exitedPid' });
          },
          VariableDeclarator(node) {
            if (node.id.type === 'ObjectPattern' && waitedResult(node.init))
              reportPidProperty(node.id);
          },
          AssignmentExpression(node) {
            if (node.left.type === 'ObjectPattern' && waitedResult(node.right))
              reportPidProperty(node.left);
          },
        };
      },
    },
    'signal-owner': {
      meta: { type: 'problem', schema: [signalOwnerSchema], messages },
      create(context) {
        const options = firstOption(context);
        if (listedOwner(options?.owners, context.filename)) return {};
        const sourceCode = context.sourceCode;
        const processBindings = new Set<Variable>();
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'signal', data: { what } });
        const reportUnreadableLoad = (node: Node) => {
          context.report({ node, messageId: 'unreadableLoad' });
        };
        const processReference = (node: Node | null | undefined): boolean => {
          if (globalIdentifier(node, ['process'], sourceCode)) return true;
          if (node?.type !== 'Identifier') return false;
          const variable = binding(node, sourceCode);
          return variable !== undefined && processBindings.has(variable);
        };
        const checkPattern = (
          pattern: NodeOf<'ObjectPattern'>,
          owner: string,
          forbidden: ReadonlySet<unknown>,
        ) => {
          for (const property of pattern.properties) {
            if (property.type !== 'Property') {
              report(property, `a rest copy of ${owner}`);
              continue;
            }
            const key = propertyKey(property, sourceCode);
            if (key === undefined) report(property, `a ${owner} member this rule cannot read`);
            else if (forbidden.has(key)) report(property, `${key} taken out of ${owner}`);
          }
        };
        const checkReader = (
          call: NodeOf<'CallExpression'>,
          owner: string,
          forbidden: ReadonlySet<unknown>,
        ) => {
          const key =
            call.arguments[1] === undefined
              ? undefined
              : staticString(call.arguments[1], sourceCode);
          if (key === undefined) report(call, `a ${owner} member this rule cannot read`);
          else if (forbidden.has(key))
            report(call, `${owner}.${String(key)} read by ${String(calleePath(call.callee))}`);
        };
        const checkUse = (
          node: Node,
          owner: string,
          forbidden: ReadonlySet<unknown>,
          onMember: (member: NodeOf<'MemberExpression'>, name: string) => void,
        ) => {
          const outer = outermost(node);
          const parent = outer.parent;
          if (parent?.type === 'MemberExpression' && parent.object === outer) {
            const name = memberName(parent, sourceCode);
            if (name === undefined) report(parent, `a ${owner} member this rule cannot read`);
            else if (typeof name === 'string' && forbidden.has(name)) onMember(parent, name);
            return;
          }
          if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof') return;
          if (
            parent?.type === 'VariableDeclarator' &&
            parent.init === outer &&
            parent.id.type === 'ObjectPattern'
          ) {
            checkPattern(parent.id, owner, forbidden);
            return;
          }
          if (
            parent?.type === 'CallExpression' &&
            parent.arguments[0] === outer &&
            propertyReaders.has(calleePath(parent.callee))
          ) {
            checkReader(parent, owner, forbidden);
            return;
          }
          report(outer, `${owner} used as a value`);
        };
        const requireMaker = (node: Node | null | undefined): boolean =>
          namedCall(node, 'createRequire', sourceCode) !== undefined;
        const loaderMember = (node: Node | null | undefined): node is NodeOf<'MemberExpression'> =>
          node?.type === 'MemberExpression' &&
          loaderMembers.has(memberName(node, sourceCode)) &&
          (globalIdentifier(unwrapped(node.object), loaderOwners, sourceCode) ||
            processReference(unwrapped(node.object)));
        const moduleLoader = (node: Node | null | undefined): boolean => {
          if (requireMaker(node) || loaderMember(node)) return true;
          if (node?.type !== 'Identifier') return false;
          if (globalIdentifier(node, ['require'], sourceCode)) return true;
          return boundTo(node, sourceCode, requireMaker);
        };
        const checkLoaderUse = (node: Node) => {
          const outer = outermost(node);
          const parent = outer.parent;
          if (parent?.type === 'CallExpression' && parent.callee === outer) return;
          if (parent?.type === 'VariableDeclarator' && parent.id === outer) return;
          if (parent?.type === 'AssignmentExpression' && parent.left === outer) return;
          if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof') return;
          if (parent?.type === 'MemberExpression' && parent.object === outer) {
            const name = memberName(parent, sourceCode);
            if (forwarders.has(name) || loaderProperties.has(name)) return;
          }
          report(outer, 'a module loader used as a value');
        };
        const checkProcess = (node: Node) =>
          checkUse(node, 'process', processMembers, (member, name) =>
            report(member, `process.${name}`),
          );
        const checkGlobal = (node: NodeOf<'Identifier'>) =>
          checkUse(node, node.name, globalMembers, (member) => checkProcess(member));
        return {
          ImportDeclaration(node) {
            if (!processModules.has(node.source.value) || node.importKind === 'type') return;
            for (const specifier of node.specifiers) {
              if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') continue;
              const named =
                specifier.type === 'ImportSpecifier'
                  ? specifierName(specifier.imported)
                  : undefined;
              if (named !== undefined && processMembers.has(named)) {
                report(specifier, `an import of process.${named}`);
                continue;
              }
              if (named !== undefined && named !== 'default') continue;
              const [variable] = sourceCode.getDeclaredVariables(specifier);
              if (variable !== undefined) processBindings.add(variable);
            }
          },
          ExportNamedDeclaration(node) {
            if (!node.source) {
              for (const specifier of node.specifiers) {
                const local = specifier.local;
                if (
                  local.type === 'Identifier' &&
                  (processReference(local) || globalIdentifier(local, exportedGlobals, sourceCode))
                )
                  report(specifier, `an export of ${local.name}`);
              }
              return;
            }
            if (!processModules.has(node.source.value)) return;
            for (const specifier of node.specifiers) {
              const local = specifierName(specifier.local);
              if (local === 'kill' || local === 'default')
                report(specifier, `a re-export of process ${local}`);
            }
          },
          ExportAllDeclaration(node) {
            if (processModules.has(node.source.value))
              report(node, `a re-export of ${String(node.source.value)}`);
          },
          ImportExpression(node) {
            if (fileUrl(node.source, sourceCode)) return;
            const name = moduleName(node.source, sourceCode);
            if (name === undefined) reportUnreadableLoad(node);
            else if (processModules.has(name)) report(node, 'a dynamic import of process');
          },
          TSImportEqualsDeclaration(node) {
            const reference = node.moduleReference;
            if (
              reference.type === 'TSExternalModuleReference' &&
              processModules.has(moduleName(reference.expression, sourceCode))
            )
              report(node, 'a require of process');
          },
          CallExpression(node) {
            const callee = unwrapped(node.callee);
            const forwarded =
              callee?.type === 'MemberExpression' &&
              forwarders.has(memberName(callee, sourceCode)) &&
              moduleLoader(unwrapped(callee.object))
                ? callee
                : undefined;
            const forwarding =
              forwarded === undefined ? undefined : memberName(forwarded, sourceCode);
            const loader = forwarded !== undefined || moduleLoader(callee);
            const target = forwarded === undefined ? callee : unwrapped(forwarded.object);
            if (
              target?.type === 'MemberExpression' &&
              processReference(unwrapped(target.object)) &&
              memberName(target, sourceCode) === 'getBuiltinModule'
            )
              return;
            const loaded =
              forwarding === 'apply' ? undefined : node.arguments[forwarding === 'call' ? 1 : 0];
            const name = loaded === undefined ? undefined : moduleName(loaded, sourceCode);
            if (loader && name === undefined && !fileUrl(loaded, sourceCode)) {
              reportUnreadableLoad(node);
              return;
            }
            if (loader && processModules.has(name)) report(node, 'a load of process');
          },
          MemberExpression(node) {
            if (loaderMember(node) && !processReference(unwrapped(node.object)))
              checkLoaderUse(node);
          },
          'Identifier:exit'(node) {
            if (!valueReference(node)) return;
            if (moduleLoader(node)) checkLoaderUse(node);
            if (processReference(node)) checkProcess(node);
            else if (globalIdentifier(node, globalObjects, sourceCode)) checkGlobal(node);
          },
        };
      },
    },
  },
};

export default plugin;
