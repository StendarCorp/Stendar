import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { operationToolEntries, toolListing } from '../../ai/mcp/src/server.ts';
import { fieldOf } from '../../scripts/ci/unknown-fields.ts';
import { docsPages, readDocsPage } from './docs-pages.ts';

const toolListOwner = 'guides/mcp.md';

interface RegisteredTool {
  readonly name: string;
  readonly appOnly: boolean;
}

const isAppOnly = (meta: unknown): boolean => {
  const visibility = fieldOf(fieldOf(meta, 'ui'), 'visibility');
  return (
    Array.isArray(visibility) &&
    visibility.length > 0 &&
    visibility.every((audience) => audience === 'app')
  );
};

const registeredTools = (): RegisteredTool[] =>
  toolListing().tools.map(({ name, _meta }) => ({ name, appOnly: isAppOnly(_meta) }));

const listedTools = (page: string): string[] =>
  [...page.matchAll(/^\s*(?:[-*]|\|)\s*`(stendar_[a-z_]+)`/gmu)].flatMap(([, name]) =>
    name === undefined ? [] : [name],
  );

const pagesListingTools = () => docsPages().filter(({ text }) => listedTools(text).length > 0);

describe('docs: the MCP tools match the tools the MCP server registers', () => {
  const tools = registeredTools();
  const agentTools = tools.filter(({ appOnly }) => !appOnly).map(({ name }) => name);
  const appOnlyTools = tools.filter(({ appOnly }) => appOnly).map(({ name }) => name);

  it('reads at least one agent tool and one app-only tool from the list the server gives, so the comparison never runs on nothing', () => {
    expect(agentTools.length).toBeGreaterThan(0);
    expect(appOnlyTools.length).toBeGreaterThan(0);
  });

  it('keeps the security summary in sync with the agent tool count and app-only visibility', () => {
    const security = readFileSync(new URL('../../SECURITY.md', import.meta.url), 'utf8');
    expect(security).toContain(`The MCP server has ${String(agentTools.length)} agent tools.`);
    for (const name of appOnlyTools) {
      expect(security).toContain(`\`${name}\` is marked app-only`);
      expect(security).not.toContain(`Only the app can call \`${name}\``);
    }
  });

  it('lists exactly the agent tools on the page that owns the tool list', () => {
    expect(listedTools(readDocsPage(toolListOwner)).toSorted()).toEqual(agentTools.toSorted());
  });

  it('lists exactly the agent tools and names every app-only tool on each page that lists tools', () => {
    const pages = pagesListingTools();
    expect(pages.map(({ page }) => page)).toContain(toolListOwner);
    for (const { file, text } of pages) {
      expect(listedTools(text).toSorted(), file).toEqual(agentTools.toSorted());
      for (const name of appOnlyTools) expect(text, file).toContain(`\`${name}\``);
    }
  });

  it('names the runtime operation advertised for each operation-backed tool in its guide row', () => {
    const rows = new Map(
      [...readDocsPage(toolListOwner).matchAll(/^\|\s*`(stendar_[a-z_]+)`\s*\|([^|]*)\|/gmu)].map(
        ([, tool, description]) => [tool, description],
      ),
    );
    for (const [tool, operation] of operationToolEntries) {
      expect(rows.get(tool), tool).toContain(`\`${operation}\``);
    }
  });

  it('names no tool in code on any docs page that the server does not register', () => {
    const registered = new Set(tools.map(({ name }) => name));
    for (const { file, text } of docsPages()) {
      for (const [name] of text.matchAll(/(?<=`)stendar_[a-z_]+(?=`)/gu))
        expect(registered, `${file} names ${name}`).toContain(name);
    }
  });
});
