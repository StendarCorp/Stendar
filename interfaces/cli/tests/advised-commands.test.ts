import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { createCli } from '../src/cli.js';
import {
  advisedCommandChecker,
  advisedCommands,
  commandLine,
  documentTexts,
  sourceTexts,
  type AdvisedText,
} from './advised-commands.js';

const discarded = (): Writable =>
  new Writable({
    write: (_chunk, _encoding, done) => {
      done();
    },
  });

const quietCli = () =>
  createCli({
    integrationCommand: {
      runtime: {
        env: {},
        stdout: discarded(),
        stderr: discarded(),
        setExitCode: () => undefined,
      },
    },
  });

const advisedCommandProblems = advisedCommandChecker(quietCli);

const repository = join(dirname(fileURLToPath(import.meta.url)), '../../..');

const workspacePackages = (): readonly string[] => {
  const lines = readFileSync(join(repository, 'pnpm-workspace.yaml'), 'utf8').split('\n');
  const start = lines.indexOf('packages:') + 1;
  const end = lines.findIndex((line, index) => index >= start && !line.startsWith('  - '));
  return lines
    .slice(start, end)
    .map((line) => line.slice('  - '.length).replaceAll("'", ''))
    .filter((root) => root !== 'docs');
};

const productSources = workspacePackages().flatMap((root) =>
  globSync(`${root}/src/**/*.{ts,tsx,mts}`, { cwd: repository }),
);

const documents = [
  ...globSync('docs/src/content/docs/**/*.{md,mdx}', { cwd: repository }),
  'README.md',
  'SECURITY.md',
  ...workspacePackages().flatMap((root) => globSync(`${root}/README.md`, { cwd: repository })),
];

interface Failure {
  readonly file: string;
  readonly line: number;
  readonly command: string;
  readonly problems: readonly string[];
}

const failuresIn = async (
  file: string,
  texts: readonly AdvisedText[],
): Promise<readonly Failure[]> => {
  const failures: Failure[] = [];
  for (const { text, line, shell } of texts) {
    for (const advised of advisedCommands(text, shell)) {
      const problems = await advisedCommandProblems(advised);
      if (problems.length > 0) {
        failures.push({ file, line, command: commandLine(advised.words), problems });
      }
    }
  }
  return failures;
};

const problemsIn = async (texts: readonly AdvisedText[]): Promise<readonly string[]> =>
  (await failuresIn('fixture', texts)).flatMap((failure) => failure.problems);

const problemsOf = (text: string): Promise<readonly string[]> => problemsIn([{ text, line: 1 }]);

describe('commands that Stendar tells a person to run', () => {
  it('parse with the CLI in every workspace package and the documentation', async () => {
    const failures = [
      ...(
        await Promise.all(
          productSources.map((file) =>
            failuresIn(file, sourceTexts(file, readFileSync(join(repository, file), 'utf8'))),
          ),
        )
      ).flat(),
      ...(
        await Promise.all(
          documents.map((file) =>
            failuresIn(file, documentTexts(readFileSync(join(repository, file), 'utf8'))),
          ),
        )
      ).flat(),
    ];

    expect(productSources.filter((file) => file.startsWith('tooling/')).length).toBeGreaterThan(10);
    expect(productSources.length).toBeGreaterThan(100);
    expect(documents.length).toBeGreaterThan(5);
    expect(failures).toEqual([]);
  }, 60_000);

  it.each([
    ['Run `stendar doctor --live`.', 'stendar doctor has no option --live'],
    ['Run stendar doctor\t--no-such-flag.', 'stendar doctor has no option --no-such-flag'],
    [
      'Retry with: stendar connections fulfill <request-id> --key-file key.pem',
      'stendar connections fulfill has no option --key-file',
    ],
    ['Run stendar unlock with the passphrase.', 'stendar has no command unlock'],
    ['Run `stendar daemon restart`.', 'stendar daemon has no command restart'],
    ['Run `stendar books`.', 'stendar books does not parse: commander.help'],
    [
      'Run `stendar doctor --secret-fd=3`.',
      'stendar doctor --secret-fd=3 does not parse: refused before the parser ran',
    ],
    ['Run `stendar local <x>`.', 'stendar local is retired'],
    [
      'Run `stendar messaging <provider> frobnicate`.',
      'stendar messaging <value> has no command frobnicate',
    ],
    [
      'Run `stendar messaging <provider> connect --mode decisions`.',
      'no stendar messaging command has no option --mode',
    ],
    ['Run `stendar "daemon" restart`.', 'stendar daemon has no command restart'],
    ['Run `sudo -E stendar daemon restart`.', 'stendar daemon has no command restart'],
    ['Run `node_modules/.bin/stendar daemon restart`.', 'stendar daemon has no command restart'],
    ['Use `stendar local` instead.', 'stendar local is retired'],
    ['Run `stendar quote BTC-USD`.', 'stendar quote is retired'],
    [
      'Run `stendar daemon stop now`.',
      'stendar daemon stop now does not parse: commander.excessArguments',
    ],
    ['Run stendar doctor [--bogus].', 'stendar doctor has no option --bogus'],
    ['Run `stendar doctor --colour | grep x`.', 'stendar doctor has no option --colour'],
    ['Run `stendar help daemon restart`.', 'stendar daemon has no command restart'],
    [
      'Run `stendar messaging <provider> decisions --acept`.',
      'no stendar messaging command has no option --acept',
    ],
    ['Run sudo stendar \u0001 --sytem again.', 'no stendar command has no option --sytem'],
    ['Run `$ STENDAR_LOG=debug stendar doctor --live`.', 'stendar doctor has no option --live'],
    ['Run **stendar doctor --live**.', 'stendar doctor has no option --live'],
    [
      'Run `stendar wait <recordType>:<recordId> --for <duration> --nope`.',
      'stendar wait has no option --nope',
    ],
    [
      'The stendar emergency list command accepts --everything.',
      'stendar emergency list has no option --everything',
    ],
    [
      'Check with stendar query authority.emergency.list, or log in.',
      'stendar query needs --contract-digest',
    ],
    [
      'Check the list with `stendar query authority.emergency.list --contract-digest <digest>`.',
      'stendar query needs --contract-version',
    ],
    ['Run `stendar invoke exchange.plan --input <json>`.', 'stendar invoke needs --input-digest'],
  ])('rejects %s', async (text, problem) => {
    expect(await problemsOf(text)).toContain(problem);
  });

  it.each([
    'Run `stendar doctor`.',
    'Check the request with: stendar requests show <request-id>. If it is pending, accept it with: stendar requests decide <request-id> --accept or --reject.',
    'Run `stendar connections refresh <connection ID>`, then run `stendar doctor` again.',
    'The daemon is running. Stop the daemon with stendar daemon stop, then run stendar uninstall again.',
    'Another stendar install or uninstall is running.',
    'This version of stendar cannot show the terms of this kind of request.',
    'Note: stendar is already running.',
    'Use stendar to unlock the vault.',
    'The stendar daemon listens on a local socket.',
    'The retired stendar local setup exits 2.',
    'Run `stendar mcp setup` for each client.',
    'Run `sudo stendar setup --system --unlock-source unattended`.',
    'Use `stendar <command>`.',
    'Run `stendar messaging telegram decisions --mode <mode> [--accept-weakness]`.',
    'Run `stendar doctor | jq .` or `stendar doctor && stendar daemon status`.',
    'Run `stendar help doctor`.',
    'Run sudo stendar \u0001 --system again when it finishes.',
    'The `stendar local mcp` commands report that `stendar mcp setup` replaced them.',
    'Run `stendar wait <recordType>:<recordId> --after <version> --for <duration>`.',
    'Check with stendar query authority.emergency.list --contract-version <version> --contract-digest <digest>, or log in.',
    '`stendar invoke` and `stendar query` print the reference.',
    'An agent stops itself with `stendar invoke authority.emergency.stop`.',
  ])('accepts %s', async (text) => {
    expect(await problemsOf(text)).toEqual([]);
  });

  it('reads advice that source code builds by joining an array or adding strings', async () => {
    const source = [
      "const advice = ['stendar operation-recover', operation, key, ...(login ? ['--logn'] : [])].join(' ');",
      "const retry = 'Run stendar daemon ' + verb + ' --forse again.';",
      "const wrapped = 'Run ' + ('stendar doctor ' + '--wrapd') + '.';",
    ].join('\n');

    expect(await problemsIn(sourceTexts('fixture.ts', source))).toEqual([
      'stendar operation-recover has no option --logn',
      'no stendar daemon command has no option --forse',
      'stendar doctor has no option --wrapd',
    ]);
  });

  it('reads a fenced shell line with its continuation, stops at a comment, and starts each backtick or tilde block afresh', async () => {
    const document = [
      'Read the audit log:',
      '',
      '```bash',
      'stendar audit read --limit 10 \\',
      '  --no-such-flag',
      'stendar doctor # --live has not shipped',
      'stendar setup \\',
      '```',
      '```bash',
      'stendar doctor --nope',
      '```',
      '~~~sh',
      'stendar doctor --tilde \\',
      '~~~',
    ].join('\n');
    const failures = await failuresIn('fixture', documentTexts(document));

    expect(failures.map(({ line, command }) => ({ line, command }))).toEqual([
      { line: 4, command: 'stendar audit read --limit 10 --no-such-flag' },
      { line: 10, command: 'stendar doctor --nope' },
      { line: 13, command: 'stendar doctor --tilde' },
    ]);
  });
});
