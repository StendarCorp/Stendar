import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  featureChanges,
  runFeatureVerificationCheck,
  watchedButUnused,
  watchedDeclarations,
} from '../ci/feature-verification.ts';

import { matching } from '../../tests/matchers.js';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';

const registry = 'tooling/verify-stendar/src/scenarios/registry.ts';
const registration =
  "import { demoScenario } from './demo.js';\nexport const productionScenarios = [demoScenario];\n";
const originalScenario =
  "const observe = async (context) => context.runCli(['status']);\nexport const demoScenario = { name: 'demo', phases: { mutation: observe } };\n";
const scenario = 'tooling/verify-stendar/src/scenarios/demo.ts';
const featureMap = '.agents/skills/verify-stendar/features/demo.md';
const repositories: string[] = [];
const httpLauncher = 'ai/mcp/src/programs/streamable-http.ts';
const stdioLauncher = 'ai/mcp/src/programs/stdio.ts';
const httpFixture = [
  "import { parseArgs } from 'node:util';",
  "parseArgs({ strict: true, options: { credential: { type: 'string' } } });",
].join('\n');
const stdioFixture = "const CREDENTIAL_FLAG = '--credential';\n";

afterEach(() => {
  for (const repository of repositories.splice(0)) rmSync(repository, { recursive: true });
});

function modules(namespaces: string[]) {
  return JSON.stringify({
    modules: [
      { id: 'cli-integration', roots: ['interfaces/cli/src/integration'] },
      { id: 'package-cli', roots: ['interfaces/cli/src/cli.ts'] },
      { id: 'package-mcp', roots: ['ai/mcp'] },
      {
        id: 'control-doctor',
        roots: ['control/src/doctor'],
        registrations: namespaces.map((namespace) => ({
          namespace,
          sourcePath: 'control/src/doctor/operations.ts',
          targetInterface: 'control/src/doctor/index.ts',
          registeredByModuleId: 'control-doctor',
        })),
      },
    ],
  });
}

const commandsV1 = [
  'export const register = (program) => {',
  "  program.command('status').option('--json');",
  '};',
  '',
].join('\n');

function repository(
  register = commandsV1,
  server = "const STATUS_TOOL = 'stendar_status';\nregisterTool(STATUS_TOOL);\n",
) {
  const cwd = mkdtempSync(join(tmpdir(), 'stendar-feature-verification-'));
  repositories.push(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (path: string, value: string) => {
    mkdirSync(join(cwd, path, '..'), { recursive: true });
    writeFileSync(join(cwd, path), value);
  };
  const commit = (message = 'fixture') => {
    git('add', '-A');
    git(
      '-c',
      'user.name=Stendar',
      '-c',
      'user.email=216351538+StendarCorp@users.noreply.github.com',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-qm',
      message,
    );
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  write('scripts/ci/modules.json', modules(['doctor.read']));
  write('interfaces/cli/src/integration/register.ts', register);
  write('interfaces/cli/src/integration/tests/register.test.ts', "program.command('fixture');\n");
  write('ai/mcp/src/server.ts', server);
  write(httpLauncher, httpFixture);
  write(stdioLauncher, stdioFixture);
  write(registry, registration);
  write(scenario, originalScenario);
  write(featureMap, '# Demo\nCheck status.\n');
  const base = commit();
  const check = (head: string, before = base) =>
    runFeatureVerificationCheck({
      cwd,
      mergeBase: before,
      head,
      base: before,
      changedPaths: git('diff', '--no-renames', '--name-only', `${before}..${head}`)
        .split('\n')
        .filter(Boolean),
    });
  return { cwd, base, write, commit, check };
}

const watched = watchedDeclarations(process.cwd());

it.each([...watched])('finds what it looks for in the real code: %s', (name, found) => {
  expect(found.length > 0).toBe(!watchedButUnused.has(name));
});

it('names only declarations it watches as unused', () => {
  expect([...watched.keys()]).toEqual(matching.arrayContaining([...watchedButUnused]));
});

describe('feature changes the runtime verifier must cover', () => {
  it('fails a new CLI command that adds no executable scenario change', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      commandsV1.replace("--json');", "--json');\n  program.command('demo');"),
    );
    expect(repo.check(repo.commit())).toMatchObject({
      changes: ['CLI command declarations in interfaces/cli/src/integration/register.ts'],
      failures: [
        matching.stringContaining(
          'or give the reason the verifier needs no change in a "Verifier-Exemption: <reason>" commit trailer.',
        ),
      ],
    });
  });

  it('treats a changed option as a changed command', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      commandsV1.replace('--json', '--yaml'),
    );
    expect(repo.check(repo.commit()).failures).toHaveLength(1);
  });

  it('fails a new MCP tool', () => {
    const repo = repository();
    repo.write(
      'ai/mcp/src/server.ts',
      "const STATUS_TOOL = 'stendar_status';\nregisterTool(STATUS_TOOL);\nregisterTool('stendar_demo');\n",
    );
    expect(repo.check(repo.commit())).toMatchObject({
      changes: ['MCP tool declarations in ai/mcp/src/server.ts'],
      failures: [matching.any(String)],
    });
  });

  it('fails an MCP tool whose input schema changed', () => {
    const repo = repository();
    repo.write(
      'ai/mcp/src/server.ts',
      "const STATUS_TOOL = 'stendar_status';\nregisterTool(STATUS_TOOL, { inputSchema: StatusInput });\n",
    );
    expect(repo.check(repo.commit()).changes).toEqual([
      'MCP tool declarations in ai/mcp/src/server.ts',
    ]);
  });

  it('sees a changed option whose declaration is split over lines', () => {
    const split = commandsV1.replace(
      ".option('--json');",
      "\n    .option(\n      '--json',\n    );",
    );
    const repo = repository(split);
    repo.write('interfaces/cli/src/integration/register.ts', split.replace('--json', '--yaml'));
    expect(repo.check(repo.commit()).changes).toEqual([
      'CLI command declarations in interfaces/cli/src/integration/register.ts',
    ]);
  });

  it('passes a command named only inside a string or a comment', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      commandsV1.replace(
        '};',
        "  const hint = \"run program.command('demo') or .option('--yaml')\";\n  // program.command('other');\n};",
      ),
    );
    expect(repo.check(repo.commit())).toMatchObject({ changes: [], failures: [] });
  });

  it('passes a formatting-only change to the declarations', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      [
        'export const register = (program) => {',
        '  program',
        '    .command("status" /* shown in help */)',
        '    .option(',
        '      "--json",',
        '    );',
        '};',
        '',
      ].join('\n'),
    );
    expect(repo.check(repo.commit())).toMatchObject({ changes: [], failures: [] });
  });

  it('sees a changed schema bound that follows a regular expression literal', () => {
    const server = (bound: number) =>
      `registerTool('stendar_status', { inputSchema: z.string().regex(/https?:\\/\\/,)/).max(${bound}) });\n`;
    const repo = repository(commandsV1, server(10));
    repo.write('ai/mcp/src/server.ts', server(99));
    expect(repo.check(repo.commit()).changes).toEqual([
      'MCP tool declarations in ai/mcp/src/server.ts',
    ]);
  });

  it('passes a plain function call that shares a command method name', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      commandsV1.replace('};', "  option('--yaml');\n};"),
    );
    expect(repo.check(repo.commit())).toMatchObject({ changes: [], failures: [] });
  });

  it('fails a new operation contract', () => {
    const repo = repository();
    repo.write('scripts/ci/modules.json', modules(['doctor.read', 'doctor.repair']));
    expect(repo.check(repo.commit())).toMatchObject({
      changes: ['operation contract doctor.repair'],
      failures: [matching.any(String)],
    });
  });

  it('fails a new top-level command in the legacy CLI module', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/cli.ts',
      "program.command('local');\nprogram.command('demo');\n",
    );
    expect(repo.check(repo.commit()).changes).toEqual([
      'CLI command declarations in interfaces/cli/src/cli.ts',
    ]);
  });

  it('still sees a new command when the change also drops its module root from the module data', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      commandsV1.replace("--json');", "--json');\n  program.command('demo');"),
    );
    repo.write(
      'scripts/ci/modules.json',
      modules(['doctor.read']).replace('"interfaces/cli/src/integration"', '"elsewhere"'),
    );
    expect(repo.check(repo.commit()).changes).toEqual([
      'CLI command declarations in interfaces/cli/src/integration/register.ts',
    ]);
  });

  it('passes a change inside a command that leaves its declarations alone', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      commandsV1.replace('};', '  const unused = 1;\n};'),
    );
    expect(repo.check(repo.commit())).toMatchObject({ changes: [], failures: [] });
  });

  it('ignores commands declared in tests', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/tests/register.test.ts',
      "program.command('fixture');\nprogram.command('another');\n",
    );
    expect(repo.check(repo.commit())).toMatchObject({ changes: [], failures: [] });
  });

  it('passes a new command exercised in a registered scenario phase helper', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      commandsV1.replace("--json');", "--json');\n  program.command('demo');"),
    );
    repo.write(scenario, originalScenario.replace("['status']", "['demo']"));
    repo.write('.agents/skills/verify-stendar/features/other.md', '# Other');
    expect(repo.check(repo.commit()).failures).toHaveLength(1);
    repo.write(featureMap, '# Demo\nRun the demo command.\n');
    expect(repo.check(repo.commit())).toMatchObject({
      changedScenarios: [scenario],
      failures: [],
    });
  });

  it('recognizes an imported phase implementation and ignores unrelated exports beside it', () => {
    const repo = repository();
    const helper = 'tooling/verify-stendar/src/exercise.ts';
    const phase = originalScenario.slice(originalScenario.indexOf('export const demoScenario'));
    const helperV1 =
      "export const exercise = async (ctx) => ctx.runCli(['status']);\nexport const other = () => 1;\n";
    repo.write(scenario, "import { exercise as observe } from '../exercise.js';\n" + phase);
    repo.write(helper, helperV1);
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nRun with demo mode.\n');
    repo.write(helper, helperV1.replace('=> 1', '=> 2'));
    const check = (head: string) =>
      runFeatureVerificationCheck({
        cwd: repo.cwd,
        base,
        mergeBase: base,
        head,
        changedPaths: [stdioLauncher, featureMap, helper],
      });
    expect(check(repo.commit()).failures).toHaveLength(1);
    repo.write(helper, helperV1.replace("['status']", "['--demo-mode']"));
    expect(check(repo.commit())).toMatchObject({ changedScenarios: [scenario], failures: [] });
  });

  it.each(['local', 'imported'])(
    'compares %s phase helpers by their executable references',
    (kind) => {
      const repo = repository();
      const helper = 'tooling/verify-stendar/src/exercise.ts';
      const writePhase = (
        name: string,
        method = 'verifyAudit',
        command = 'verify',
        operation = 'decodeAudit',
      ) => {
        const definition = `async function ${kind === 'local' ? name : 'check'}(ctx) {
        const result = await ctx.runCli(['audit', '${command}']);
        return ${operation}(ctx.${method}(result));
      }`;
        const prefix =
          kind === 'local' ? definition : `import { check as ${name} } from '../exercise.js';`;
        if (kind === 'imported') repo.write(helper, 'export ' + definition);
        repo.write(
          scenario,
          `${prefix}
        export const demoScenario = { name: "demo", phases: { mutation: async (ctx) => {
          await ${name}(ctx);
          return ${name}(ctx);
        } } };`,
        );
      };
      writePhase('verifyAudit');
      const base = repo.commit();
      repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
      repo.write(featureMap, '# Demo\nCheck audit verification.\n');
      const check = () => repo.check(repo.commit(), base);
      writePhase('verifyAuditTrail');
      expect(check()).toMatchObject({ changedScenarios: [], failures: [matching.any(String)] });
      writePhase('verifyAuditTrail', 'verifyAuditTrail');
      expect(check()).toMatchObject({ changedScenarios: [scenario], failures: [] });
      writePhase('verifyAuditTrail', 'verifyAudit', 'inspect');
      expect(check()).toMatchObject({ changedScenarios: [scenario], failures: [] });
      writePhase('verifyAuditTrail', 'verifyAudit', 'verify', 'parseAudit');
      expect(check()).toMatchObject({ changedScenarios: [scenario], failures: [] });
    },
  );

  it.each([
    ['default', "import ALIAS from 'PACKAGE';", 'ALIAS(ctx)'],
    ['named', "import { inspect as ALIAS } from 'PACKAGE';", 'ALIAS(ctx)'],
    ['namespace', "import * as ALIAS from 'PACKAGE';", 'ALIAS.inspect(ctx)'],
  ])('compares %s package imports by the selected API', (_kind, declaration, call) => {
    const repo = repository();
    const phase = (alias: string, specifier: string) =>
      [
        declaration,
        'export const demoScenario = { name: "demo", phases: { mutation: ctx => ' + call + ' } };',
      ]
        .join('\n')
        .replaceAll('ALIAS', alias)
        .replace('PACKAGE', specifier);
    repo.write(scenario, phase('original', 'node:util'));
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck the new option.\n');
    repo.write(scenario, phase('renamed', 'node:util'));
    expect(repo.check(repo.commit(), base).changedScenarios).toEqual([]);
    repo.write(scenario, phase('original', 'node:assert'));
    expect(repo.check(repo.commit(), base).changedScenarios).toEqual([scenario]);
  });

  it.each([
    [
      'named',
      'export const commands = OBJECT;',
      "import { commands as ALIAS } from '../exercise.js';",
      'ALIAS.group.inspect',
    ],
    [
      'default',
      'export default OBJECT;',
      "import ALIAS from '../exercise.js';",
      'ALIAS.group.inspect',
    ],
    [
      'namespace',
      'export const commands = OBJECT;',
      "import * as ALIAS from '../exercise.js';",
      'ALIAS.commands.group.inspect',
    ],
  ])(
    'tracks only the static object member read through a %s import',
    (_kind, definition, declaration, access) => {
      const repo = repository();
      const helper = 'tooling/verify-stendar/src/exercise.ts';
      const writeObject = (exportName: string, selected: string, unused: string) =>
        repo.write(
          helper,
          definition
            .replace('commands', exportName)
            .replace(
              'OBJECT',
              `{ group: { inspect: ctx => ctx.runCli(['${selected}']), other: ctx => ctx.runCli(['${unused}']) } }`,
            ),
        );
      const writePhase = (alias: string, exportName: string) =>
        repo.write(
          scenario,
          (
            declaration +
            '\nexport const demoScenario = { name: "demo", phases: { mutation: ctx => ' +
            access +
            '(ctx) } };'
          )
            .replaceAll('ALIAS', alias)
            .replaceAll('commands', exportName),
        );
      writeObject('commands', 'status', 'doctor');
      writePhase('source', 'commands');
      const base = repo.commit();
      repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
      repo.write(featureMap, '# Demo\nCheck the new option.\n');
      writeObject('operations', 'status', 'unused');
      writePhase('renamed', 'operations');
      expect(repo.check(repo.commit(), base).changedScenarios).toEqual([]);
      writeObject('operations', 'demo', 'doctor');
      writePhase('source', 'operations');
      expect(repo.check(repo.commit(), base).changedScenarios).toEqual([scenario]);
    },
  );

  it('follows the selected shorthand or method of a shared object', () => {
    const repo = repository();
    const helper = 'tooling/verify-stendar/src/exercise.ts';
    repo.write(
      scenario,
      "import commands from '../exercise.js';\nexport const demoScenario = { name: 'demo', phases: { mutation: ctx => [commands.inspect(ctx), commands['verify'](ctx)] } };",
    );
    const source = (
      other: string,
      method: string,
    ) => `const inspect = ctx => ctx.runCli(['status']);
      const commands = { inspect, verify(ctx) { return ctx.runCli(['${method}']); }, other: '${other}' };
      export default commands;`;
    repo.write(helper, source('old', 'audit'));
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck the new option.\n');
    repo.write(helper, source('new', 'audit'));
    expect(repo.check(repo.commit(), base).changedScenarios).toEqual([]);
    repo.write(helper, source('old', 'doctor'));
    expect(repo.check(repo.commit(), base).changedScenarios).toEqual([scenario]);
  });

  it('keeps the receiver when a selected shared helper reads its state', () => {
    const repo = repository();
    const helper = 'tooling/verify-stendar/src/exercise.ts';
    repo.write(
      scenario,
      "import { commands } from '../exercise.js';\nexport const demoScenario = { name: 'demo', phases: { mutation: ctx => commands.inspect(ctx) } };",
    );
    const source = (command: string) => `function read(ctx) { return ctx.runCli([this.command]); }
      export const commands = { inspect: read, command: '${command}' };`;
    repo.write(helper, source('status'));
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck the new option.\n');
    repo.write(helper, source('demo'));
    expect(repo.check(repo.commit(), base).changedScenarios).toEqual([scenario]);
  });

  it.each(['move', 'copy'])(
    'requires an executable change after a registered scenario %s',
    (kind) => {
      const repo = repository();
      const other = scenario.replace('demo.ts', 'other.ts');
      const otherMap = featureMap.replace('demo.md', 'other.md');
      const otherRegistration = "import { demoScenario as other } from './other.js';";
      if (kind === 'move') {
        rmSync(join(repo.cwd, scenario));
        repo.write(registry, otherRegistration + '\nexport const productionScenarios = [other];');
      } else {
        repo.write(
          registry,
          otherRegistration +
            '\n' +
            registration.replace('[demoScenario]', '[demoScenario, other]'),
        );
      }
      const source =
        kind === 'move'
          ? originalScenario
          : originalScenario.replace("name: 'demo'", "name: 'other'");
      repo.write(other, source);
      repo.write(kind === 'move' ? featureMap : otherMap, '# Other\nCheck the new flag.\n');
      repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
      expect(repo.check(repo.commit())).toMatchObject({
        changedScenarios: [],
        failures: [matching.any(String)],
      });
      repo.write(other, source.replace("['status']", "['--demo-mode']"));
      expect(repo.check(repo.commit())).toMatchObject({ changedScenarios: [other], failures: [] });
    },
  );

  it('matches registered scenario names after swapping two source files', () => {
    const repo = repository();
    const spare = scenario.replace('demo.ts', 'spare.ts');
    const spareSource = originalScenario
      .replace("name: 'demo'", "name: 'spare'")
      .replace("['status']", "['doctor']");
    const entries = (first: string, second: string) =>
      `import { demoScenario as demo } from './${first}.js';
       import { demoScenario as spare } from './${second}.js';
       export const productionScenarios = [demo, spare];`;
    repo.write(spare, spareSource);
    repo.write(registry, entries('demo', 'spare'));
    const base = repo.commit();
    repo.write(scenario, spareSource);
    repo.write(spare, originalScenario);
    repo.write(registry, entries('spare', 'demo'));
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck the new flag.\n');
    expect(repo.check(repo.commit(), base)).toMatchObject({
      changedScenarios: [],
      failures: [matching.any(String)],
    });
    repo.write(spare, originalScenario.replace("['status']", "['--demo-mode']"));
    expect(repo.check(repo.commit(), base)).toMatchObject({
      changedScenarios: [spare],
      failures: [],
    });
  });

  it('compares a selected local property by value and preserves observable keys', () => {
    const repo = repository();
    const phase = (member: string, value: string, output = 'artifact') =>
      `const files = { ${member}: '${value}' };
       export const demoScenario = { name: 'demo', phases: { mutation: ctx =>
         ctx.write({ ${output}: files.${member} }) } };`;
    repo.write(scenario, phase('install', 'report.json'));
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck the receipt.\n');
    repo.write(scenario, phase('installerReport', 'report.json'));
    expect(repo.check(repo.commit(), base)).toMatchObject({
      changedScenarios: [],
      failures: [matching.any(String)],
    });
    repo.write(scenario, phase('installerReport', 'new.json'));
    expect(repo.check(repo.commit(), base)).toMatchObject({
      changedScenarios: [scenario],
      failures: [],
    });
    repo.write(scenario, phase('installerReport', 'report.json', 'receipt'));
    expect(repo.check(repo.commit(), base)).toMatchObject({
      changedScenarios: [scenario],
      failures: [],
    });
  });

  it('compares an existing scenario with its own earlier phase', () => {
    const repo = repository();
    const other = scenario.replace('demo.ts', 'other.ts');
    const changedPhase = originalScenario.replace("['status']", "['doctor']");
    repo.write(other, changedPhase.replace("name: 'demo'", "name: 'other'"));
    repo.write(
      registry,
      "import { demoScenario as other } from './other.js';\n" +
        registration.replace('[demoScenario]', '[demoScenario, other]'),
    );
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(scenario, changedPhase);
    expect(repo.check(repo.commit(), base)).toMatchObject({
      changedScenarios: [scenario],
      failures: [matching.any(String)],
    });
    repo.write(featureMap, '# Demo\nCheck the changed phase.\n');
    expect(repo.check(repo.commit(), base)).toMatchObject({
      changedScenarios: [scenario],
      failures: [],
    });
  });

  it('compares shorthand phase properties by their key and executable value', () => {
    const repo = repository();
    const phase = (name: string, property: string, command = 'status') =>
      `const ${name} = (ctx) => ctx.runCli(['${command}']);
       export const demoScenario = { name: 'demo', phases: { ${property} } };`;
    repo.write(scenario, phase('mutation', 'mutation'));
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck the new option.\n');
    const inspect = (property: string, command = 'status') => {
      repo.write(scenario, phase('runMutation', property, command));
      return repo.check(repo.commit(), base).changedScenarios;
    };
    expect(inspect('mutation: runMutation')).toEqual([]);
    expect(inspect('runMutation')).toEqual([scenario]);
    expect(inspect('mutation: runMutation', 'demo')).toEqual([scenario]);
  });

  it.each(['function', 'arrow'])('tracks executable changes in a nested %s helper', (kind) => {
    const repo = repository();
    const phase = (name: string, command = 'audit') => {
      const definition =
        kind === 'function'
          ? `function ${name}(input) { return ctx.runCli(['${command}', input]); }`
          : `const ${name} = (input) => ctx.runCli(['${command}', input]);`;
      return `export const demoScenario = { name: 'demo', phases: { mutation: ctx => {
        ${definition}
        return ${name}('verify');
      } } };`;
    };
    repo.write(scenario, phase('inspect'));
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck audit verification.\n');
    repo.write(scenario, phase('inspectAudit'));
    expect(repo.check(repo.commit(), base).changedScenarios).toEqual([]);
    repo.write(scenario, phase('inspectAudit', 'doctor'));
    expect(repo.check(repo.commit(), base).changedScenarios).toEqual([scenario]);
  });

  it('ignores a module binding shadowed by a phase parameter', () => {
    const repo = repository();
    const phase = `const verifyAudit = ctx => ctx.runCli(['audit']);
      export const demoScenario = { name: "demo", phases: { mutation: (ctx) =>
        ctx.checks.map(verifyAudit => verifyAudit(ctx)) } };`;
    repo.write(scenario, phase);
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck audit verification.\n');
    repo.write(scenario, phase.replace("['audit']", "['demo']"));
    expect(repo.check(repo.commit(), base)).toMatchObject({
      changedScenarios: [],
      failures: [matching.any(String)],
    });
  });

  it.each(['arrow', 'named'])('tracks a %s helper selected from an unchanged module', (kind) => {
    const repo = repository();
    const helper = 'tooling/verify-stendar/src/exercise.ts';
    const define = (name: string, command: string) =>
      kind === 'arrow'
        ? `export const ${name} = async (ctx) => ctx.runCli(['${command}']);`
        : `export async function ${name}(ctx) { return ctx.runCli(['${command}']); }`;
    repo.write(
      helper,
      [define('status', 'status'), define('same', 'status'), define('demo', '--demo-mode')].join(
        '\n',
      ),
    );
    const phase = originalScenario.slice(originalScenario.indexOf('export const demoScenario'));
    const withImport = (name: string) =>
      `import { ${name} as observe } from '../exercise.js';\n${phase}`;
    repo.write(scenario, withImport('status'));
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck the new option.\n');
    const switchTo = (name: string) => {
      repo.write(scenario, withImport(name));
      return runFeatureVerificationCheck({
        cwd: repo.cwd,
        base,
        mergeBase: base,
        head: repo.commit(),
        changedPaths: [scenario, featureMap, stdioLauncher],
      });
    };
    expect(switchTo('same')).toMatchObject({
      changedScenarios: [],
      failures: [matching.any(String)],
    });
    expect(switchTo('demo')).toMatchObject({ changedScenarios: [scenario], failures: [] });
  });

  it.each([
    {
      phase: 'inline',
      source: originalScenario.replace(
        'mutation: observe',
        'mutation: async (ctx) => ctx.runCli(["status"])',
      ),
      parameter: '(ctx)',
    },
    { phase: 'reachable helper', source: originalScenario, parameter: '(context)' },
  ])('rejects erased types in a $phase despite a matching feature map', ({ source, parameter }) => {
    const repo = repository();
    repo.write(scenario, source);
    repo.write(featureMap, '# Demo\nCheck the runtime.\n');
    const base = repo.commit();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(featureMap, '# Demo\nCheck the new option.\n');
    repo.write(scenario, source.replace(parameter, parameter.replace(')', ': Context)')));
    expect(
      runFeatureVerificationCheck({
        cwd: repo.cwd,
        base,
        mergeBase: base,
        head: repo.commit(),
        changedPaths: [scenario, featureMap, stdioLauncher],
      }),
    ).toMatchObject({ changedScenarios: [], failures: [matching.any(String)] });
  });

  it('exits unsuccessfully for an uncovered CI revision and successfully after a registered phase exercises the change', () => {
    const repo = repository();
    const cli = fileURLToPath(new URL('../ci/feature-verification.ts', import.meta.url));
    const run = (head: string) =>
      spawnSync(process.execPath, [cli, repo.base, head], {
        cwd: repo.cwd,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: 'pull_request',
        },
      });
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    const uncovered = run(repo.commit());
    expect(uncovered.status).toBe(1);
    expect(uncovered.stderr).toContain('MCP launcher flag declarations');
    repo.write(scenario, originalScenario.replace("['status']", "['--demo-mode']"));
    repo.write(featureMap, '# Demo\nRun with demo mode.\n');
    expect(run(repo.commit()).status).toBe(0);
  });

  it.each([
    { marker: 'Verifier-Exemption: ', allowed: false },
    { marker: 'Ordinary prose mentioning Verifier-Exemption: demo', allowed: false },
    {
      marker: 'Verifier-Exemption: example reason\n\nThe change still requires verification.',
      allowed: false,
    },
    {
      marker: 'Verifier-Exemption: example reason\n\n* Revert "sample text"\n\nMore work remains.',
      allowed: false,
    },
    { marker: 'Verifier-Exemption: example reason\n\n* More work remains', allowed: false },
    { marker: 'Verifier-Exemption: example reason\n\n* note: more work remains', allowed: false },
    { marker: 'Verifier-Exemption: existing coverage exercises the option', allowed: true },
  ])(
    'recognizes a squash constituent trailer only in the queue ($marker)',
    ({ marker, allowed }) => {
      const repo = repository();
      repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
      const head = repo.commit(
        [
          'feat(mcp): add demo (#1)',
          '',
          '* feat(mcp): add demo',
          '',
          marker,
          '',
          '* docs: update usage',
        ].join('\n'),
      );
      expect(repo.check(head)).toMatchObject({ exemptions: [], failures: [matching.any(String)] });
      const cli = fileURLToPath(new URL('../ci/feature-verification.ts', import.meta.url));
      const queue = spawnSync(process.execPath, [cli, repo.base, head], {
        cwd: repo.cwd,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: 'merge_group',
        },
      });
      expect(queue.status, queue.stderr).toBe(allowed ? 0 : 1);
    },
  );

  it.each([
    ['only commit with coauthors', '', '\n\nCo-authored-by: Contributor <contributor@example.com>'],
    [
      'final bullet with a generated footer',
      '* feat(mcp): add demo\n\n',
      '\n\n---------\n\nCo-authored-by: Contributor <contributor@example.com>',
    ],
    ['merge subject', '* feat(mcp): add demo\n\n', "\n\n* Merge branch 'main' into feature"],
    [
      'Git revert subject and object ID',
      '* feat(mcp): add demo\n\n',
      '\n\n* Revert "docs(mcp): add an example"\n\nThis reverts commit 74953b8368184a794008d53bb443ab661444d797.',
    ],
    [
      'Git revert-of-revert subject and object ID',
      '* feat(mcp): add demo\n\n',
      '\n\n* Reapply "docs(mcp): add an example"\n\nThis reverts commit 74953b8368184a794008d53bb443ab661444d797.',
    ],
    [
      'Git merge revert subject and object IDs',
      '* feat(mcp): add demo\n\n',
      '\n\n* Revert "Merge sample branch"\n\nThis reverts commit 916165fd1a9db6254ddee5ed380e250e62df1cda, reversing\nchanges made to 4c2ad494bd406238b38ed0d849b2873bd5a93815.',
    ],
    ['suggestion subject', '* feat(mcp): add demo\n\n', '\n\n* Apply suggestions from code review'],
  ])('keeps the feature waiver in a queue squash with %s', (_shape, prefix, suffix) => {
    const repo = repository();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    const head = repo.commit(
      'feat(mcp): demo (#1)\n\n' + prefix + 'Verifier-Exemption: existing coverage' + suffix,
    );
    expect(
      runFeatureVerificationCheck({
        cwd: repo.cwd,
        base: repo.base,
        mergeBase: repo.base,
        head,
        queuedSquash: true,
        changedPaths: [stdioLauncher],
      }),
    ).toMatchObject({ exemptions: ['existing coverage'], failures: [] });
  });

  it.each(['pull_request', 'merge_group'])(
    'reads the selected repository and its waiver independently of caller Git settings for %s',
    (event) => {
      const repo = repository();
      repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
      const head = repo.commit('feat(mcp): rename flag\n\nVerifier-Exemption: covered by fixture');
      const cli = fileURLToPath(new URL('../ci/feature-verification.ts', import.meta.url));
      const result = spawnSync(process.execPath, [cli, repo.base, head], {
        cwd: repo.cwd,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: event,
          GIT_DIR: join(repo.cwd, 'other-repository'),
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'trailer.separators',
          GIT_CONFIG_VALUE_0: '=',
        },
      });
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it('checks each queued squash independently, including an earlier uncovered change', () => {
    const repo = repository();
    const cli = fileURLToPath(new URL('../ci/feature-verification.ts', import.meta.url));
    repo.write(httpLauncher, httpFixture.replace('credential:', 'account:'));
    const first = repo.commit('feat(mcp): change HTTP option (#1)');
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    const second = repo.commit(
      'feat(mcp): change stdio option (#2)\n\nVerifier-Exemption: the stdio fixture covers the new name',
    );
    const run = (base: string, head: string) =>
      spawnSync(process.execPath, [cli, base, head], {
        cwd: repo.cwd,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: 'merge_group',
        },
      });
    expect(run(first, second).status).toBe(0);
    repo.write('README.md', 'Document the existing flags.\n');
    const third = repo.commit('docs: clarify flags (#3)\n\nVerifier-Exemption: obsolete reason');
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      commandsV1.replace("--json');", "--json');\n  program.command('demo');"),
    );
    repo.write(scenario, originalScenario.replace("['status']", "['demo']"));
    repo.write(featureMap, '# Demo\nRun the demo command.\n');
    const fourth = repo.commit('feat: add demo (#4)\n\nVerifier-Exemption: obsolete reason');
    const group = run(repo.base, fourth);
    expect(group.status).toBe(1);
    expect(group.stderr).toContain(httpLauncher);
    expect(group.stdout.trim().split('\n')).toEqual([
      `Feature verification ${first} missing, applied exemptions 0`,
      `Feature verification ${second} exempt, applied exemptions 1`,
      `Feature verification ${third} not-applicable, applied exemptions 0`,
      `Feature verification ${fourth} covered, applied exemptions 0`,
    ]);
  });

  it('passes a new command whose commit gives a reason the verifier needs no change', () => {
    const repo = repository();
    repo.write(
      'interfaces/cli/src/integration/register.ts',
      commandsV1.replace("--json');", "--json');\n  program.command('demo');"),
    );
    const head = repo.commit(
      'feat(cli): add demo\n\nVerifier-Exemption: demo prints a constant and touches no state',
    );
    expect(repo.check(head)).toMatchObject({
      exemptions: ['demo prints a constant and touches no state'],
      failures: [],
    });
  });
}, 30_000);

describe('static MCP launcher flag coverage', () => {
  it.each([
    { path: httpLauncher, source: httpFixture.replace('credential:', "'demo-mode':") },
    { path: stdioLauncher, source: stdioFixture.replace('--credential', '--demo-mode') },
    {
      path: httpLauncher,
      source: httpFixture.replace(
        "credential: { type: 'string' }",
        "credential: { type: 'string' }, demoMode",
      ),
    },
    {
      path: httpLauncher,
      source: httpFixture.replace(
        "credential: { type: 'string' }",
        "credential: { type: 'string' }, ['demo-mode']: { type: 'boolean' }",
      ),
    },
    {
      path: httpLauncher,
      source: httpFixture.replace(
        "credential: { type: 'string' }",
        "credential: { type: 'string' }, 'demo-mode': { type: 'boolean' }",
      ),
    },
    {
      path: stdioLauncher,
      source: stdioFixture + "const DEMO_FLAG = '--demo-mode';\n",
    },
  ])(
    'requires verifier coverage when a launcher flag name changes in $path',
    ({ path, source }) => {
      const repo = repository();
      repo.write(path, source);
      expect(repo.check(repo.commit())).toMatchObject({
        changes: [`MCP launcher flag declarations in ${path}`],
        failures: [matching.stringContaining('without telling the runtime verifier')],
      });
    },
  );

  it('ignores non-name edits and unrelated properties or string constants', () => {
    const repo = repository();
    repo.write(
      httpLauncher,
      httpFixture.replace("type: 'string'", "type: 'boolean'") +
        '\nconst example = { options: { unrelated: true } };\n',
    );
    repo.write(
      stdioLauncher,
      stdioFixture.replace("'--credential'", '"--credential"') +
        "const LABEL = '--example';\nconst GENERATED_FLAG = `${CREDENTIAL_FLAG}=`;\n",
    );
    repo.write('ai/mcp/src/bin/logger.ts', "const LOG_FLAG = '--silent';\n");
    expect(repo.check(repo.commit())).toMatchObject({ changes: [], failures: [] });
  });

  it.each([
    { path: scenario, source: originalScenario.replace("name: 'demo'", "name: 'renamed'") },
    { path: scenario, source: originalScenario + 'const unused = () => true;\n' },
    { path: scenario, source: originalScenario.replace("['status']", '[ "status", ]') },
    { path: 'tooling/verify-stendar/src/scenarios/unregistered.ts', source: originalScenario },
    { path: 'docs/coverage.md', source: 'The demo command is covered.' },
  ])(
    'rejects $path changes that leave the registered scenario phase unchanged',
    ({ path, source }) => {
      const repo = repository();
      repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
      repo.write(path, source);
      repo.write(featureMap, '# Demo\nCheck the new option.\n');
      expect(repo.check(repo.commit())).toMatchObject({
        changedScenarios: [],
        failures: [matching.any(String)],
      });
    },
  );

  it('does not count a changed scenario that the production registry no longer executes', () => {
    const repo = repository();
    repo.write(stdioLauncher, stdioFixture.replace('--credential', '--demo-mode'));
    repo.write(scenario, originalScenario.replace("['status']", "['demo']"));
    repo.write(registry, registration.replace('= [demoScenario]', '= []'));
    repo.write(featureMap, '# Demo\nCheck the new option.\n');
    expect(repo.check(repo.commit())).toMatchObject({
      changedScenarios: [],
      failures: [matching.any(String)],
    });
  });
});

describe('feature verification coverage', () => {
  it('counts an operation contract whose registration entry changed', () => {
    const entry = (sourcePath: string) =>
      new Map([['doctor.read', JSON.stringify({ sourcePath })]]);
    expect(
      featureChanges({
        changedPaths: [],
        before: { operations: entry('control/src/doctor/a.ts'), interfaces: new Map() },
        after: { operations: entry('control/src/doctor/b.ts'), interfaces: new Map() },
      }),
    ).toEqual(['operation contract doctor.read']);
  });
}, 30_000);
