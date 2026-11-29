import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Command } from 'commander';

import {
  registerRetiredCommands,
  retireConnectorScaffold,
  retireUnavailableLocalCommands,
} from './commands/retired.js';
import { verifyEvidenceManifestOffline } from './evidence-verify.js';
import {
  registerIntegrationCommands,
  type IntegrationCommandDependencies,
  readExpectedPhonePage,
  readReleaseStamp,
  releaseVersionText,
  type ExpectedPhonePage,
  type ReleaseStamp,
} from './integration/index.js';
import { cliOutput, type CLIOutput } from './output.js';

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

const declaredNodeEngineRange = (): string | undefined => {
  const manifest: unknown = createRequire(import.meta.url)('../package.json');
  const engines =
    typeof manifest === 'object' && manifest !== null && 'engines' in manifest
      ? manifest.engines
      : undefined;
  const range =
    typeof engines === 'object' && engines !== null && 'node' in engines ? engines.node : undefined;
  return typeof range === 'string' ? range : undefined;
};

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

export const createCli = (dependencies: CliDependencies = {}): Command => {
  const readTextFile = dependencies.readFile ?? readFile;
  const output = dependencies.output ?? cliOutput;
  const processLike: ProcessLike = dependencies.process ?? { cwd: () => process.cwd() };
  const packageRoot = new URL('../', import.meta.url);
  const releaseStamp = dependencies.releaseStamp ?? readReleaseStamp(packageRoot);
  const expectedPhonePage = dependencies.expectedPhonePage ?? readExpectedPhonePage(packageRoot);
  const releaseRoot = resolve(fileURLToPath(new URL('../../', packageRoot)));
  const resolvePath = (candidate: string): string => resolve(processLike.cwd(), candidate);

  const program = new Command();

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
        '<manifest>',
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

  const nodeEngineRange = declaredNodeEngineRange();
  registerIntegrationCommands(program, {
    ...dependencies.integrationCommand,
    runtime: {
      ...dependencies.integrationCommand?.runtime,
      ...(nodeEngineRange === undefined ? {} : { nodeEngineRange }),
      expectedPhonePage,
    },
  });

  return program;
};
