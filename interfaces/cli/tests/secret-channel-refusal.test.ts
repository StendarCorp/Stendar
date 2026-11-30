import { afterEach, describe, expect, it } from 'vitest';
import { commandTokens, rejectsSecretChannel } from '../src/integration/secret-input.js';

const noSecrets: NodeJS.ProcessEnv = { PATH: '/usr/bin', STENDAR_STATE_DIR: '/tmp/stendar' };

describe('the secret channel refusal for command tokens', () => {
  it.each([
    ['no tokens at all', []],
    ['bare flags with no command', ['--version', '-h']],
    ['a bare integration command', ['invoke']],
    [
      'an integration command with its own value options as separate tokens',
      ['invoke', '--input', '{}', '--request-id', 'r-1'],
    ],
    [
      'an integration command with its own value options written inline',
      ['invoke', '--input={}', '--request-id=r-1', '--secret-fd=3'],
    ],
    ['the bare login flag of an integration command', ['capabilities', '--login']],
    ['a positional value that contains an equals sign', ['invoke', 'key=value']],
    [
      'an inline value option after a leading separator and the command',
      ['--', 'invoke', '--input={}'],
    ],
    ['a value option written inline by the command that owns it', ['query', '--arguments={}']],
    [
      'a setup option written inline',
      ['setup', '--profile=same-user', '--unlock-source=passphrase'],
    ],
    ['a bare secret flag on a command that reads no secret', ['doctor', '--passphrase', 'typed']],
    ['an inline option of a command that reads no secret', ['doctor', '--format=json']],
    [
      'an inline option of a command that reads no secret, after a flag before the command',
      ['-v', 'doctor', '--format=json'],
    ],
    [
      'an inline value option of an integration command, after a flag before the command',
      ['--login', 'invoke', '--input={}'],
    ],
  ] as const)('accepts %s', (_case, tokens) => {
    expect(rejectsSecretChannel(tokens, noSecrets)).toBe(false);
  });

  it.each([
    ['an inline flag with no command', ['--verbose=1']],
    ['an inline secret flag with no command', ['--passphrase=typed']],
    ['an inline flag after a separator with no command', ['--', '--input={}']],
    ['a bare --passphrase on an integration command', ['invoke', '--passphrase', 'typed']],
    ['a bare --secret on an integration command', ['capabilities', '--secret', 'typed']],
    ['a bare --password on an integration command', ['status', '--password', 'typed']],
    ['a bare secret flag before an integration command', ['--secret', 'status']],
    ['an inline --passphrase on a command that reads no secret', ['doctor', '--passphrase=typed']],
    ['an inline --secret on a command that reads no secret', ['doctor', '--secret=typed']],
    ['an inline --password on a command that reads no secret', ['doctor', '--password=typed']],
    ['an inline --login on a command that reads no secret', ['doctor', '--login=typed']],
    ['an inline --login on an integration command', ['invoke', '--login=typed']],
    [
      'an inline secret flag after the separator that ends the options',
      ['doctor', '--', '--passphrase=typed'],
    ],
    [
      'an integration value option written inline on a command that reads no secret',
      ['doctor', '--input={}'],
    ],
    [
      'a value option written inline by an integration command that does not own it',
      ['invoke', '--arguments={}'],
    ],
    ['an unknown option written inline on an integration command', ['invoke', '--format=json']],
    ['an inline value on a setup flag that takes no value', ['setup', '--receipt=yes']],
    [
      'an integration value option written inline after an empty command name',
      ['', 'invoke', '--input={}'],
    ],
    ['an integration value option written inline before the command', ['--input={}', 'invoke']],
    [
      'an integration value option written inline after the separator that ends the options',
      ['invoke', '--', '--input={}'],
    ],
  ] as const)('refuses %s', (_case, tokens) => {
    expect(rejectsSecretChannel(tokens, noSecrets)).toBe(true);
  });

  const secretVariables = [
    'STENDAR_PASSPHRASE',
    'STENDAR_SECRET',
    'STENDAR_PASSWORD',
    'STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE',
  ];

  it.each(secretVariables)(
    'refuses an integration command when %s is set, even to nothing',
    (name) => {
      const env = { ...noSecrets, [name]: '' };

      expect({
        integration: rejectsSecretChannel(['invoke'], env),
        afterSeparator: rejectsSecretChannel(['--', 'wait'], env),
      }).toEqual({ integration: true, afterSeparator: true });
    },
  );

  it.each(secretVariables)(
    'accepts a command outside the integration commands and a help request when %s is set',
    (name) => {
      const env = { ...noSecrets, [name]: '' };

      expect({
        otherCommand: rejectsSecretChannel(['doctor'], env),
        help: rejectsSecretChannel(['invoke', '--help'], env),
        shortHelp: rejectsSecretChannel(['setup', '-h'], env),
      }).toEqual({ otherCommand: false, help: false, shortHelp: false });
    },
  );

  it('accepts an integration command when only other variables are set', () => {
    expect(rejectsSecretChannel(['invoke'], { ...noSecrets, STENDAR_TOKEN_FILE: '/tmp/x' })).toBe(
      false,
    );
  });
});

describe('the command tokens the secret channel refusal reads', () => {
  const launched = process.argv;

  afterEach(() => {
    process.argv = launched;
  });

  it('takes user tokens as given', () => {
    const argv = ['invoke', '--input={}'];

    const tokens = commandTokens(argv, { from: 'user' });

    expect(tokens).toEqual(['invoke', '--input={}']);
  });

  it.each([
    ['from node', { from: 'node' }],
    ['with no source', undefined],
  ] as const)('skips the executable and script of node tokens %s', (_source, options) => {
    expect(commandTokens(['/usr/bin/node', '/opt/stendar.js', 'invoke'], options)).toEqual([
      'invoke',
    ]);
  });

  it('reads the process arguments after the executable and script when given no tokens', () => {
    process.argv = ['/usr/bin/node', '/opt/stendar.js', 'status', '--login'];

    expect(commandTokens(undefined, undefined)).toEqual(['status', '--login']);
  });
});
