import { randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';
import { Option } from 'commander';
import {
  readAgentCredential,
  readInstallationProfileRecord,
  systemInstallationPresent,
  runningBuild,
} from '@stendar/client-protocol/installation';
import { MESSAGING_READ_SCOPE } from '@stendar/control/authority/messaging';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  agentConfigDirectory,
  parseAgentCredentialName,
  resolveInstallationLayout,
  type AgentCredentialName,
  type InstallationProfile,
} from '@stendar/control/lifecycle';
import {
  record,
  text,
  unavailableDiscoveryResult,
  type ReadConnection,
} from './curated-support.js';
import { installationPathsDetail } from './endpoints.js';
import { openInstallationClient } from './execute.js';
import { lookingUp } from './outcome-unknown.js';

export const agentCredentialFlag = '--credential';

export const agentCredentialOption = (): Option =>
  new Option(
    `${agentCredentialFlag} <name>`,
    'Read as the agent credential that stendar mcp setup wrote under this name, without the login passphrase',
  );

export const agentCredentialOf = (options: unknown): AgentCredentialName | undefined => {
  const source = record(options) ?? {};
  if (source.credential === undefined) return undefined;
  const name = parseAgentCredentialName(text(source.credential) ?? '');
  if (name === undefined) {
    throw new Error(
      `${agentCredentialFlag} must be 1 to 64 lowercase letters, digits, and hyphens.`,
    );
  }
  if (source.secretFd !== undefined || source.automation === true) {
    throw new Error(
      `${agentCredentialFlag} reads as an agent and takes no login passphrase, so it cannot run with an option that reads one.`,
    );
  }
  return name;
};

export class AgentReadRefused extends Error {
  override readonly name = 'AgentReadRefused';
}

const missingScopeAdvice = (profile: InstallationProfile): string =>
  profile === 'agent-computer'
    ? 'Run stendar mcp setup to write it again.'
    : `Run stendar mcp setup again with --scope, and name ${MESSAGING_READ_SCOPE} and every other scope the agent needs.`;

export const connectAgentReader = async (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly name: AgentCredentialName;
  readonly accountHome?: () => string;
}): Promise<ReadConnection> => {
  const layout = resolveInstallationLayout({
    build: runningBuild(),
    platform: input.platform,
    env: input.env,
    systemInstallation: systemInstallationPresent,
    profileRecord: readInstallationProfileRecord,
  });
  if (layout.kind !== 'located') throw new Error(installationPathsDetail(layout));
  const read = await readAgentCredential({
    configDirectory: agentConfigDirectory({
      profile: layout.profile,
      configDirectory: layout.configDirectory,
      accountHome: input.accountHome ?? (() => userInfo().homedir),
    }),
    name: input.name,
  });
  if (read.kind === 'invalid') {
    throw new AgentReadRefused(
      `The agent credential ${input.name} could not be read (${read.reason}). Run stendar mcp setup to write it again.`,
    );
  }
  const client = openInstallationClient(layout, {
    kind: 'non-human-credential',
    secret: read.secret,
  });
  let lastRequestId: string | undefined;
  return {
    lastRequestId: () => lastRequestId,
    invoke: async (operationId, arguments_ = {}) => {
      const parsed = OperationIdSchema.parse(operationId);
      const described = await lookingUp(() => client.describe(parsed));
      const unavailable = unavailableDiscoveryResult(operationId, described);
      if (unavailable !== undefined || described.kind !== 'operation-described') {
        return unavailable;
      }
      const requestId = `query-${randomBytes(12).toString('hex')}`;
      lastRequestId = requestId;
      const result = await client.query({
        queryKind: parsed,
        contractVersion: described.contract.contractVersion,
        contractDigest: described.contract.contractDigest,
        arguments: arguments_,
        requestId,
      });
      if (result.kind === 'invocation-rejected' && result.code === 'MISSING_SCOPE') {
        throw new AgentReadRefused(
          `The agent credential ${input.name} lacks the scope ${MESSAGING_READ_SCOPE}. ${missingScopeAdvice(layout.profile)}`,
        );
      }
      return result.kind === 'normalized-result' ? result.output : result;
    },
  };
};
