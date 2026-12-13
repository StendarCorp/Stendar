import { createCli } from '../cli.js';
import { RetiredCommandUnavailableError } from '../commands/retired.js';
import { commandResultLine } from '../integration/curated-support.js';
import { generatedRequestId } from '../integration/execute.js';
import { requestsJson, resultOutput } from '../integration/result-view.js';
import { cliOutput } from '../output.js';

const parseArgv = async (): Promise<void> => {
  const cli = createCli();
  try {
    await cli.parseAsync(process.argv);
  } catch (error) {
    if (!(error instanceof RetiredCommandUnavailableError)) throw error;
    resultOutput(process.stdout, () => requestsJson(process.argv.slice(2))).write(
      commandResultLine({
        exitCode: error.exitCode,
        requestId: generatedRequestId(),
        result: error.result,
      }),
    );
    cliOutput.error(error.message);
    process.exitCode = error.exitCode;
  }
};

export const runStendarCli = (): Promise<void> =>
  parseArgv().catch((error: unknown) => {
    cliOutput.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  });
