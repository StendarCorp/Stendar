import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { createCli } from '../src/cli.js';
import {
  aiClientMarkers,
  automationFlag,
  withoutAiClientMarkers,
} from '../src/integration/index.js';

const commandAt = (program: Command, path: readonly string[]): Command => {
  let current = program;
  for (const name of path) {
    const next = current.commands.find((command) => command.name() === name);
    if (next === undefined) throw new Error(`missing command ${path.join(' ')}`);
    current = next;
  }
  return current;
};

const everyCommand = (command: Command): readonly Command[] => [
  command,
  ...command.commands.flatMap(everyCommand),
];

const loginCommands: readonly (readonly string[])[] = [
  ['setup'],
  ['status'],
  ['capabilities'],
  ['describe'],
  ['invoke'],
  ['wait'],
  ['doctor'],
  ['recover'],
  ['routes', 'set', 'global'],
  ['recovery-codes', 'replace'],
  ['standing-authorizations', 'request'],
  ['policy', 'request'],
  ['approval-settings', 'set'],
  ['requests', 'decide'],
  ['proposals', 'decide'],
  ['exchange', 'plan'],
  ['exchange', 'propose'],
  ['credential', 'issue'],
  ['credential', 'revoke'],
  ['audit', 'verify'],
  ['messaging', 'telegram', 'connect'],
];

describe('login passphrase entry', () => {
  it.each(loginCommands)(
    'declares a hidden automation flag on %s and keeps it out of help',
    (...path) => {
      const command = commandAt(createCli(), path);
      const option = command.options.find((entry) => entry.long === automationFlag);
      expect(option?.hidden).toBe(true);
      expect(command.helpInformation()).not.toContain(automationFlag);
    },
  );

  it('declares the hidden automation flag on every command that takes a login passphrase descriptor', () => {
    const readers = everyCommand(createCli()).filter(
      (command) =>
        command.name() === 'recover' ||
        command.options.some((entry) => entry.long === '--secret-fd'),
    );
    expect(readers.map((command) => command.name())).toContain('doctor');
    for (const command of readers) {
      expect(command.options.find((entry) => entry.long === automationFlag)?.hidden).toBe(true);
    }
  });

  it('keeps the automation flag hidden on every command that accepts it', () => {
    const accepting = everyCommand(createCli()).filter((command) =>
      command.options.some((entry) => entry.long === automationFlag),
    );
    for (const command of accepting) {
      expect(command.options.find((entry) => entry.long === automationFlag)?.hidden).toBe(true);
      expect(command.helpInformation()).not.toContain(automationFlag);
    }
  });

  it('names the weak login passphrase override --accept-login-passphrase on setup and recover', () => {
    const program = createCli();
    for (const path of [['setup'], ['recover']]) {
      const longs = commandAt(program, path).options.map((entry) => entry.long);
      expect(longs).toContain('--accept-login-passphrase');
      expect(longs).not.toContain('--accept-passphrase');
    }
  });

  it('removes every AI client marker from an environment and keeps the rest', () => {
    const marked = Object.fromEntries(aiClientMarkers.map((name) => [name, '1']));
    expect(withoutAiClientMarkers({ ...marked, PATH: '/bin', HOME: '/home/test' })).toEqual({
      PATH: '/bin',
      HOME: '/home/test',
    });
  });
});
