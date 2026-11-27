import { readdir } from 'node:fs/promises';
import {
  agentCredentialDirectory,
  agentCredentialFile,
  agentRemoteTokenName,
  type AgentCredentialName,
} from '@stendar/control/lifecycle';
import { readAgentRemoteToken, type RemoteTokenRead } from '@stendar/client-protocol/installation';
import type { DoctorPartObservation } from '@stendar/control/doctor';
import { approveOnCardScope } from './agent-credential-issuance.js';
import { credentialFileState, errorCode, type PreviousFile } from './credential-store.js';
import { credentialState, type ListedCredential } from './listed-credentials.js';

export interface DirectoryReader {
  readonly readdir: (directory: string) => Promise<readonly string[]>;
}

const nodeDirectoryReader: DirectoryReader = {
  readdir: (directory) => readdir(directory),
};

export const remoteNames = async (
  directory: string,
  reader: DirectoryReader = nodeDirectoryReader,
): Promise<readonly AgentCredentialName[]> => {
  let entries: readonly string[];
  try {
    entries = await reader.readdir(directory);
  } catch (cause) {
    if (errorCode(cause) === 'ENOENT') return [];
    throw cause;
  }
  return entries
    .map(agentRemoteTokenName)
    .filter((name): name is AgentCredentialName => name !== undefined)
    .toSorted();
};

export interface RemoteTokenHolder {
  readonly configDirectory: string;
  readonly ownerUid?: number;
  readonly account?: string;
}

export interface RemoteTokenEntry {
  readonly name: AgentCredentialName;
  readonly account: string | undefined;
  readonly token: RemoteTokenRead;
  readonly credential: PreviousFile;
}

export type RemoteTokenSurvey =
  | { readonly kind: 'read'; readonly entries: readonly RemoteTokenEntry[] }
  | { readonly kind: 'unknown' };

export const surveyRemoteTokens = async (
  holders: readonly RemoteTokenHolder[],
): Promise<RemoteTokenSurvey> => {
  const entries: RemoteTokenEntry[] = [];
  try {
    for (const holder of holders) {
      for (const name of await remoteNames(agentCredentialDirectory(holder.configDirectory))) {
        entries.push({
          name,
          account: holder.account,
          token: await readAgentRemoteToken({
            configDirectory: holder.configDirectory,
            name,
            ...(holder.ownerUid === undefined ? {} : { ownerUid: holder.ownerUid }),
          }),
          credential: credentialFileState(
            agentCredentialFile({ configDirectory: holder.configDirectory, name }),
          ),
        });
      }
    }
  } catch {
    return { kind: 'unknown' };
  }
  return { kind: 'read', entries };
};

export const remoteTokenWarningMilliseconds = 7 * 86_400_000;

const day = (instant: string): string => instant.slice(0, 10);

type CredentialFinding =
  | { readonly kind: 'active'; readonly credential: ListedCredential }
  | { readonly kind: 'inactive'; readonly state: string; readonly credentialId?: string }
  | { readonly kind: 'unchecked'; readonly credentialId: string };

const credentialFinding = (
  file: PreviousFile,
  credentials: readonly ListedCredential[] | undefined,
  now: number,
): CredentialFinding => {
  if (credentials === undefined && file.kind === 'held') {
    return { kind: 'unchecked', credentialId: file.credentialId };
  }
  const state = credentialState(file, credentials ?? [], now);
  if (state.state === 'active') return { kind: 'active', credential: state.credential };
  return 'credentialId' in state
    ? { kind: 'inactive', state: state.state, credentialId: state.credentialId }
    : { kind: 'inactive', state: state.state };
};

const credentialText = (finding: CredentialFinding): string => {
  switch (finding.kind) {
    case 'active':
      return `credential ${finding.credential.id} until ${day(finding.credential.expiresAt)}, card scope ${finding.credential.scopes.includes(approveOnCardScope) ? 'on' : 'off'}`;
    case 'inactive':
      return ['credential', finding.credentialId, finding.state]
        .filter((word) => word !== undefined)
        .join(' ');
    case 'unchecked':
      return `credential ${finding.credentialId} not checked, card scope unknown`;
  }
};

const subjectOf = (entry: RemoteTokenEntry): string =>
  entry.account === undefined ? entry.name : `${entry.name} for ${entry.account}`;

export const remoteTokenObservations = (
  survey: RemoteTokenSurvey,
  credentials: readonly ListedCredential[] | undefined,
  now: number,
): readonly DoctorPartObservation[] => {
  if (survey.kind === 'unknown') return [{ cause: 'remote_tokens_unknown', state: 'unknown' }];
  return survey.entries.map((entry): DoctorPartObservation => {
    const subject = subjectOf(entry);
    if (entry.token.kind === 'invalid') {
      return {
        cause: 'remote_token_unreadable',
        state: 'unreadable',
        subjectLabel: `${subject}: token ${entry.token.reason}`,
      };
    }
    const finding = credentialFinding(entry.credential, credentials, now);
    const expiresAt = Date.parse(entry.token.record.expiresAt);
    const label = `${subject}: token until ${day(entry.token.record.expiresAt)}, ${credentialText(finding)}`;
    if (finding.kind === 'inactive') {
      return {
        cause: 'remote_token_credential_inactive',
        state: finding.state,
        subjectLabel: label,
      };
    }
    if (
      finding.kind === 'active' &&
      Date.parse(finding.credential.expiresAt) - now <= remoteTokenWarningMilliseconds
    ) {
      return {
        cause: 'remote_token_credential_expiring',
        state: expiresAt <= now ? 'expired' : 'expiring',
        subjectLabel: label,
      };
    }
    if (expiresAt <= now) {
      return { cause: 'remote_token_expired', state: 'expired', subjectLabel: label };
    }
    if (expiresAt - now <= remoteTokenWarningMilliseconds) {
      return { cause: 'remote_token_expiring', state: 'expiring', subjectLabel: label };
    }
    return { cause: 'remote_token_active', state: 'active', subjectLabel: label };
  });
};
