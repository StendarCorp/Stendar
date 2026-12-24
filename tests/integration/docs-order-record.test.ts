import { describe, expect, it } from 'vitest';

import {
  ACTION_STATES,
  INITIAL_ACTION_STATES,
  isAllowedActionMove,
  type ActionState,
} from '@stendar/control/actions';
import { EMERGENCY_CAPABILITIES } from '@stendar/control/authority/emergency';
import { readDocsPage } from './docs-pages.ts';

const ownerPage = 'guides/live-controls.md';
const sectionHeading = "## What an order's record proves";
const sectionLink = '/guides/live-controls/#what-an-orders-record-proves';
const linkingPages = ['getting-started/first-order.md', 'getting-started/how-it-works.md'];

type AttemptRecorded = 'No' | 'Yes' | 'Either';

const reachableFrom = (
  starts: readonly ActionState[],
  skip: ActionState | null,
): ReadonlySet<ActionState> => {
  const reached = new Set<ActionState>(starts.filter((state) => state !== skip));
  for (const from of reached)
    for (const to of ACTION_STATES)
      if (to !== skip && isAllowedActionMove(from, to)) reached.add(to);
  return reached;
};

const shippedAttemptRecorded = (): ReadonlyMap<ActionState, AttemptRecorded> => {
  const beforeAttempt = reachableFrom(INITIAL_ACTION_STATES, 'executing');
  const afterAttempt = reachableFrom(['executing'], null);
  return new Map(
    ACTION_STATES.map((state): [ActionState, AttemptRecorded] => [
      state,
      beforeAttempt.has(state) && afterAttempt.has(state)
        ? 'Either'
        : afterAttempt.has(state)
          ? 'Yes'
          : 'No',
    ]),
  );
};

const documentedAttemptRecorded = (): Map<string, string> => {
  const page = readDocsPage(ownerPage);
  const start = page.indexOf(`\n${sectionHeading}\n`);
  if (start === -1) throw new Error(`${ownerPage} has no "${sectionHeading}" section`);
  const end = page.indexOf('\n## ', start + 1);
  const section = page.slice(start, end === -1 ? undefined : end);
  const rows = new Map<string, string>();
  for (const [, state, recorded] of section.matchAll(
    /^\|\s*`([a-z_]+)`\s*\|\s*([A-Za-z]+)\s*\|/gmu,
  )) {
    if (state === undefined || recorded === undefined) continue;
    if (rows.has(state))
      throw new Error(`${ownerPage} lists ${state} twice in "${sectionHeading}"`);
    rows.set(state, recorded);
  }
  return rows;
};

const linkTargets = (page: string): string[] =>
  [...page.matchAll(/\]\(([^)\s]+)\)/gu)].flatMap(([, target]) =>
    target === undefined ? [] : [target],
  );

describe('docs: what an order record proves matches the shipped action states', () => {
  it('says for every action state whether a submission attempt can stand behind it', () => {
    expect(documentedAttemptRecorded()).toEqual(new Map(shippedAttemptRecorded()));
  });

  it.each(linkingPages)('links %s to the section', (page) => {
    expect(linkTargets(readDocsPage(page))).toContain(sectionLink);
  });
});

describe('docs: emergency controls for live orders', () => {
  const guide = readDocsPage('guides/financial-controls.md');
  const blocks = [...guide.matchAll(/^```(?:ba)?sh\r?\n(?<body>[\s\S]*?)^```$/gmu)].map((match) =>
    match.groups?.['body']?.trim(),
  );

  it.each(EMERGENCY_CAPABILITIES)(
    'shows how to obtain global %s authority before a separately copyable command',
    (capability) => {
      const grant = `stendar emergency authority --capability ${capability} --scope global`;
      const command = `stendar emergency ${capability} --scope global`;
      expect(blocks).toContain(grant);
      expect(blocks.indexOf(command), command).toBeGreaterThan(blocks.indexOf(grant));
    },
  );
});
