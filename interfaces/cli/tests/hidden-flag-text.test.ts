import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { automationFlag } from '../src/integration/login-passphrase.js';

const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));

const sourceFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });

const literalTexts = (file: string): string[] => {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const texts: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) texts.push(node.text);
    if (ts.isTemplateExpression(node)) {
      texts.push(node.head.text, ...node.templateSpans.map((span) => span.literal.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return texts;
};

const hiddenFlagMentions = (root: string): string[] =>
  sourceFiles(root).flatMap((file) =>
    literalTexts(file)
      .filter((text) => text.includes(automationFlag) && text !== automationFlag)
      .map((text) => `${relative(root, file)}: ${text}`),
  );

describe('the hidden automation flag', () => {
  it('appears in CLI source only as the bare flag word, so no refusal or help text names it', () => {
    expect(hiddenFlagMentions(sourceRoot)).toEqual([]);
  });
});
