import { parseAgentCredentialName, type AgentCredentialName } from '@stendar/control/lifecycle';

export {
  CredentialFileReasonSchema,
  readAgentCredential,
  readAgentRemoteToken,
} from '@stendar/client-protocol/installation';

export type CredentialName = AgentCredentialName;

export const parseCredentialName = parseAgentCredentialName;
