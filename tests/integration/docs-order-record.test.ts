import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  ACTION_STATES,
  INITIAL_ACTION_STATES,
  isAllowedActionMove,
  type ActionState,
} from '@stendar/control/actions';
import { DecimalSchema } from '@stendar/control/contracts';
import { EMERGENCY_CAPABILITIES } from '@stendar/control/authority/emergency';
import { markerNotice } from '../../interfaces/cli/src/integration/login-passphrase.ts';
import { messagingWeaknessStatement } from '@stendar/control/authority/messaging';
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
  const preparation =
    guide.split('## Emergency stop and resume\n')[1]?.split('### Stop trading')[0] ?? '';
  const blocks = [...guide.matchAll(/^```(?:ba)?sh\r?\n(?<body>[\s\S]*?)^```$/gmu)].map((match) =>
    match.groups?.['body']?.trim(),
  );

  it('requires owner login before obtaining resume authority and lifting a stop', () => {
    const emergency = guide.split('## Emergency stop and resume\n')[1]?.split('\n## ')[0] ?? '';
    const beforeResume = emergency.split('stendar emergency authority --capability resume')[0];
    expect(beforeResume).toContain('](/guides/troubleshooting/#installation-owner)');
    const recovery = emergency
      .split('### Resume trading\n')[1]
      ?.split('stendar emergency resume')[0];
    expect(recovery).toMatch(/log in as the installation owner/iu);
    expect(recovery).toContain('resume authority');
  });

  it('explains control routing and pending assignments before relying on an emergency grant', () => {
    const beforeRequest = preparation.split('stendar emergency authority')[0];
    expect(beforeRequest).toContain('`stendar routes list`');
    expect(beforeRequest).toMatch(/`execution_controls`.*precedence.*global/iu);
    expect(beforeRequest).toMatch(/owner.*assigned.*accept/iu);
    const pending = preparation.split('stendar emergency authority --capability resume')[1];
    expect(pending).toContain('`emergency-authority-pending`');
    expect(pending).toMatch(/unassigned.*route.*`stendar requests decide/iu);
    expect(pending).toMatch(/assigned to someone else.*cannot.*transfer/iu);
    expect(pending).toMatch(/`stendar emergency list`.*active/iu);
  });

  it('distinguishes a refused routing retry from missing stop or resume authority', () => {
    expect(preparation).not.toMatch(/if a command returns `forbidden`/iu);
    expect(preparation).toMatch(/retry.*`forbidden`.*pending.*permission to manage routes/iu);
    expect(preparation).toMatch(/`stendar emergency stop`.*`stendar emergency resume`.*print/iu);
  });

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

describe('docs: quoted authorization warnings', () => {
  it.each(['guides/cli.md', 'guides/coinbase.md'])(
    'quotes the terminal notice verbatim in %s',
    (page) => {
      expect(readDocsPage(page)).toContain(`\`${markerNotice}\``);
    },
  );

  it('quotes the Telegram approval warning with the per-action cap as a placeholder', () => {
    const amount = DecimalSchema.parse('250');
    const displayed = messagingWeaknessStatement({
      kind: 'telegram',
      settings: { cap: { amount, kind: 'bounded' }, kind: 'approve_and_reject' },
    });
    const guide = readDocsPage('guides/telegram-decisions.md');
    expect(guide.split('\n')).toContain(`> ${displayed.replace(amount, '{cap}')}`);
  });
});

describe('docs: decisions and cancellation requests', () => {
  const guide = readDocsPage('guides/financial-controls.md');

  it('explains the signed Telegram warning without pinning its revision in the security policy', () => {
    const policy = readFileSync(new URL('../../SECURITY.md', import.meta.url), 'utf8');
    const activation = policy.split('## Messaging activation limits')[1]?.split('\n## ')[0] ?? '';
    expect(activation).not.toMatch(/\brevision\s+\d+/iu);
    expect(activation).toMatch(/CLI.*Telegram.*warning/iu);
    expect(activation).toMatch(/challenge.*revision/iu);
  });

  it('checks the global route and reviewer before relying on personal approval', () => {
    const checklist = guide.split('### Require approval for each trade\n')[1]?.split('\n## ')[0];
    expect(checklist).toContain('stendar doctor');
    expect(checklist).toContain('](/guides/troubleshooting/#approval-route)');
    expect(checklist).toContain('`route_set`');
    expect(checklist).toContain('`route_missing`');
    expect(readDocsPage('guides/faq.md')).toContain(
      '](/guides/financial-controls/#require-approval-for-each-trade)',
    );
    expect(readDocsPage('guides/mcp.md')).toMatch(/proposals assigned to you/iu);
  });

  it('keeps assigned proposal IDs separate from the unassigned action needed to retry routing', () => {
    const decisions = guide.split('## Decide proposals\n')[1]?.split('\n### ')[0] ?? '';
    const table = decisions
      .split('\n\n')
      .find((part) => part.includes('stendar proposals decide <action-id>'));
    expect(table).toBeDefined();
    expect(table).not.toContain('retry-routing');
    const retry = decisions
      .split('\n\n')
      .find((part) => part.includes('stendar proposals retry-routing'));
    expect(retry).toMatch(/never.*assigned/iu);
    expect(retry).toContain('`stendar actions list`');
    expect(retry).toContain('`stendar proposals list`');
    expect(retry).toContain('`assignment-exists`');
  });

  it('distinguishes a cancellation request from an attempt and a final result', () => {
    const section = guide.split('## Review and cancel actions\n')[1]?.split('\n## ')[0];
    expect(section).toContain('recorded submission attempt');
    for (const kind of ['stopped', 'requested', 'already_open', 'terminal', 'too_late']) {
      expect(section).toContain(`\`${kind}\``);
    }
    expect(section).toMatch(/at most one cancellation attempt/iu);
    expect(section).toMatch(/`too_late` without contacting/iu);
  });

  it('points phone users to the nested result even when the command exits successfully', () => {
    const guide = readDocsPage('guides/paired-phones.md');
    expect(guide).toContain('`page-check`');
    expect(guide).toContain('`check.kind`');
    for (const kind of ['match', 'no-expected-hash']) {
      const row = guide.split('\n').find((line) => line.startsWith(`| \`${kind}\``));
      expect(row).toMatch(/\|\s*`0`\s*\|$/u);
    }
  });
});
