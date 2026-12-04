export interface DocsTopic {
  readonly sidebarLabel: string;
  readonly indexLabel: string;
  readonly collapsed: boolean;
  readonly pages: readonly [string, ...string[]];
}

export const overviewPage = 'index';

export const docsTopics = [
  {
    sidebarLabel: 'Start here',
    indexLabel: 'Install and connect an agent',
    collapsed: false,
    pages: [
      'getting-started',
      'getting-started/how-it-works',
      'getting-started/installation',
      'guides/mcp',
    ],
  },
  {
    sidebarLabel: 'Trading and approvals',
    indexLabel: 'Set trading and approval controls',
    collapsed: false,
    pages: [
      'guides/coinbase',
      'getting-started/first-order',
      'guides/live-controls',
      'guides/financial-controls',
      'guides/paired-phones',
      'guides/telegram-decisions',
    ],
  },
  {
    sidebarLabel: 'Deployment',
    indexLabel: 'Run Stendar outside the desktop',
    collapsed: true,
    pages: ['guides/remote-agents', 'guides/headless-server', 'guides/agent-computer'],
  },
  {
    sidebarLabel: 'Reference and support',
    indexLabel: 'Check security and fix problems',
    collapsed: false,
    pages: [
      'guides/cli',
      'guides/connections',
      'guides/security',
      'guides/troubleshooting',
      'guides/faq',
      'guides/glossary',
    ],
  },
] as const satisfies readonly [DocsTopic, ...DocsTopic[]];
