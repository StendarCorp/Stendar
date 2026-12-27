import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import {
  ControlChangeCreateInputSchema,
  ControlChangeCreateInputV2Schema,
  ControlChangeRecoveryInputSchema,
} from '@stendar/control/authority/control-changes';
import { safeTokenCheck } from '@stendar/control/contracts/persistence-checks';
import { operationToolEntries, toolListing } from '../../ai/mcp/src/server.ts';
import { fieldOf } from '../../scripts/ci/unknown-fields.ts';
import { docsPages, readDocsPage } from './docs-pages.ts';

const toolListOwner = 'guides/mcp.md';

const documentedKeyLimit = (): number => {
  const paragraph = readDocsPage(toolListOwner)
    .split('\n\n')
    .find((text) => text.includes('`idempotencyKey`') && text.includes('control request'));
  const limits = paragraph?.match(/\b\d+\b/gu);
  expect(limits).toHaveLength(1);
  return Number(limits?.[0]);
};

it('documents a common idempotency key limit that control requests, recovery and stop storage admit', () => {
  const limit = documentedKeyLimit();
  const db = new DatabaseSync(':memory:');
  try {
    const accepted = db.prepare(
      `SELECT ${safeTokenCheck('idempotency_key')} AS accepted FROM (SELECT ? AS idempotency_key)`,
    );
    for (const length of [limit, limit + 1]) {
      const key = 'a'.repeat(length);
      const fits = length === limit;
      expect(ControlChangeCreateInputSchema.shape.idempotencyKey.safeParse(key).success).toBe(fits);
      expect(ControlChangeCreateInputV2Schema.shape.idempotencyKey.safeParse(key).success).toBe(
        fits,
      );
      expect(ControlChangeRecoveryInputSchema.shape.idempotencyKey.safeParse(key).success).toBe(
        fits,
      );
      expect(accepted.get(key)).toEqual({ accepted: Number(fits) });
    }
  } finally {
    db.close();
  }
});

it('limits the upgrade refusal to a matching record and warns about a new stop after resume', () => {
  const guide = readDocsPage(toolListOwner);
  const advice = guide
    .split('\n\n')
    .find((paragraph) => paragraph.includes('](#lost-answers)') && /upgrade/iu.test(paragraph));
  expect(advice).toMatch(/original record.*contract.*refus/iu);
  expect(advice).toMatch(/after.*resum.*same key.*stop.*again.*upgrade/iu);
  expect(advice).toContain('`authority.emergency.list`');
});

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

  it('distinguishes the card answer tool from form elicitation in the security summary', () => {
    const summary = readFileSync(new URL('../../SECURITY.md', import.meta.url), 'utf8')
      .split('\n')
      .find((line) => line.startsWith('- `stendar_approval_card_answer`'));
    expect(summary).toMatch(/through this tool[^.]*must declare MCP Apps[^.]*valid card token/iu);
    expect(summary).toMatch(/form elicitation[^.]*without MCP Apps/iu);
    expect(summary).toMatch(/without showing (?:it|the card) to the user/iu);
  });

  it('keeps the registered agent tools together at the stable guide link', () => {
    const section = readDocsPage(toolListOwner)
      .split(/^## Agent tools\s*$/mu)[1]
      ?.split(/^## /mu)[0];
    expect(listedTools(section ?? '').toSorted()).toEqual(agentTools.toSorted());
  });

  it.each(['getting-started/how-it-works.md', 'guides/glossary.md'])(
    'links %s to the tool list instead of maintaining a second copy',
    (page) => {
      const text = readDocsPage(page);
      expect(text).toContain('](/guides/mcp/#agent-tools)');
      expect(listedTools(text)).toEqual([]);
    },
  );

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
