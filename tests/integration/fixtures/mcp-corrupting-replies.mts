import { appendFileSync } from 'node:fs';
import {
  ClientProtocolTransportUncertain,
  type InvocationRequest,
  type InvocationResult,
} from '@stendar/client-protocol';
import { createInstallationClient, type ClientProtocolClient } from '@stendar/client-wire';
import {
  connectStdio,
  createMCPServer,
  parseCredentialName,
  type InstallationConnector,
} from '../../../ai/mcp/dist/index.js';
import { TraceCorrelationSchema } from '@stendar/control/contracts/domain-envelopes';
import { createOperationClient } from '../../../harness/operation-client/dist/index.js';

const [, , credential = '', operationId, corruption = '', dispatchLog = ''] = process.argv;

const anotherRequestId = TraceCorrelationSchema.shape.requestId.parse('another-request');

const corrupted = (answer: InvocationResult): InvocationResult => {
  if (answer.kind !== 'normalized-result') {
    throw new Error(`the daemon did not run ${String(operationId)}: ${JSON.stringify(answer)}`);
  }
  switch (corruption) {
    case 'breaks the contract':
      return { ...answer, output: { kind: 'unreadable' } };
    case 'answers another request':
      return { ...answer, trace: { ...answer.trace, requestId: anotherRequestId } };
    case 'is lost':
      throw new ClientProtocolTransportUncertain({
        reason: 'reset',
        cause: new Error('the connection closed after the daemon answered'),
      });
    default:
      throw new Error(`there is no corruption named ${corruption}`);
  }
};

const corrupting = (wire: ClientProtocolClient): ClientProtocolClient => ({
  ...wire,
  invoke: async (request: InvocationRequest) => {
    const answer = await wire.invoke(request);
    if (request.operation.operationId !== operationId) return answer;
    appendFileSync(dispatchLog, `${request.requestId}\n`);
    return corrupted(answer);
  },
});

const connect: InstallationConnector = ({
  socketPath,
  trustRecordPath,
  credentialFor,
  signal,
  ...ports
}) =>
  createOperationClient({
    ...ports,
    wireFor: (message) => {
      const presented = credentialFor(message);
      return corrupting(
        createInstallationClient({
          socketPath,
          trustRecordPath,
          ...(signal === undefined ? {} : { signal }),
          ...(presented === undefined ? {} : { credential: presented }),
        }),
      );
    },
  });

connectStdio(() =>
  createMCPServer({
    credentialName: parseCredentialName(credential),
    platform: process.platform,
    env: process.env,
    connect,
  }),
);
