import { holdTermination } from '@stendar/control/resources/termination';
import { createListedServer } from '../listed-server.js';
import { toolLoader } from '../tool-loader.js';
import { connectStdio, stdioTransportThatReports } from '../transports/stdio.js';
import { describeError, logger } from './logger.js';

const CREDENTIAL_FLAG = '--credential';
const CREDENTIAL_FLAG_WITH_VALUE = `${CREDENTIAL_FLAG}=`;

const credentialArgument = (args: readonly string[]): string | undefined => {
  for (const [index, arg] of args.entries()) {
    if (arg === CREDENTIAL_FLAG) return args[index + 1];
    if (arg.startsWith(CREDENTIAL_FLAG_WITH_VALUE)) {
      return arg.slice(CREDENTIAL_FLAG_WITH_VALUE.length);
    }
  }
  return undefined;
};

function main(): void {
  const requested = credentialArgument(process.argv.slice(2));
  const loadTools = toolLoader((error) => {
    logger.error(`The code that runs Stendar's tools could not load: ${describeError(error)}`);
  });
  const handle = connectStdio(
    () =>
      createListedServer(loadTools, ({ parseCredentialName }) => ({
        credentialName: requested === undefined ? undefined : parseCredentialName(requested),
        platform: process.platform,
        env: process.env,
      })),
    stdioTransportThatReports(() => {
      void loadTools();
    }),
  );

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    logger.info('Shutting down MCP stdio server');
    void handle
      .close()
      .catch((error: unknown) => {
        logger.error(`Error while shutting down MCP stdio server: ${describeError(error)}`);
      })
      .finally(() => {
        hold.release(0);
        process.exit(0);
      });
  };

  const hold = holdTermination(shutdown);
  process.stdin.once('end', shutdown);
  logger.info('Stendar MCP stdio server starting');
}

export function runMcpStdioServer(): void {
  try {
    main();
  } catch (error) {
    logger.error(`Fatal error: ${describeError(error)}`);
    process.exit(1);
  }
}
