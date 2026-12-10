import { readdirSync, readFileSync } from 'node:fs';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { markdown, publishedMarkdownTree } from '../../docs/src/lib/reference-tables.ts';
import { docsPages, readDocsPage } from './docs-pages.ts';

const repositoryRoot = new URL('../../', import.meta.url);
const serverSources = new URL('ai/mcp/src/', repositoryRoot);
const toolListOwner = 'guides/mcp.md';

interface RegisteredTool {
  readonly name: string;
  readonly appOnly: boolean;
}

const sourceFile = (url: URL, file: string): ts.SourceFile =>
  ts.createSourceFile(file, readFileSync(new URL(file, url), 'utf8'), ts.ScriptTarget.Latest, true);

function stringConstants(files: readonly ts.SourceFile[]): ReadonlyMap<string, string> {
  const constants = new Map<string, string>();
  for (const file of files) {
    for (const statement of file.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
          if (ts.isStringLiteral(declaration.initializer)) {
            const name = declaration.name.text;
            const value = declaration.initializer.text;
            if (constants.has(name) && constants.get(name) !== value)
              throw new Error(
                `ai/mcp/src declares the string constant ${name} with two values, so this test cannot tell which one names a tool; give the constants different names`,
              );
            constants.set(name, value);
          }
        }
      }
    }
  }
  return constants;
}

const propertyNamed = (node: ts.Expression | undefined, name: string): ts.Expression | undefined =>
  node !== undefined && ts.isObjectLiteralExpression(node)
    ? node.properties.find(
        (property): property is ts.PropertyAssignment =>
          ts.isPropertyAssignment(property) &&
          ts.isIdentifier(property.name) &&
          property.name.text === name,
      )?.initializer
    : undefined;

function isAppOnly(config: ts.Expression | undefined): boolean {
  const visibility = propertyNamed(
    propertyNamed(propertyNamed(config, '_meta'), 'ui'),
    'visibility',
  );
  return (
    visibility !== undefined &&
    ts.isArrayLiteralExpression(visibility) &&
    visibility.elements.every((element) => ts.isStringLiteral(element) && element.text === 'app') &&
    visibility.elements.length > 0
  );
}

const registrationName = /^register\w*Tool$/u;

function registeredTools(): RegisteredTool[] {
  const files = readdirSync(serverSources, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => sourceFile(serverSources, file));
  const constants = stringConstants(files);
  const tools: RegisteredTool[] = [];
  const readRegistrations = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (
      (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
      registrationName.test(node.text) &&
      !readRegistrations.has(node)
    )
      throw new Error(
        `${node.getSourceFile().fileName} names ${node.text} outside a direct server.registerTool(...) call, so this test cannot read the tool it registers; register each tool with a direct server.registerTool(...) call`,
      );
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'registerTool'
    ) {
      readRegistrations.add(node.expression.name);
      const [nameArgument, config] = node.arguments;
      const name =
        nameArgument !== undefined && ts.isStringLiteral(nameArgument)
          ? nameArgument.text
          : nameArgument !== undefined && ts.isIdentifier(nameArgument)
            ? constants.get(nameArgument.text)
            : undefined;
      if (name === undefined)
        throw new Error(
          `${node.getSourceFile().fileName} registers a tool whose name is neither a string nor a string constant of ai/mcp/src, so this test cannot read it; name the tool with a string constant`,
        );
      tools.push({ name, appOnly: isAppOnly(config) });
    }
    ts.forEachChild(node, visit);
  };
  for (const file of files) visit(file);
  return tools;
}

const listedTools = (page: string): string[] =>
  [...page.matchAll(/^\s*(?:[-*]|\|)\s*`(stendar_[a-z_]+)`/gmu)].flatMap(([, name]) =>
    name === undefined ? [] : [name],
  );

const referenceMarkdown = (body: string) => markdown.stringify(publishedMarkdownTree(body));

const pagesListingTools = () =>
  docsPages()
    .map((page) => ({ ...page, text: referenceMarkdown(page.text) }))
    .filter(({ text }) => listedTools(text).length > 0);

describe('docs: the MCP tools match the tools the MCP server registers', () => {
  const tools = registeredTools();
  const agentTools = tools.filter(({ appOnly }) => !appOnly).map(({ name }) => name);
  const appOnlyTools = tools.filter(({ appOnly }) => appOnly).map(({ name }) => name);

  it('reads at least one agent tool and one app-only tool from the server source, so the comparison never runs on nothing', () => {
    expect(agentTools.length).toBeGreaterThan(0);
    expect(appOnlyTools.length).toBeGreaterThan(0);
  });

  it('lists exactly the agent tools on the page that owns the tool list', () => {
    expect(listedTools(referenceMarkdown(readDocsPage(toolListOwner))).toSorted()).toEqual(
      agentTools.toSorted(),
    );
  });

  it('lists exactly the agent tools and names every app-only tool on each page that lists tools', () => {
    const pages = pagesListingTools();
    expect(pages.map(({ page }) => page)).toContain(toolListOwner);
    for (const { file, text } of pages) {
      expect(listedTools(text).toSorted(), file).toEqual(agentTools.toSorted());
      for (const name of appOnlyTools) expect(text, file).toContain(`\`${name}\``);
    }
  });

  it('tells the reader that planning moves no money and that proposing can execute the action immediately', () => {
    const rows = referenceMarkdown(readDocsPage(toolListOwner)).split('\n');
    expect(rows.find((line) => /^\|\s*`stendar_exchange_plan`/.test(line))).toContain(
      'moves no money',
    );
    expect(rows.find((line) => /^\|\s*`stendar_plan_propose`/.test(line))).toContain(
      'may execute at once',
    );
  });

  it('names no tool in code on any docs page that the server does not register', () => {
    const registered = new Set(tools.map(({ name }) => name));
    for (const { file, text } of docsPages()) {
      for (const [name] of text.matchAll(/(?<=`)stendar_[a-z_]+(?=`)/gu))
        expect(registered, `${file} names ${name}`).toContain(name);
    }
  });
});
