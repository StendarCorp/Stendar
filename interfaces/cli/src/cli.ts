import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { type Argument, Command, Help, type Option } from 'commander';

import {
  registerRetiredCommands,
  retireConnectorScaffold,
  retireUnavailableLocalCommands,
} from './commands/retired.js';
import { verifyEvidenceManifestOffline } from './evidence-verify.js';
import {
  registerIntegrationCommands,
  type IntegrationCommandDependencies,
  legalFilesRoot,
  readExpectedPhonePage,
  readReleaseStamp,
  releaseVersionText,
  runningReleaseSource,
  type ExpectedPhonePage,
  type ReleaseStamp,
} from './integration/index.js';
import { cliOutput, type CLIOutput } from './output.js';
import { supportedNodeRange } from './supported-node.js';

interface ProcessLike {
  cwd(): string;
}

export interface CliDependencies {
  readonly readFile?: typeof readFile;
  readonly output?: CLIOutput;
  readonly process?: ProcessLike;
  readonly integrationCommand?: IntegrationCommandDependencies;
  readonly releaseStamp?: ReleaseStamp;
  readonly expectedPhonePage?: ExpectedPhonePage;
}

const bigintJsonReplacer = (_key: string, value: unknown): unknown =>
  typeof value === 'bigint' ? value.toString() : value;

const toPrettyJson = (value: unknown): string => JSON.stringify(value, bigintJsonReplacer, 2);

interface EvidenceVerifyOptions {
  readonly publicKey: string;
  readonly export: string;
}

const parseJsonObjectContent = (
  content: string,
  sourceDescription: string,
): Record<string, unknown> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${sourceDescription}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`${sourceDescription} must contain a JSON object.`);
  }

  return parsed;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const syntaxNames = (text: string): string =>
  text.replaceAll(/<([^<>]+)>|\[(?!options\])([a-z][A-Za-z-]*)\]/gu, (_, required, optional) => {
    const name = String(required ?? optional);
    const written = /[|,]/u.test(name)
      ? name
      : name.replaceAll(/(?<=[a-z])(?=[A-Z])|-/gu, '_').toUpperCase();
    return required === undefined ? `[${written}]` : written;
  });

const commanderHelp = new Help();

const syntaxHelp = {
  commandUsage: (command: Command): string => syntaxNames(commanderHelp.commandUsage(command)),
  subcommandTerm: (command: Command): string => syntaxNames(commanderHelp.subcommandTerm(command)),
  argumentTerm: (argument: Argument): string => syntaxNames(`<${argument.name()}>`),
  optionTerm: (option: Option): string => syntaxNames(commanderHelp.optionTerm(option)),
} as const;

export const createCli = (dependencies: CliDependencies = {}): Command => {
  const readTextFile = dependencies.readFile ?? readFile;
  const output = dependencies.output ?? cliOutput;
  const processLike: ProcessLike = dependencies.process ?? { cwd: () => process.cwd() };
  const releaseStamp = dependencies.releaseStamp ?? readReleaseStamp();
  const expectedPhonePage = dependencies.expectedPhonePage ?? readExpectedPhonePage();
  const releaseRoot = legalFilesRoot(runningReleaseSource());
  const resolvePath = (candidate: string): string => resolve(processLike.cwd(), candidate);

  const program = new Command().configureHelp(syntaxHelp);

  program
    .name('stendar')
    .description('Stendar daemon and offline evidence verification CLI')
    .version(releaseVersionText(releaseStamp, expectedPhonePage, releaseRoot));

  registerRetiredCommands(program);

  const connectorCommand = program
    .command('connector')
    .description('Retired connector-source authoring helpers');

  retireConnectorScaffold(connectorCommand);

  const localCommand = program.command('local').description('Retired local runtime commands');

  retireUnavailableLocalCommands(localCommand);

  const evidenceCommand = program.command('evidence').description('Evidence manifest utilities');

  evidenceCommand
    .command('verify <manifest>')
    .description('Verify an evidence manifest digest and signature offline')
    .requiredOption('--public-key <path>', 'Path to the lineage Ed25519 public key PEM')
    .requiredOption('--export <path>', 'Path to the derived audit JSONL export')
    .action(async (manifestPath: string, options: EvidenceVerifyOptions) => {
      const manifest = parseJsonObjectContent(
        await readTextFile(resolvePath(manifestPath), 'utf8'),
        'MANIFEST',
      );
      const publicKeyPem = await readTextFile(resolvePath(options.publicKey), 'utf8');
      const exportContents: unknown = await readTextFile(resolvePath(options.export));
      if (!Buffer.isBuffer(exportContents) && typeof exportContents !== 'string') {
        throw new Error('Evidence export could not be read');
      }
      const exportFileBytes = Buffer.isBuffer(exportContents)
        ? exportContents
        : Buffer.from(exportContents);
      const verification = verifyEvidenceManifestOffline({
        manifest,
        publicKeyPem,
        exportFileBytes,
      });
      output.log(toPrettyJson(verification));
      if (!verification.valid) {
        throw new Error(
          `Evidence manifest verification failed: ${verification.issues[0] ?? 'unknown reason'}`,
        );
      }
    });

  registerIntegrationCommands(program, {
    ...dependencies.integrationCommand,
    runtime: {
      ...dependencies.integrationCommand?.runtime,
      nodeEngineRange: supportedNodeRange,
      expectedPhonePage,
    },
  });

  return program;
};
