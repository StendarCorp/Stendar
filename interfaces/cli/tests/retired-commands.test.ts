import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';

import { createCli } from '../src/cli.js';
import { RetiredCommandUnavailableError } from '../src/commands/retired.js';
import { matching } from '../../../tests/matchers.js';

const runCli = async (args: string[]): Promise<void> => {
  await createCli().parseAsync(args, { from: 'user' });
};

const RETIRED_TOP_LEVEL_COMMANDS = ['quote', 'balance', 'positions'] as const;

const retiredMoneyMessage = (commandName: string): string =>
  `stendar ${commandName} was removed. Read balances with \`stendar books balances\`, and orders and fills with \`stendar books orders\` and \`stendar books fills\`.`;

const cliSrcRoot = join(dirname(fileURLToPath(import.meta.url)), '../src');

interface LeafInvocation {
  readonly path: string;
  readonly args: readonly string[];
}

const leafInvocations = (command: Command, path: readonly string[]): LeafInvocation[] =>
  command.commands.length === 0
    ? [
        {
          path: path.join(' '),
          args: [
            ...path,
            ...command.options.flatMap((option) =>
              option.mandatory && option.long !== undefined ? [option.long, 'value-1'] : [],
            ),
          ],
        },
      ]
    : command.commands.flatMap((child) => leafInvocations(child, [...path, child.name()]));

describe('retired legacy setup commands', () => {
  const rejection = async (
    args: readonly string[],
    dependencies: Parameters<typeof createCli>[0] = {},
  ): Promise<unknown> =>
    createCli(dependencies)
      .parseAsync([...args], { from: 'user' })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

  it.each([
    [['init'], 'stendar init was retired.'],
    [['init', '--out', 'stendar.config.yaml'], 'stendar init was retired.'],
    [['migrate-strategy'], 'stendar migrate-strategy was retired.'],
    [
      ['migrate-strategy', 'strategy.yaml', '--workspace-id', 'workspace_1', '--allow-errors'],
      'stendar migrate-strategy was retired.',
    ],
    [['help', 'init'], 'stendar init was retired.'],
    [
      ['local', 'setup', 'secret-store', 'configure'],
      'stendar local setup secret-store configure was retired.',
    ],
    [
      [
        'local',
        'setup',
        'secret-store',
        'configure',
        '--mode',
        'encrypted-file',
        '--passphrase-stdin',
      ],
      'stendar local setup secret-store configure was retired.',
    ],
    [['local', 'setup', 'secret-store'], 'stendar local setup secret-store was retired.'],
  ])(
    'rejects %j with the retired result and exit code 2 without reading a file',
    async (args, message) => {
      const readFile = vi.fn();

      await expect(rejection(args, { readFile })).resolves.toEqual(
        matching.objectContaining({ exitCode: 2, message, result: { kind: 'retired' } }),
      );
      expect(readFile).not.toHaveBeenCalled();
    },
  );

  it('does not list init or migrate-strategy in help', () => {
    const help = createCli().helpInformation();
    expect(help).not.toMatch(/^\s+init\b/mu);
    expect(help).not.toMatch(/^\s+migrate-strategy\b/mu);
  });
});

describe('retired DeFiRuntime CLI commands', () => {
  it('does not list top-level quote, balance, or positions in help', () => {
    const help = createCli().helpInformation();
    for (const name of RETIRED_TOP_LEVEL_COMMANDS) {
      expect(help, help).not.toMatch(new RegExp(`^\\s+${name}\\b`, 'mu'));
    }
    expect(help).toMatch(/^\s+local\b/mu);
  });

  it('lists the active new-root audit command', () => {
    const audit = createCli().commands.find((command) => command.name() === 'audit');
    expect(audit?.helpInformation()).toMatch(/^\s+(read|verify|export)\b/mu);
  });

  it.each(RETIRED_TOP_LEVEL_COMMANDS)(
    'fails %s with guidance to stendar local',
    async (command) => {
      await expect(runCli([command])).rejects.toThrow(retiredMoneyMessage(command));
    },
  );

  it.each(RETIRED_TOP_LEVEL_COMMANDS)(
    'fails leftover %s flags with guidance to stendar local',
    async (command) => {
      await expect(
        runCli([command, '--config', 'stendar.config.yaml', '--chain', 'solana-mainnet']),
      ).rejects.toThrow(retiredMoneyMessage(command));
    },
  );

  it.each(RETIRED_TOP_LEVEL_COMMANDS)(
    'fails leftover %s with the retired result and the rejection exit code',
    async (command) => {
      await expect(runCli([command])).rejects.toEqual(
        matching.objectContaining({
          result: { kind: 'retired' },
          exitCode: 2,
          message: retiredMoneyMessage(command),
        }),
      );
    },
  );

  it('fails leftover quote positionals and flags with guidance to stendar local', async () => {
    await expect(
      runCli(['quote', 'SOL', 'USDC', '1.5', '--config', 'stendar.config.yaml']),
    ).rejects.toThrow(retiredMoneyMessage('quote'));
  });

  it.each(RETIRED_TOP_LEVEL_COMMANDS)(
    'fails help %s with guidance instead of exiting zero',
    async (command) => {
      await expect(runCli(['help', command])).rejects.toThrow(retiredMoneyMessage(command));
    },
  );

  it('does not export a DeFiRuntime factory', async () => {
    const exported = await import('../src/index.js');
    expect(Object.hasOwn(exported, 'createRuntimeFromConfig')).toBe(false);
  });

  it('does not construct DeFiRuntime or AuditLogger in CLI sources', () => {
    const sourceFiles = globSync('**/*.ts', { cwd: cliSrcRoot }).map((relativePath) =>
      relativePath.replaceAll('\\', '/'),
    );
    expect(sourceFiles).toEqual(
      matching.arrayContaining(['cli.ts', 'commands/retired.ts', 'index.ts']),
    );

    const offences = sourceFiles.flatMap((relativePath) => {
      const filePath = join(cliSrcRoot, relativePath);
      const text = readFileSync(filePath, 'utf8');
      const hits: string[] = [];
      if (/\bDeFiRuntime\b/u.test(text)) {
        hits.push(`${relativePath}: DeFiRuntime`);
      }
      if (/\bAuditLogger\b/u.test(text)) {
        hits.push(`${relativePath}: AuditLogger`);
      }
      if (/\bcreateRuntimeFromConfig\b/u.test(text)) {
        hits.push(`${relativePath}: createRuntimeFromConfig`);
      }
      return hits;
    });
    expect(offences).toEqual([]);
  });

  it('removes the legacy agent-identity command instead of retaining a hidden route', () => {
    const cli = createCli();
    expect(cli.commands.find((command) => command.name() === 'agent-identity')).toBeUndefined();
  });

  it('rejects legacy local MCP install as replaced by stendar mcp setup without creating a client', async () => {
    const cli = createCli();

    await expect(
      cli.parseAsync(['local', 'mcp', 'install', '--write'], { from: 'user' }),
    ).rejects.toEqual(
      matching.objectContaining({
        result: { kind: 'replaced', replacement: 'stendar mcp setup' },
        message:
          'stendar local mcp install is unavailable on the composed daemon. Use `stendar mcp setup`.',
        exitCode: 2,
      }),
    );
  });

  describe('local retirement map', () => {
    const replaced = (replacement: string) => ({ kind: 'replaced', replacement }) as const;
    const until = (restoringUnit: string) => ({ kind: 'unavailable', restoringUnit }) as const;

    const rejection = async (args: readonly string[]): Promise<unknown> =>
      createCli()
        .parseAsync(['local', ...args], { from: 'user' })
        .then(
          () => undefined,
          (error: unknown) => error,
        );

    it.each([
      [
        'audit',
        replaced('stendar audit'),
        'stendar local audit is unavailable on the composed daemon. Use `stendar audit`.',
      ],
      [
        'capabilities',
        replaced('stendar capabilities'),
        'stendar local capabilities is unavailable on the composed daemon. Use `stendar capabilities`.',
      ],
      [
        'health',
        replaced('stendar status'),
        'stendar local health is unavailable on the composed daemon. Use `stendar status`.',
      ],
      [
        'readiness',
        replaced('stendar doctor'),
        'stendar local readiness is unavailable on the composed daemon. Use `stendar doctor`.',
      ],
      [
        'setup status',
        replaced('stendar status'),
        'stendar local setup status is unavailable on the composed daemon. Use `stendar status`.',
      ],
      [
        'action',
        replaced('stendar actions'),
        'stendar local action is unavailable on the composed daemon. Use `stendar actions`.',
      ],
      [
        'policy',
        replaced('stendar policy'),
        'stendar local policy is unavailable on the composed daemon. Use `stendar policy`.',
      ],
      [
        'standing-authorization',
        replaced('stendar standing-authorizations'),
        'stendar local standing-authorization is unavailable on the composed daemon. Use `stendar standing-authorizations`.',
      ],
      [
        'standing-live',
        replaced('stendar standing-authorizations'),
        'stendar local standing-live is unavailable on the composed daemon. Use `stendar standing-authorizations`.',
      ],
      [
        'trust standing-live',
        replaced('stendar standing-authorizations'),
        'stendar local trust standing-live is unavailable on the composed daemon. Use `stendar standing-authorizations`.',
      ],
      [
        'wallet standing-authorization',
        replaced('stendar standing-authorizations'),
        'stendar local wallet standing-authorization is unavailable on the composed daemon. Use `stendar standing-authorizations`.',
      ],
      [
        'trust kill-switch',
        replaced('stendar emergency'),
        'stendar local trust kill-switch is unavailable on the composed daemon. Use `stendar emergency`.',
      ],
      [
        'trust kill-switch-clear',
        replaced('stendar emergency'),
        'stendar local trust kill-switch-clear is unavailable on the composed daemon. Use `stendar emergency`.',
      ],
      ['backtests', until('M13'), 'stendar local backtests is unavailable until M13.'],
      ['config', until('M15'), 'stendar local config is unavailable until M15.'],
      ['financial', until('M12'), 'stendar local financial is unavailable until M12.'],
      ['policy replay', until('M13'), 'stendar local policy replay is unavailable until M13.'],
      [
        'policy replay-list',
        until('M13'),
        'stendar local policy replay-list is unavailable until M13.',
      ],
      [
        'policy suggestion',
        until('M13'),
        'stendar local policy suggestion is unavailable until M13.',
      ],
      ['schedule', { kind: 'retired' } as const, 'stendar local schedule was retired.'],
      ['trading', until('M5'), 'stendar local trading is unavailable until M5.'],
      ['trust disclosure', until('M5'), 'stendar local trust disclosure is unavailable until M5.'],
      ['trust limits', until('M5'), 'stendar local trust limits is unavailable until M5.'],
      [
        'trust live-preview',
        until('M5'),
        'stendar local trust live-preview is unavailable until M5.',
      ],
      [
        'trust release-gates',
        until('M5'),
        'stendar local trust release-gates is unavailable until M5.',
      ],
      ['wallet', until('M7'), 'stendar local wallet is unavailable until M7.'],
      ['workflow', until('M6'), 'stendar local workflow is unavailable until M6.'],
      ['workspace', until('M15'), 'stendar local workspace is unavailable until M15.'],
      ['broker', until('M5'), 'stendar local broker is unavailable until M5.'],
      ['byo', until('M14'), 'stendar local byo is unavailable until M14.'],
      ['commerce', until('M11'), 'stendar local commerce is unavailable until M11.'],
      [
        'connector',
        replaced('stendar connections'),
        'stendar local connector is unavailable on the composed daemon. Use `stendar connections`.',
      ],
      ['market-data', until('M13'), 'stendar local market-data is unavailable until M13.'],
      ['package', until('M14'), 'stendar local package is unavailable until M14.'],
      [
        'setup',
        replaced('stendar connections'),
        'stendar local setup is unavailable on the composed daemon. Use `stendar connections`.',
      ],
      ['agent', until('M14'), 'stendar local agent is unavailable until M14.'],
      ['agents', until('M14'), 'stendar local agents is unavailable until M14.'],
      [
        'mcp',
        replaced('stendar mcp setup'),
        'stendar local mcp is unavailable on the composed daemon. Use `stendar mcp setup`.',
      ],
      ['module', until('M14'), 'stendar local module is unavailable until M14.'],
      ['remote-mcp', until('M14'), 'stendar local remote-mcp is unavailable until M14.'],
      ['sandbox', until('M14'), 'stendar local sandbox is unavailable until M14.'],
      ['tool', until('M14'), 'stendar local tool is unavailable until M14.'],
      ['activity-ledger', until('M15'), 'stendar local activity-ledger is unavailable until M15.'],
      ['trust', until('M15'), 'stendar local trust is unavailable until M15.'],
    ])(
      'returns the mapped result for stendar local %s with exit code 2',
      async (path, result, message) => {
        await expect(rejection(path.split(' '))).resolves.toEqual(
          matching.objectContaining({ exitCode: 2, message, result }),
        );
      },
    );

    it('names a positional value after the command path in the retirement message', async () => {
      await expect(rejection(['trust', 'disclosure', 'accept', 'gate_1'])).resolves.toEqual(
        matching.objectContaining({
          exitCode: 2,
          message: 'stendar local trust disclosure accept gate_1 is unavailable until M5.',
          result: until('M5'),
        }),
      );
    });

    it('stops the command path at the first option', async () => {
      await expect(
        rejection(['wallet', 'signer-key', 'list', '--workspace-id', 'workspace_1']),
      ).resolves.toEqual(
        matching.objectContaining({
          message: 'stendar local wallet signer-key list is unavailable until M7.',
          result: until('M7'),
        }),
      );
    });

    it('reports an unknown subcommand of a retired family with the family retirement', async () => {
      await expect(rejection(['wallet', 'not-a-command'])).resolves.toEqual(
        matching.objectContaining({
          exitCode: 2,
          message: 'stendar local wallet not-a-command is unavailable until M7.',
          result: until('M7'),
        }),
      );
    });

    it.each([
      [['wallet', '--help'], 'stendar local wallet is unavailable until M7.'],
      [['help', 'wallet'], 'stendar local wallet is unavailable until M7.'],
      [
        ['trust', 'kill-switch', '--help'],
        'stendar local trust kill-switch is unavailable on the composed daemon. Use `stendar emergency`.',
      ],
    ])('fails help for retired %j closed with its retirement', async (args, message) => {
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('help exited');
      });
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        await expect(rejection(args)).resolves.toEqual(
          matching.objectContaining({ exitCode: 2, message }),
        );
      } finally {
        exit.mockRestore();
        stdout.mockRestore();
      }
    });

    it('keeps an unknown local family an unknown command instead of a retirement', async () => {
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('commander exited');
      });
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const error = await rejection(['not-a-family']);
        expect(error).not.toBeInstanceOf(RetiredCommandUnavailableError);
        expect(exit).toHaveBeenCalledWith(1);
        expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(
          'unknown command',
        );
      } finally {
        exit.mockRestore();
        stderr.mockRestore();
      }
    });
  });

  it('retires connector scaffold with the local byo result', async () => {
    await expect(
      createCli().parseAsync(
        ['connector', 'scaffold', '--source-type', 'mcp', '--out', 'scaffold.json'],
        { from: 'user' },
      ),
    ).rejects.toEqual(
      matching.objectContaining({
        result: { kind: 'unavailable', restoringUnit: 'M14' },
        exitCode: 2,
        message: 'stendar connector scaffold is unavailable until M14.',
      }),
    );
  });

  it('mounts stendar mcp with setup and remote as its only commands', () => {
    const mcp = createCli().commands.find((command) => command.name() === 'mcp');
    expect(mcp?.commands.map((command) => command.name())).toEqual(['setup', 'remote']);
  });

  it('uses the typed unavailable error for retired command failures', () => {
    const error = new RetiredCommandUnavailableError('local action', {
      kind: 'replaced',
      replacement: 'stendar actions',
    });
    expect(error.result).toEqual({ kind: 'replaced', replacement: 'stendar actions' });
    expect(error.message).toBe(
      'stendar local action is unavailable on the composed daemon. Use `stendar actions`.',
    );
    expect(error.exitCode).toBe(2);
  });

  it.each([
    [['local', 'health'], { kind: 'replaced', replacement: 'stendar status' }],
    [['local', 'capabilities'], { kind: 'replaced', replacement: 'stendar capabilities' }],
    [['local', 'readiness'], { kind: 'replaced', replacement: 'stendar doctor' }],
    [['local', 'audit', 'verify'], { kind: 'replaced', replacement: 'stendar audit' }],
    [['local', 'setup', 'status'], { kind: 'replaced', replacement: 'stendar status' }],
    [
      ['local', 'setup', 'credential-requests', 'list'],
      { kind: 'replaced', replacement: 'stendar connections' },
    ],
    [
      ['local', 'setup', 'credential-requests', 'fulfill', 'request-1'],
      { kind: 'replaced', replacement: 'stendar connections' },
    ],
    [['local', 'connector', 'list'], { kind: 'replaced', replacement: 'stendar connections' }],
    [['local', 'package', 'channel', 'list'], { kind: 'unavailable', restoringUnit: 'M14' }],
    [['local', 'workspace', 'create'], { kind: 'unavailable', restoringUnit: 'M15' }],
    [['local', 'config', 'get'], { kind: 'unavailable', restoringUnit: 'M15' }],
    [['local', 'workflow', 'list'], { kind: 'unavailable', restoringUnit: 'M6' }],
    [['local', 'policy', 'replay'], { kind: 'unavailable', restoringUnit: 'M13' }],
    [['local', 'policy', 'replay-list'], { kind: 'unavailable', restoringUnit: 'M13' }],
    [['local', 'policy', 'suggestion', 'list'], { kind: 'unavailable', restoringUnit: 'M13' }],
    [['local', 'trading', 'order', 'preview'], { kind: 'unavailable', restoringUnit: 'M5' }],
    [['local', 'financial', 'summary'], { kind: 'unavailable', restoringUnit: 'M12' }],
    [['local', 'backtests', 'list'], { kind: 'unavailable', restoringUnit: 'M13' }],
    [['local', 'trust', 'release-gates'], { kind: 'unavailable', restoringUnit: 'M5' }],
    [['local', 'trust', 'limits', 'update'], { kind: 'unavailable', restoringUnit: 'M5' }],
    [['local', 'trust', 'live-preview'], { kind: 'unavailable', restoringUnit: 'M5' }],
    [
      ['local', 'trust', 'disclosure', 'accept', 'gate_1'],
      { kind: 'unavailable', restoringUnit: 'M5' },
    ],
  ])('reports %j against the composed daemon as %j', async (args, result) => {
    await expect(createCli().parseAsync(args, { from: 'user' })).rejects.toEqual(
      matching.objectContaining({ result, exitCode: 2 }),
    );
  });

  it('retires every registered local command path', async () => {
    const cli = createCli();
    const local = cli.commands.find((command) => command.name() === 'local');
    const invocations = local === undefined ? [] : leafInvocations(local, ['local']);
    expect(invocations.map(({ path }) => path)).toEqual(
      matching.arrayContaining([
        'local broker',
        'local byo',
        'local commerce',
        'local connector',
        'local market-data',
        'local package',
        'local setup',
      ]),
    );

    const reached: string[] = [];
    for (const { path, args } of invocations) {
      const retired = await cli.parseAsync([...args], { from: 'user' }).then(
        () => false,
        (error: unknown) => error instanceof RetiredCommandUnavailableError,
      );
      if (!retired) reached.push(path);
    }
    expect(reached).toEqual([]);
  });

  it.each([
    [
      ['local', 'action', 'list'],
      'stendar actions',
      'stendar local action list is unavailable on the composed daemon. Use `stendar actions`.',
    ],
    [
      ['local', 'policy', 'get'],
      'stendar policy',
      'stendar local policy get is unavailable on the composed daemon. Use `stendar policy`.',
    ],
    [
      ['local', 'trust', 'standing-live', 'list'],
      'stendar standing-authorizations',
      'stendar local trust standing-live list is unavailable on the composed daemon. Use `stendar standing-authorizations`.',
    ],
    [
      ['local', 'trust', 'kill-switch'],
      'stendar emergency',
      'stendar local trust kill-switch is unavailable on the composed daemon. Use `stendar emergency`.',
    ],
    [
      ['local', 'trust', 'kill-switch-clear'],
      'stendar emergency',
      'stendar local trust kill-switch-clear is unavailable on the composed daemon. Use `stendar emergency`.',
    ],
  ])(
    'reports %j as replaced by its curated command %s under the full command path',
    async (args, replacement, message) => {
      await expect(createCli().parseAsync(args, { from: 'user' })).rejects.toEqual(
        matching.objectContaining({
          exitCode: 2,
          message,
          result: { kind: 'replaced', replacement },
        }),
      );
    },
  );

  it('reports schedule as retired and keeps the invoked command name with exit code 2', async () => {
    await expect(createCli().parseAsync(['local', 'schedule'], { from: 'user' })).rejects.toEqual(
      matching.objectContaining({
        exitCode: 2,
        message: 'stendar local schedule was retired.',
        result: { kind: 'retired' },
      }),
    );
    await expect(
      createCli().parseAsync(['local', 'schedule', 'list'], { from: 'user' }),
    ).rejects.toEqual(
      matching.objectContaining({
        exitCode: 2,
        message: 'stendar local schedule list was retired.',
        result: { kind: 'retired' },
      }),
    );
  });

  it('does not read or plumb the legacy local-runtime token in CLI sources', () => {
    const sourceFiles = globSync('**/*.ts', { cwd: cliSrcRoot }).map((relativePath) =>
      relativePath.replaceAll('\\', '/'),
    );
    const tokenName = ['STENDAR', 'LOCAL', 'RUNTIME', 'TOKEN'].join('_');
    const offences = sourceFiles.flatMap((relativePath) => {
      const text = readFileSync(join(cliSrcRoot, relativePath), 'utf8');
      return text
        .split('\n')
        .filter((line) => line.includes(tokenName))
        .map((line) => `${relativePath}:${line.trim()}`);
    });
    expect(offences).toEqual([]);
  });
});
