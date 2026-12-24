import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import { firstOption, type Node, type NodeOf, type Plugin, type SourceCode } from './plugin-api.ts';
import { memberName, moduleName, specifierName, staticString, unwrapped } from './scope-binding.ts';

const fileSystemModules: ReadonlySet<unknown> = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
]);
const fileReaders: ReadonlySet<string> = new Set([
  'access',
  'accessSync',
  'closeSync',
  'constants',
  'existsSync',
  'fstatSync',
  'lstat',
  'lstatSync',
  'open',
  'openSync',
  'readFile',
  'readFileSync',
  'readSync',
  'readdir',
  'readdirSync',
  'readlink',
  'readlinkSync',
  'realpath',
  'realpathSync',
  'stat',
  'statSync',
]);
const writersOf: ReadonlyMap<unknown, ReadonlySet<string>> = new Map([
  [
    '@stendar/control/resources/state-file',
    new Set(['createStateFile', 'createStateFileSync', 'replaceStateFile', 'replaceStateFileSync']),
  ],
  ['@stendar/client-protocol/installation', new Set(['openDaemonLog'])],
]);
const systemReaders: ReadonlySet<unknown> = new Set(['getent', 'id']);
const readingVerbs: ReadonlyMap<unknown, ReadonlySet<unknown>> = new Map([
  ['systemctl', new Set(['--version', 'is-active'])],
  ['systemd-creds', new Set(['has-tpm2'])],
]);
const changingMembers: ReadonlySet<unknown> = new Set(['chown', 'kill']);

const messages = {
  change:
    'Found a change to the installation outside the module that records it: {{what}}. A command reports what it did from the record that the held daemon lock keeps, so a change made anywhere else is missing from that report and can happen without the lock. Make the change in interfaces/cli/src/integration/installation-changes.ts through held.change, held.changeByCommand, held.launch or hold.requestStop. If this module changes something that is no part of the installation that the daemon lock covers, add it to the installation-change-policy owners in .oxlintrc.json with its reason in a reviewed change. A suppression comment is not the fix.',
};

type Specifier = NodeOf<'ImportDeclaration'>['specifiers'][number];

const importedName = (specifier: Specifier): string | undefined =>
  specifier.type === 'ImportSpecifier' ? specifierName(specifier.imported) : undefined;

const changesFrom = (source: unknown, name: string | undefined): boolean => {
  if (fileSystemModules.has(source)) return name === undefined || !fileReaders.has(name);
  const writers = writersOf.get(source);
  return writers !== undefined && (name === undefined || writers.has(name));
};

const guardedModule = (source: unknown): boolean =>
  fileSystemModules.has(source) || writersOf.has(source);

function commandRead(node: NodeOf<'CallExpression'>, sourceCode: SourceCode): boolean {
  const program = staticString(node.arguments[0], sourceCode);
  if (systemReaders.has(program)) return true;
  const verbs = readingVerbs.get(program);
  const words = unwrapped(node.arguments[1]);
  if (verbs === undefined || words?.type !== 'ArrayExpression') return false;
  return verbs.has(staticString(words.elements[0], sourceCode));
}

const plugin: Plugin = {
  meta: { name: 'installation-change-policy' },
  rules: {
    'recorded-change': {
      meta: { type: 'problem', schema: [reasonedOwnerSchema], messages },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        const { sourceCode } = context;
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'change', data: { what } });
        return {
          ImportDeclaration(node) {
            if (node.importKind === 'type') return;
            for (const specifier of node.specifiers) {
              if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') continue;
              const name = importedName(specifier);
              if (changesFrom(node.source.value, name)) {
                report(specifier, `an import of ${name ?? `all of ${node.source.value}`}`);
              }
            }
          },
          ImportExpression(node) {
            const name = moduleName(node.source, sourceCode);
            if (guardedModule(name)) report(node, `an import of ${String(name)}`);
          },
          ExportNamedDeclaration(node) {
            if (!node.source || node.exportKind === 'type') return;
            for (const specifier of node.specifiers) {
              const name = specifierName(specifier.local);
              if (specifier.exportKind !== 'type' && changesFrom(node.source.value, name)) {
                report(specifier, `a re-export of ${name}`);
              }
            }
          },
          ExportAllDeclaration(node) {
            if (guardedModule(node.source.value)) {
              report(node, `a re-export of ${node.source.value}`);
            }
          },
          CallExpression(node) {
            const callee = unwrapped(node.callee);
            if (callee?.type !== 'MemberExpression') return;
            const member = memberName(callee, sourceCode);
            if (member === 'run' && !commandRead(node, sourceCode)) {
              report(node, 'a system command that this rule does not know as a read');
            }
          },
          MemberExpression(node) {
            const member = memberName(node, sourceCode);
            if (changingMembers.has(member)) report(node, `a use of .${String(member)}`);
          },
        };
      },
    },
  },
};

export default plugin;
