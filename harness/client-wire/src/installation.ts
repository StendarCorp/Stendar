import { CLIENT_PROTOCOL_MAJOR, type ClientProtocolCredential } from '@stendar/client-protocol';
import {
  createInstallationTrustRecordReader,
  requireSystemEndpointOwner,
  resolveRunningInstallationLayout,
} from '@stendar/client-protocol/installation';
import { SYSTEM_INSTALLATION, type InstallationLayoutRefusal } from '@stendar/control/lifecycle';
import { ResourceUnavailable, type TrustRecordReaderResource } from '@stendar/control/resources';
import { Effect } from 'effect';
import { createClientProtocolClient, type ClientProtocolClient } from './client.js';
import { createPinnedLocalIpcClientProtocolTransport } from './transport.js';

export interface InstallationClientOptions {
  readonly credential?: ClientProtocolCredential;
  readonly signal?: AbortSignal;
}

type InstallationConnection =
  | { readonly kind: 'connected'; readonly client: ClientProtocolClient }
  | InstallationLayoutRefusal;

const systemEndpointReader = (endpoint: {
  readonly socketPath: string;
  readonly trustRecordPath: string;
}): TrustRecordReaderResource => {
  const reader = createInstallationTrustRecordReader(endpoint.trustRecordPath);
  return {
    read: () =>
      Effect.flatMap(
        Effect.try({
          try: () => {
            requireSystemEndpointOwner(endpoint);
          },
          catch: (cause) => new ResourceUnavailable({ resource: 'trust-record', cause }),
        }),
        () => reader.read(),
      ),
  };
};

export const createInstallationClient = ({
  trustRecordPath,
  ...transport
}: InstallationClientOptions & {
  readonly socketPath: string;
  readonly trustRecordPath: string;
}): ClientProtocolClient =>
  createClientProtocolClient({
    protocolMajor: CLIENT_PROTOCOL_MAJOR,
    transport: createPinnedLocalIpcClientProtocolTransport({
      ...transport,
      trustRecordReader:
        transport.socketPath === SYSTEM_INSTALLATION.socketPath
          ? systemEndpointReader({ socketPath: transport.socketPath, trustRecordPath })
          : createInstallationTrustRecordReader(trustRecordPath),
    }),
  });

export const connectInstallation = ({
  platform,
  env,
  ...options
}: InstallationClientOptions & {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}): InstallationConnection => {
  const layout = resolveRunningInstallationLayout({ platform, env });
  if (layout.kind !== 'located') return layout;
  return {
    kind: 'connected',
    client: createInstallationClient({
      ...options,
      socketPath: layout.socketPath,
      trustRecordPath: layout.trustRecordPath,
    }),
  };
};
