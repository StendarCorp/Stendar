import {
  systemInstallationPresent,
  readInstallationProfileRecord,
  runningBuild,
} from '@stendar/client-protocol/installation';
import {
  resolveInstallationLayout,
  unreadableProfileRecordText,
  type InstallationLayoutRefusal,
} from '@stendar/control/lifecycle';

export const installationPathsDetail = (refusal: InstallationLayoutRefusal): string =>
  refusal.kind === 'invalid-override'
    ? 'installation paths are invalid'
    : unreadableProfileRecordText(refusal.path);

export type InstallationEndpoint =
  | {
      readonly kind: 'located';
      readonly trustRecordPath: string;
      readonly socketPath: string;
    }
  | InstallationLayoutRefusal;

export const locateInstallationEndpoint = (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}): InstallationEndpoint => {
  const located = resolveInstallationLayout({
    build: runningBuild(),
    ...input,
    systemInstallation: systemInstallationPresent,
    profileRecord: readInstallationProfileRecord,
  });
  if (located.kind !== 'located') return located;
  return {
    kind: 'located',
    trustRecordPath: located.trustRecordPath,
    socketPath: located.socketPath,
  };
};
