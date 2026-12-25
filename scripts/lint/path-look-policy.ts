import { fileSystemModules, guardedImports } from './guarded-imports.ts';
import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import { firstOption, type Plugin } from './plugin-api.ts';

const looksAtNoPath: ReadonlySet<string | undefined> = new Set([
  'chmod',
  'chmodSync',
  'closeSync',
  'constants',
  'fchmodSync',
  'fstatSync',
  'ftruncateSync',
  'lchownSync',
  'link',
  'linkSync',
  'mkdir',
  'mkdirSync',
  'readSync',
  'rename',
  'renameSync',
  'rm',
  'rmSync',
  'rmdir',
  'rmdirSync',
  'symlinkSync',
  'writeFileSync',
  'writeSync',
]);
const stateFileModule = '@stendar/control/resources/state-file';

const messages = {
  look: 'Found a look at a path outside the module that gives three answers: {{what}}. A look that fails says nothing about what is there, so code that reads the error as absent can act beside a running daemon, and code that lets it through crashes a report. Use lookAt, lookThrough, lookAtLink, lookInto or lookForRealPath from harness/client-protocol/src/path-look.ts and handle absent, present and unreadable. If this module never looks for the daemon lock, the state directory, the lock marker or the socket, add it to the path-look-policy owners in .oxlintrc.json with its reason in a reviewed change. A suppression comment is not the fix.',
};

const guards = (source: unknown): boolean =>
  fileSystemModules.has(source) || source === stateFileModule;

const refuses = (source: unknown, name: string | undefined): boolean =>
  source === stateFileModule
    ? name === undefined || name === 'ownStateFileAt'
    : fileSystemModules.has(source) && !looksAtNoPath.has(name);

const plugin: Plugin = {
  meta: { name: 'path-look-policy' },
  rules: {
    'three-answers': {
      meta: { type: 'problem', schema: [reasonedOwnerSchema], messages },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        return guardedImports({
          sourceCode: context.sourceCode,
          guards,
          refuses,
          report: (node, what) => context.report({ node, messageId: 'look', data: { what } }),
        });
      },
    },
  },
};

export default plugin;
