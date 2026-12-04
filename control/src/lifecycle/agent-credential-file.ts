import path from 'node:path';
import { FORMATTED_CREDENTIAL_SECRET_PATTERN } from '../contracts/index.js';
import type { InstallationProfile } from './installation-layout.js';

export type AgentCredentialName = string & { readonly __brand: 'AgentCredentialName' };

const agentCredentialNamePattern = /^[a-z0-9-]{1,64}$/u;

const isAgentCredentialName = (value: string): value is AgentCredentialName =>
  agentCredentialNamePattern.test(value);

export const parseAgentCredentialName = (value: string): AgentCredentialName | undefined =>
  isAgentCredentialName(value) ? value : undefined;

export interface AgentCredentialFile {
  readonly directory: string;
  readonly path: string;
}

export const agentCredentialDirectory = (configDirectory: string): string =>
  path.join(configDirectory, 'agent-credentials');

export const agentCredentialFile = (input: {
  readonly configDirectory: string;
  readonly name: AgentCredentialName;
}): AgentCredentialFile => {
  const directory = agentCredentialDirectory(input.configDirectory);
  return { directory, path: path.join(directory, `${input.name}.credential`) };
};

export const systemAgentConfigDirectory = (accountHome: string): string =>
  path.posix.join(accountHome, '.config', 'stendar');

export const agentConfigDirectory = (input: {
  readonly profile: InstallationProfile;
  readonly configDirectory: string;
  readonly accountHome: () => string;
}): string =>
  input.profile === 'system'
    ? systemAgentConfigDirectory(input.accountHome())
    : input.configDirectory;

export const AGENT_CREDENTIAL_FILE_MAXIMUM_BYTES = 1024;

export const agentCredentialFileSecret = (contents: string): string | undefined => {
  const secret = contents.endsWith('\n') ? contents.slice(0, -1) : contents;
  return FORMATTED_CREDENTIAL_SECRET_PATTERN.test(secret) ? secret : undefined;
};
