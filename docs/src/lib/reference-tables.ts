import remarkDirective from 'remark-directive';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';

import { agentToolSummaries } from '../../../ai/mcp/src/tool-reference.ts';

import doctorCauses from '../generated/doctor-causes.json' with { type: 'json' };

export const markdown = unified()
  .use(remarkParse)
  .use(remarkGfm, { tablePipeAlign: false })
  .use(remarkDirective)
  .use(remarkStringify, { bullet: '-', listItemIndent: 'one', rule: '-' });

const toolsReference = 'https://docs.stendar.com/guides/mcp/#use-the-eight-tools';

const table = (head: readonly string[], rows: readonly (readonly string[])[]) => {
  const lines = [head, head.map(() => '---'), ...rows].map(
    (cells) => '| ' + cells.map((value) => value.replaceAll('|', '\\|')).join(' | ') + ' |',
  );
  return markdown.parse(lines.join('\n')).children;
};

const expandReferenceTables = (tree: ReturnType<typeof markdown.parse>): void => {
  tree.children = tree.children.flatMap((node) => {
    if (node.type !== 'paragraph' || node.children.length !== 1) return [node];
    const link = node.children[0];
    if (link?.type !== 'link') return [node];
    if (link.url === toolsReference) {
      const rows = Object.entries(agentToolSummaries).map(([name, summary]) => [
        `\`${name}\``,
        summary,
      ]);
      return table(['Tool', 'What it does'], rows);
    }
    const parts = link.title?.match(/^Doctor parts: ([a-z_ ]+)$/u)?.[1]?.split(' ');
    if (!parts || !link.url.startsWith('https://docs.stendar.com/guides/troubleshooting/#'))
      return [node];
    const rows = parts.flatMap((part) => {
      const causes = doctorCauses.filter((row) => row.partKind === part);
      if (causes.length === 0)
        throw new Error(`The Doctor reference names an unregistered part: ${part}`);
      return causes.map(({ cause, needsAction, step, secret }) => [
        `\`${cause}\``,
        needsAction ? 'Yes' : 'No',
        step ?? 'None',
        secret ? 'Yes' : 'No',
      ]);
    });
    return table(['Cause', 'Needs action', 'Next step', 'Needs a secret'], rows);
  });
};

export const referenceTables = () => expandReferenceTables;

export const publishedMarkdownTree = (body: string) => {
  const tree = markdown.parse(body);
  expandReferenceTables(tree);
  return tree;
};
