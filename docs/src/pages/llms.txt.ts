import type { APIRoute } from 'astro';

import { markdown } from '../lib/reference-tables';
import { docsTopics, overviewPage } from '../lib/navigation';
import { getPublishedDocs, markdownPath, type PublishedDoc } from '../lib/published-docs';
import { siteDescription } from '../lib/site';

const [firstTopic, ...laterTopics] = docsTopics;
const topics = [
  { label: firstTopic.indexLabel, pages: [overviewPage, ...firstTopic.pages] },
  ...laterTopics.map(({ indexLabel, pages }) => ({ label: indexLabel, pages })),
];

function indexEntry(doc: PublishedDoc, site: URL): string {
  const link = markdown
    .stringify({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'link',
              url: new URL(markdownPath(doc.id), site).href,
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

export const GET: APIRoute = async ({ site, url }) => {
  const origin = site ?? url;
  const docs = await getPublishedDocs();
  const remaining = new Map(docs.map((doc) => [doc.id, doc]));
  const sections = topics.flatMap(({ label, pages }) => {
    const links = pages.flatMap((id) => {
      const doc = remaining.get(id);
      if (!doc) return [];
      remaining.delete(id);
      return indexEntry(doc, origin);
    });
    return links.length ? [`## ${label}`, links.join('\n')] : [];
  });
  if (remaining.size) {
    sections.push(
      '## Other documentation',
      [...remaining.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((doc) => indexEntry(doc, origin))
        .join('\n'),
    );
  }
  const content = ['# Stendar Docs', `> ${siteDescription}`, ...sections].join('\n\n');

  return new Response(`${content}\n`, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
