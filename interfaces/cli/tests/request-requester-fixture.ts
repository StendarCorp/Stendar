export const requestedByAgent = {
  revision: 'safe-principal-summary.v1',
  kind: 'safe-principal-summary',
  principalId: 'nhp_4f0c2a9e7b13d58c6e21a0f9b7d4c3e2',
  principalKind: 'agent',
  displayName: 'Ledger bot',
} as const;

export const requestedByHuman = (principalId: string) =>
  ({
    revision: 'safe-principal-summary.v1',
    kind: 'safe-principal-summary',
    principalId,
    principalKind: 'human',
  }) as const;

export const requestedByAgentRows = [
  'Requested by: agent "Ledger bot"',
  'Requester ID: nhp_4f0c2a9e7b13d58c6e21a0f9b7d4c3e2',
] as const;

export const requestedByAgentRow = requestedByAgentRows.join('\n');

export const secretHeading = (credentialId: string) =>
  `The secret for credential ${credentialId} follows. Stendar shows it this once and keeps only its SHA-256 digest, so store it now.`;
