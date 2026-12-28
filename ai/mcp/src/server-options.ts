export const EMERGENCY_STOP_TOOL = 'stendar_emergency_stop';
export const EMERGENCY_STOP_EFFECT = 'cancels unstarted work and denies new proposals';
export const SENT_WORK_MAY_FINISH = 'work already sent to a venue may still finish';
export const GLOBAL_STOP_FROM_A_TERMINAL =
  'a user with emergency stop authority at global scope runs stendar emergency stop --scope global';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];

const ONE_HOUR_PRIVATE = { ttlMs: 3_600_000, cacheScope: 'private' } as const;

export const serverOptions = {
  supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
  capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
  cacheHints: { 'tools/list': ONE_HOUR_PRIVATE, 'server/discover': ONE_HOUR_PRIVATE },
};

export const serverIdentity = (config: { readonly name?: string; readonly version?: string }) => ({
  name: config.name ?? 'stendar',
  version: config.version ?? '0.1.0',
});
