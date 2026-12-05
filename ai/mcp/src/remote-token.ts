import {
  systemInstallationPresent,
  readInstallationProfileRecord,
  runningBuild,
} from '@stendar/client-protocol/installation';
import {
  checkAgentRemoteToken,
  resolveInstallationLayout,
  agentConfigDirectory,
} from '@stendar/control/lifecycle';

import { ownAccountHome } from './account-home.js';
import { readAgentRemoteToken, type CredentialName } from './credential.js';
import type { BearerCheck } from './transports/streamable-http.js';

export const remoteTokenChecker =
  (config: {
    readonly credentialName: CredentialName;
    readonly platform: NodeJS.Platform;
    readonly env: NodeJS.ProcessEnv;
    readonly now?: () => Date;
    readonly systemInstallation?: () => boolean;
    readonly accountHome?: () => string;
  }) =>
  async (presented: string | undefined): Promise<BearerCheck> => {
    if (presented === undefined) return 'denied';
    const layout = resolveInstallationLayout({
      build: runningBuild(),
      platform: config.platform,
      env: config.env,
      systemInstallation: config.systemInstallation ?? systemInstallationPresent,
      profileRecord: readInstallationProfileRecord,
    });
    if (layout.kind !== 'located') return 'denied';
    const read = await readAgentRemoteToken({
      configDirectory: agentConfigDirectory({
        profile: layout.profile,
        configDirectory: layout.configDirectory,
        accountHome: config.accountHome ?? ownAccountHome,
      }),
      name: config.credentialName,
    });
    if (read.kind === 'invalid') return 'denied';
    const check = checkAgentRemoteToken({
      record: read.record,
      presented,
      now: (config.now ?? (() => new Date()))(),
    });
    return check === 'accepted' ? 'accepted' : 'denied';
  };
