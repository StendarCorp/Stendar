import { parseAgentCredentialName, type AgentCredentialName } from '@stendar/control/lifecycle';

export {
  CredentialFileReasonSchema,
  readAgentCredential,
  readAgentRemoteToken,
  type CredentialFileReason,
  type CredentialRead,
  type RemoteTokenRead,
} from '@stendar/client-protocol/installation';

export type CredentialName = AgentCredentialName;

export const parseCredentialName = parseAgentCredentialName;
