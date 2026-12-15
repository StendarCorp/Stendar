export const requestedByAgent = {
  revision: 'safe-principal-summary.v1',
  kind: 'safe-principal-summary',
  principalId: 'nhp_ledger',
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

export const requestedByAgentRow = 'Requested by: agent "Ledger bot" (ID nhp_ledger)';

export const secretHeading = (credentialId: string) =>
  `The secret for credential ${credentialId} follows. Stendar shows it this once and keeps only its SHA-256 digest, so store it now.`;
