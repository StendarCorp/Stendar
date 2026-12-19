import { Command, CommanderError } from 'commander';
import { describe, expect, it } from 'vitest';
import { createCli } from '../src/cli.js';

const parseError = async (
  argv: readonly string[],
): Promise<{ readonly text: string; readonly exitCode: number }> => {
  let written = '';
  const capture = (command: Command): void => {
    command.exitOverride();
    command.configureOutput({
      writeOut: () => undefined,
      writeErr: (text) => {
        written += text;
      },
    });
    for (const child of command.commands) capture(child);
  };
  const program = createCli();
  capture(program);
  const error = await program.parseAsync([...argv], { from: 'user' }).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof CommanderError)) throw new Error(`${argv.join(' ')} parsed without error`);
  return { text: written, exitCode: error.exitCode };
};

describe('a mistyped option or command', () => {
  it.each([
    [
      ['daemon', 'start', '--lockd'],
      "error: unknown option. Did you mean '--locked'?\nRun 'stendar daemon start --help' to see its options.\n",
    ],
    [
      ['daemon', 'start', '--lockd=value-1'],
      "error: unknown option. Did you mean '--locked'?\nRun 'stendar daemon start --help' to see its options.\n",
    ],
    [
      ['doctor', '--verbose'],
      "error: unknown option.\nRun 'stendar doctor --help' to see its options.\n",
    ],
    [['--bogus'], "error: unknown option.\nRun 'stendar --help' to see its options.\n"],
    [
      ['audit', 'read', '--automaton'],
      "error: unknown option.\nRun 'stendar audit read --help' to see its options.\n",
    ],
    [
      ['deamon', 'start'],
      "error: unknown command. Did you mean 'daemon'?\nRun 'stendar --help' to see its commands.\n",
    ],
    [
      ['daemon', 'strat'],
      "error: unknown command. Did you mean 'start'?\nRun 'stendar daemon --help' to see its commands.\n",
    ],
  ])('%j names any close registered match and the help that lists the rest', async (argv, text) => {
    expect(await parseError(argv)).toEqual({ text, exitCode: 1 });
  });

  it.each([
    [['daemon', 'unlock', '--automation']],
    [['daemon', 'start', '--lockd\uFF1Dq7-unique-token-91']],
    [['daemon', 'start', '-q7-unique-token-91']],
  ])('%j echoes nothing that was typed', async (argv) => {
    const { text, exitCode } = await parseError(argv);
    expect(exitCode).toBe(1);
    expect(text).toContain("Run 'stendar daemon");
    expect(text).not.toContain('automation');
    expect(text).not.toContain('q7-unique');
    expect(text).not.toContain('lockd');
  });
});
