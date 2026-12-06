import type { RequiredEndState } from './types.js';

export const requiredEndStates: readonly RequiredEndState[] = [
  { name: 'daemon-and-doctor', builds: ['workspace', 'installed'], platforms: ['linux'] },
  { name: 'credential-revocation', builds: ['workspace', 'installed'], platforms: ['linux'] },
  { name: 'exchange-lifecycle', builds: ['workspace'], platforms: ['linux'] },
  { name: 'coinbase-exchange-lifecycle', builds: ['workspace', 'installed'], platforms: ['linux'] },
  { name: 'coinbase-market-order', builds: ['workspace', 'installed'], platforms: ['linux'] },
  {
    name: 'connection-enrollment-observation',
    builds: ['workspace', 'installed'],
    platforms: ['linux'],
  },
  { name: 'mcp-stdio-slice', builds: ['workspace'], platforms: ['linux'] },
  { name: 'standing-authorization', builds: ['workspace'], platforms: ['linux'] },
  { name: 'emergency-stop', builds: ['workspace'], platforms: ['linux'] },
  { name: 'proposal-decision', builds: ['workspace'], platforms: ['linux'] },
  { name: 'approval-card', builds: ['workspace'], platforms: ['linux'] },
  { name: 'messaging-decision', builds: ['workspace'], platforms: ['linux'] },
  { name: 'paired-phone', builds: ['workspace'], platforms: ['linux'] },
  { name: 'audit-evidence', builds: ['workspace', 'installed'], platforms: ['linux'] },
  { name: 'terminal-rule', builds: ['workspace', 'installed'], platforms: ['linux'] },
  { name: 'support-bundle', builds: ['workspace', 'installed'], platforms: ['linux'] },
  { name: 'release-install', builds: ['installed'], platforms: ['linux'] },
  { name: 'mcp-setup', builds: ['installed'], platforms: ['linux'] },
  { name: 'mcp-remote', builds: ['installed'], platforms: ['linux'] },
  { name: 'quick-start', builds: ['installed'], platforms: ['linux'] },
  { name: 'unavailable-capabilities', builds: ['installed'], platforms: ['linux'] },
];
