import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { markdownCode, markdownLinks, markdownProse } from './markdown.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const scriptFile = /\.[cm]?[jt]sx?$/u;
const testFile = /\.test\.[cm]?[jt]sx?$/u;
const fenceMarker = /`{3}|~{3}|[`~]\\?\{3|\[[^\]]*[`~][^\]]*\]\\?\{3|\\x60|\\u0060|\\u\{60\}/u;
const stringLinkMarker = /\]\(|\\\\\]\\\\\(/u;
const regexLinkMarker = /\\\]\\\(/u;
const markdownReadersByReason = new Map([
  [
    '.agents/skills/poteto-mode/scripts/watch-pr/render.ts',
    'writes Markdown links into a report and reads none',
  ],
  ['.agents/skills/statechart/scripts/backends/report.ts', 'writes fenced Markdown and reads none'],
  [
    'scripts/ci/review-assignment.ts',
    'writes one fenced evidence block and reads delivered copies through markdown.ts',
  ],
  [
    'scripts/security/ioc-rules.ts',
    'locates the SECURITY.md approval section before packages can be installed',
  ],
  [
    'scripts/skills/check-skill-references.ts',
    'greps skill names in plain text before any install, reading no Markdown structure',
  ],
]);

const helper = 'scripts/security/markdown.ts';

function trackedScripts() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter((file) => scriptFile.test(file) && !testFile.test(file));
}

function syntax(file: string, text = readFileSync(`${repoRoot}${file}`, 'utf8')) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

function importedModules(file: string, text?: string) {
  const specifiers: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    )
      specifiers.push(node.moduleSpecifier.text);
    else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    )
      specifiers.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(syntax(file, text));
  return specifiers
    .filter((specifier) => specifier.startsWith('.'))
    .map((specifier) => posix.normalize(posix.join(posix.dirname(file), specifier)));
}

function markdownReaders() {
  return trackedScripts().filter((file) => importedModules(file).includes(helper));
}

function ownLineSplits(files: string[], read = (file: string) => syntax(file)) {
  const splits: string[] = [];
  for (const file of files) {
    const tree = read(file);
    const visit = (node: ts.Node) => {
      const parent = node.parent as ts.Node | undefined;
      const joins =
        parent !== undefined &&
        ts.isCallExpression(parent) &&
        ts.isPropertyAccessExpression(parent.expression) &&
        parent.expression.name.text === 'join';
      const text = ts.isRegularExpressionLiteral(node)
        ? node.text
        : (ts.isStringLiteralLike(node) ||
              ts.isTemplateHead(node) ||
              ts.isTemplateMiddle(node) ||
              ts.isTemplateTail(node)) &&
            !joins
          ? JSON.stringify(node.text)
          : '';
      if (/\\[nr]/u.test(text))
        splits.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return splits;
}

function readsMarkdownByHand(file: string, text: string) {
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const source = node.getText();
      found ||= fenceMarker.test(source) || regexLinkMarker.test(source);
    } else if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const source = node.getText();
      found ||= fenceMarker.test(source) || stringLinkMarker.test(source);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return found;
}

describe('markdown reading', () => {
  it('reports links, images, definitions and HTML attributes with their kinds and lines', () => {
    expect(
      markdownLinks(
        '[a](./a.md) ![b](./b.png)\n\n[c]: ./c.md\n\n<a\n  href="./d.md">d</a>\n\n`[e](./e.md)`',
      ),
    ).toEqual([
      { kind: 'link', line: 1, endLine: 1, target: './a.md' },
      { kind: 'image', line: 1, endLine: 1, target: './b.png' },
      { kind: 'definition', line: 3, endLine: 3, target: './c.md' },
      { kind: 'html', line: 6, endLine: 6, target: './d.md' },
    ]);
  });

  it('counts a carriage return as a line break everywhere, as the parser does', () => {
    expect(markdownLinks('<div>\r<a href="./a.md">\n</div>\n')).toEqual([
      { kind: 'html', line: 2, endLine: 2, target: './a.md' },
    ]);
    expect(markdownCode('Text.\n\n    one\r    two\n')).toEqual([
      { line: 3, lines: ['one', 'two'], block: true },
    ]);
    expect(markdownReaders().length).toBeGreaterThan(1);
    expect(ownLineSplits(markdownReaders())).toEqual([]);
  });

  it('finds every reader of the helper and every line split of its own', () => {
    expect(importedModules('scripts/a/b.mjs', "import x from '../security/markdown.ts';")).toEqual([
      helper,
    ]);
    expect(
      importedModules('tools/c.mjs', "export { y } from '../scripts/security/markdown.ts';"),
    ).toEqual([helper]);
    expect(importedModules('scripts/security/d.mjs', "await import('./markdown.ts');")).toEqual([
      helper,
    ]);
    for (const split of [
      "text.split('\\n')",
      'text.split(/\\r?\\n/u)',
      "new RegExp('\\r')",
      "RegExp('\\n')",
      "if (character === '\\n') line += 1;",
      "text.indexOf('\\n')",
      "text.replaceAll('\\r', '')",
      'text.indexOf(`\\n${marker}`)',
    ])
      expect(ownLineSplits(['probe.mjs'], () => syntax('probe.mjs', split))).toEqual([
        'probe.mjs:1',
      ]);
    expect(
      ownLineSplits(['probe.mjs'], () => syntax('probe.mjs', "failures.join('\\n');")),
    ).toEqual([]);
  });

  it('reports code spans and the first content line of each code block', () => {
    expect(
      markdownCode(
        'Run `gh issue list`.\n\n```sh\ngh pr view \\\n  --json state\n```\n\n    indented',
      ),
    ).toEqual([
      { line: 1, lines: ['gh issue list'] },
      { line: 4, lines: ['gh pr view \\', '  --json state'], block: true },
      { line: 8, lines: ['indented'], block: true },
    ]);
  });

  it('reports the front matter title, headings and paragraphs with their lines and their code spans', () => {
    expect(
      markdownProse(
        [
          '---',
          'title: Page',
          '---',
          '',
          'Setext title',
          '============',
          '',
          'Run `stendar doctor`  ',
          'with *emphasis* and [a link](./a.md).',
          '',
          '```sh',
          '# not prose',
          '```',
        ].join('\n'),
      ),
    ).toEqual([
      { kind: 'title', line: 2, segments: [{ kind: 'text', value: 'Page' }] },
      { kind: 'heading', line: 5, segments: [{ kind: 'text', value: 'Setext title' }] },
      {
        kind: 'paragraph',
        line: 8,
        segments: [
          { kind: 'text', value: 'Run ' },
          { kind: 'code', value: 'stendar doctor' },
          { kind: 'text', value: ' ' },
          { kind: 'text', value: 'with ' },
          { kind: 'text', value: 'emphasis' },
          { kind: 'text', value: ' and ' },
          { kind: 'text', value: 'a link' },
          { kind: 'text', value: '.' },
        ],
      },
    ]);
  });

  it.each([
    ['a fence regex', 'const fence = /^\\s*```/;'],
    ['a fence class regex', 'const fence = /^[`~]{3,}/;'],
    ['a fence prefix test', "line.trimStart().startsWith('```');"],
    ['an escaped backtick', 'const fence = /^\\x60{3}/;'],
    ['a built fence pattern', "new RegExp('^' + '~~~');"],
    ['a link destination scan', "text.indexOf('](');"],
    ['a link regex', 'const link = /\\[[^\\]]*\\]\\(([^)]+)\\)/;'],
  ])('recognizes Markdown read by hand through %s', (_, source) => {
    expect(readsMarkdownByHand('probe.ts', source)).toBe(true);
  });

  it('is the only repository code that reads Markdown fences or links', () => {
    const files = execFileSync('git', ['ls-files', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .split('\0')
      .filter((file) => scriptFile.test(file) && !testFile.test(file));
    const readers = files.filter((file) =>
      readsMarkdownByHand(file, readFileSync(`${repoRoot}${file}`, 'utf8')),
    );
    expect(readers).toEqual([...markdownReadersByReason.keys()].sort());
  });
});
