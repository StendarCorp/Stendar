import { connectInstallation } from '@stendar/client-protocol/installation';

export const composedClient = (scratchRoot: string, signal?: AbortSignal) => {
  const connection = connectInstallation({
    platform: process.platform,
    env: {
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: `${scratchRoot}/config`,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: `${scratchRoot}/state`,
    },
    ...(signal === undefined ? {} : { signal }),
  });
  if (connection.kind !== 'connected') throw new Error('composed installation paths were invalid');
  return connection.client;
};

export const composedLivenessTimeoutMs = 1_000;

export const readComposedLiveness = async (
  scratchRoot: string,
  signal: AbortSignal,
  timeoutMs = composedLivenessTimeoutMs,
): Promise<{ readonly startupNonce?: string | undefined } | undefined> => {
  try {
    return await composedClient(
      scratchRoot,
      AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    ).liveness();
  } catch {
    return undefined;
  }
};
