import type { ClientProtocolCredential } from '@stendar/client-protocol';
import { createInstallationClient } from '@stendar/client-wire';
import {
  createOperationClient,
  type OperationClient,
  type OperationClientPorts,
  type SignedMessage,
} from './client.js';

export interface InstallationOperationClientOptions extends Omit<OperationClientPorts, 'wireFor'> {
  readonly socketPath: string;
  readonly trustRecordPath: string;
  readonly signal?: AbortSignal;
  readonly credentialFor: (message: SignedMessage) => ClientProtocolCredential | undefined;
}

export const openOperationClient = ({
  socketPath,
  trustRecordPath,
  signal,
  credentialFor,
  ...ports
}: InstallationOperationClientOptions): OperationClient =>
  createOperationClient({
    ...ports,
    wireFor: (message) => {
      signal?.throwIfAborted();
      const credential = credentialFor(message);
      return createInstallationClient({
        socketPath,
        trustRecordPath,
        ...(signal === undefined ? {} : { signal }),
        ...(credential === undefined ? {} : { credential }),
      });
    },
  });
