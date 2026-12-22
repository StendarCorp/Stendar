import { describe, expect, it } from 'vitest';
import { passed, refused, reviewPolicyFixture, type Outcome } from './review-policy-fixture.ts';

function unrecorded(outcome: Outcome) {
  if (outcome.status !== 1) throw new Error(`Expected no record:\n${outcome.summary}`);
  return outcome.stderr;
}

function group(recorded = true) {
  const fixture = reviewPolicyFixture();
  const heads = [
    fixture.member(4, 'docs/src/other.md', 'shares a module'),
    fixture.member(5, '.github/workflows/other.yml', 'changes a repository-wide input'),
    fixture.member(6, 'notes/other.md', 'stands apart'),
  ];
  const tree = fixture.git('rev-parse', `${fixture.merged(heads)}^{tree}`);
  if (recorded) passed(fixture.recordGroup([4, 5, 6], tree));
  return { fixture, heads, tree };
}

describe('pull requests reviewed and queued as a group', { timeout: 120_000 }, () => {
  it('credits the last of four from its record alone, before and after the others land', () => {
    const { fixture, heads } = group();
    for (const landed of [false, true]) {
      const queued = fixture.queue({ ahead: heads, landed });
      expect(passed(fixture.candidate(queued))).toContain(
        `Primary review reported ready. PR 7, current ${queued.next}..${fixture.head}`,
      );
      fixture.api('commits/main', { sha: queued.next });
      for (const [index, sha] of heads.entries())
        fixture.pullRequestAt(sha, { merged: true, state: 'closed' }, index + 4);
    }
  });

  it('refuses any group other than the recorded one and credits the change alone on its main commit', () => {
    const { fixture, heads } = group();
    const later = fixture.member(8, 'notes/later.md', 'joins later');
    const [first, second, third] = heads as [string, string, string];
    for (const ahead of [[first, third], [first], [...heads, later], [first, second, later]])
      expect(refused(fixture.candidate(fixture.queue({ ahead })))).toContain(
        'Record the group it is queued in, or refresh it and record it again',
      );
    passed(fixture.candidate(fixture.queue()));
  });

  it('turns red when a member ahead gets a later decision', () => {
    const { fixture, heads } = group();
    const [, head = ''] = heads;
    fixture.decidePullRequest(5, 95, { head, prRun: 50, verdict: 'hold' });
    expect(refused(fixture.candidate(fixture.queue({ ahead: heads })))).toContain(
      'The latest review decision for PR 5, queued ahead, is no longer run 51',
    );
  });

  it('records no group for content nobody reviewed together', () => {
    const { fixture, heads, tree } = group(false);
    const later = fixture.git('rev-parse', `${heads[0]}^{tree}`);
    for (const [ahead, reviewed] of [
      [[4, 5, 6], later],
      [[4, 5], tree],
    ] as const)
      expect(unrecorded(fixture.recordGroup(ahead, reviewed))).toContain('not the reviewed tree');
    for (const ahead of [[], [4, 4]])
      expect(unrecorded(fixture.recordGroup(ahead, tree))).toContain('Invalid review group');
  });

  it.each<[string, string, (fixture: ReturnType<typeof reviewPolicyFixture>) => readonly string[]]>(
    [
      [
        'money in one member, even when a later one takes it back out',
        'PR 5 changes control/src/pay.ts, which touches money',
        (fixture) => {
          const paid = fixture.member(5, 'control/src/pay.ts', 'pay');
          fixture.git('switch', '--detach', paid);
          fixture.git('rm', '-q', 'control/src/pay.ts');
          fixture.git('commit', '-qm', 'take it back');
          const undone = fixture.git('rev-parse', 'HEAD');
          return [paid, fixture.member(6, 'notes/other.md', 'other', { from: undone })];
        },
      ],
      [
        'a money mark that another member adds',
        'PR 6 changes docs/src/pay.ts, which touches money',
        (fixture) => [
          fixture.member(
            5,
            'scripts/ci/modules.json',
            fixture
              .git('show', `${fixture.base}:scripts/ci/modules.json`)
              .replace('"roots":["docs"]', '"roots":["docs"],"moneyPath":true'),
          ),
          fixture.member(6, 'docs/src/pay.ts', 'pay'),
        ],
      ],
      [
        'two members that change one file',
        'PRs 5 and 6 both change notes/formatting.md',
        (fixture) => [
          fixture.member(5, 'notes/formatting.md', 'one'),
          fixture.member(6, 'notes/formatting.md', 'one'),
        ],
      ],
      [
        'a member that shares a file with the change itself',
        'PRs 6 and 7 both change docs/src/content/docs/reference/demo.md',
        (fixture) => [
          fixture.member(5, 'notes/other.md', 'other'),
          fixture.member(6, 'docs/src/content/docs/reference/demo.md', 'change'),
        ],
      ],
      [
        'a member that two reviewers passed',
        'PR 6 is recorded as both-ready',
        (fixture) => [
          fixture.member(5, 'notes/other.md', 'other'),
          fixture.member(6, 'notes/more.md', 'more', { verdict: 'both-ready' }),
        ],
      ],
      [
        'a member on hold',
        'PR 5 is recorded as hold',
        (fixture) => [
          fixture.member(5, 'notes/other.md', 'other', { verdict: 'hold' }),
          fixture.member(6, 'notes/more.md', 'more'),
        ],
      ],
      [
        'a member that moved after its review',
        'The latest review decision for PR 6 covers',
        (fixture) => {
          const heads = [
            fixture.member(5, 'notes/other.md', 'other'),
            fixture.member(6, 'notes/more.md', 'more'),
          ];
          fixture.pullRequestAt(fixture.reviewed, {}, 6);
          return heads;
        },
      ],
      [
        'a member reviewed on another main commit',
        'The latest review decision for PR 6 covers',
        (fixture) => {
          const head = fixture.member(6, 'notes/more.md', 'more');
          fixture.decidePullRequest(6, 62, {
            head,
            prRun: 60,
            verdict: 'primary-ready',
            base: fixture.original,
          });
          return [fixture.member(5, 'notes/other.md', 'other'), head];
        },
      ],
    ],
  )('records no group over %s', (_case, reason, members) => {
    const fixture = reviewPolicyFixture();
    const heads = members(fixture);
    const tree = fixture.git('rev-parse', `${fixture.merged(heads)}^{tree}`);
    expect(unrecorded(fixture.recordGroup([5, 6], tree))).toContain(reason);
  });

  it('records no group behind a pull request nobody recorded', () => {
    const { fixture, tree } = group(false);
    fixture.pullRequestAt(fixture.reviewed, { number: 9 }, 9);
    expect(unrecorded(fixture.recordGroup([4, 9], tree))).toContain(
      'No recent review decision from main for PR 9',
    );
  });
});
