import { fileSystemModules, guardedImports } from './guarded-imports.ts';
import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import { firstOption, type Node, type Plugin } from './plugin-api.ts';
import { memberName } from './scope-binding.ts';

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
  ['@stendar/client-protocol/installation', new Set(['openDaemonLog', 'openDaemonLogToWrite'])],
]);
const processModules: ReadonlySet<unknown> = new Set(['child_process', 'node:child_process']);

const messages = {
  change:
    'Found a change to the installation outside the module that records it: {{what}}. A command reports what it did from the record that the held daemon lock keeps, so a change made anywhere else is missing from that report and can happen without the lock. Make the change in interfaces/cli/src/integration/installation-changes.ts through held.change, held.changeByCommand, held.launch or hold.requestStop. If this module changes something that is no part of the installation that the daemon lock covers, add it to the installation-change-policy owners in .oxlintrc.json with its reason in a reviewed change. A suppression comment is not the fix.',
};

const changesFrom = (source: unknown, name: string | undefined): boolean => {
  if (processModules.has(source)) return true;
  if (fileSystemModules.has(source)) return name === undefined || !fileReaders.has(name);
  const writers = writersOf.get(source);
  return writers !== undefined && (name === undefined || writers.has(name));
};

const guardedModule = (source: unknown): boolean =>
  processModules.has(source) || fileSystemModules.has(source) || writersOf.has(source);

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
          ...guardedImports({ sourceCode, guards: guardedModule, refuses: changesFrom, report }),
          MemberExpression(node) {
            if (memberName(node, sourceCode) === 'kill') report(node, 'a use of .kill');
          },
        };
      },
    },
  },
};

export default plugin;
