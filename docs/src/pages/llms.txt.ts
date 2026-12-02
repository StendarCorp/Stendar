import type { APIRoute } from 'astro';

import { markdown } from '../lib/markdown-mirror';
import { getPublishedDocs, markdownPath, type PublishedDoc } from '../lib/published-docs';

const topics = [
  {
    label: 'Install and connect an agent',
    pages: ['index', 'getting-started', 'getting-started/installation', 'guides/mcp'],
  },
  {
    label: 'Set trading and approval controls',
    pages: [
      'guides/coinbase',
      'guides/live-controls',
      'guides/financial-controls',
      'guides/paired-phones',
      'guides/telegram-decisions',
    ],
  },
  {
    label: 'Run Stendar outside the desktop',
    pages: ['guides/remote-agents', 'guides/headless-server', 'guides/agent-computer'],
  },
  {
    label: 'Check security and fix problems',
    pages: ['guides/security', 'guides/troubleshooting', 'guides/cli', 'guides/connections'],
  },
];

function indexEntry(doc: PublishedDoc): string {
  const link = markdown
    .stringify({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'link',
              url: markdownPath(doc.id),
              children: [{ type: 'text', value: doc.data.title.replace(/\s+/gu, ' ').trim() }],
            },
          ],
        },
      ],
    })
    .trimEnd();
  const description = doc.data.description?.replace(/\s+/gu, ' ').trim();
  return description ? `- ${link}: ${description}` : `- ${link}`;
}

export const GET: APIRoute = async () => {
  const docs = await getPublishedDocs();
  const remaining = new Map(docs.map((doc) => [doc.id, doc]));
  const sections = topics.flatMap(({ label, pages }) => {
    const links = pages.flatMap((id) => {
      const doc = remaining.get(id);
      if (!doc) return [];
      remaining.delete(id);
      return indexEntry(doc);
    });
    return links.length ? [`## ${label}`, links.join('\n')] : [];
  });
  if (remaining.size) {
    sections.push(
      '## Other documentation',
      [...remaining.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(indexEntry)
        .join('\n'),
    );
  }
  const content = [
    '# Stendar Docs',
    "> Stendar is a local control plane for AI agents that trade. It holds exchange keys, enforces trading limits and approvals, and records decisions on the user's machine.",
    ...sections,
  ].join('\n\n');

  return new Response(`${content}\n`, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
