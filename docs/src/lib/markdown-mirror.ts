import remarkDirective from 'remark-directive';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';
import { SKIP, visit } from 'unist-util-visit';

import { docsPath, markdownPath, type PublishedDoc } from './published-docs';

export const markdown = unified()
  .use(remarkParse)
  .use(remarkGfm, { tablePipeAlign: false })
  .use(remarkDirective)
  .use(remarkStringify, { bullet: '-', listItemIndent: 'one', rule: '-' });

const asideLabels = new Map([
  ['note', 'Note'],
  ['tip', 'Tip'],
  ['caution', 'Caution'],
  ['danger', 'Danger'],
]);

const withoutTrailingSlash = (path: string) => path.replace(/\/$/u, '') || '/';

export function markdownMirror({
  doc,
  docsIds,
  site,
}: {
  doc: PublishedDoc;
  docsIds: readonly string[];
  site: URL;
}): string {
  const from = new URL(docsPath(doc.id), site);
  const mirrors = new Map(
    docsIds.map((id) => [
      withoutTrailingSlash(new URL(docsPath(id), site).pathname),
      markdownPath(id),
    ]),
  );
  const mirrorLink = (href: string): string => {
    if (href.startsWith('#')) return href;
    const url = new URL(href, from);
    if (url.origin !== from.origin) return href;
    const path = mirrors.get(withoutTrailingSlash(url.pathname)) ?? url.pathname;
    return `${path}${url.search}${url.hash}`;
  };

  const tree = markdown.parse(doc.body);
  tree.children.unshift({
    type: 'heading',
    depth: 1,
    children: [{ type: 'text', value: doc.data.title }],
  });

  visit(tree, 'containerDirective', (node, index, parent) => {
    const label = asideLabels.get(node.name);
    if (!label || !parent || index === undefined) return;
    const [first, ...rest] = node.children;
    const title = first?.type === 'paragraph' && first.data && 'directiveLabel' in first.data;
    parent.children[index] = {
      type: 'blockquote',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'strong',
              children: title
                ? [...first.children, { type: 'text', value: ` (${label})` }]
                : [{ type: 'text', value: label }],
            },
          ],
        },
        ...(title ? rest : node.children),
      ],
    };
    return [SKIP, index];
  });

  visit(tree, (node) => {
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition') {
      node.url = mirrorLink(node.url);
    }
  });
  return markdown.stringify(tree);
}
