#!/usr/bin/env node

import { createCli } from '../cli.js';
import { RetiredCommandUnavailableError } from '../commands/retired.js';
import { commandResultLine } from '../integration/curated-support.js';
import { generatedRequestId } from '../integration/execute.js';
import { cliOutput } from '../output.js';

async function main(): Promise<void> {
  const cli = createCli();
  await cli.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  if (error instanceof RetiredCommandUnavailableError) {
    process.stdout.write(
      commandResultLine({
        exitCode: error.exitCode,
        requestId: generatedRequestId(),
        result: error.result,
      }),
    );
    cliOutput.error(error.message);
    process.exitCode = error.exitCode;
    return;
  }
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  cliOutput.error(message);
  process.exitCode = 1;
});
