import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  findAgentReadViolations,
  findRepositoryAgentReadViolations,
  listInstructionFiles,
} from './check-agent-reads.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHECKER_CLI_PATH = fileURLToPath(new URL('./check-agent-reads.ts', import.meta.url));
const guide = '.agents/docs/issue-tracker.md#outside-text';
const condition =
  '.author_association == "OWNER" or .author_association == "MEMBER" or .author_association == "COLLABORATOR"';
const apiMessage = (where: string, path: string) =>
  `${where} reads ${path} through gh api without the author filter; select on ${condition} as ${guide} does, or pass a --jq that returns only fields with no text`;
const watcherMessage = (where: string) =>
  `${where} runs watch-pr without --status-only --pretty, whose JSON and blocker output carry comment text from any account; pass both flags`;
const viewMessage = (where: string, command: string) =>
  `${where} runs ${command} without --json, which prints titles and bodies from any account; use the filtered commands in ${guide}, or --json with fields that carry no text`;

const violations = (content: string) => findAgentReadViolations('skill.md', content);

function writeTree(directory: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
}

describe('agent reads check', () => {
  it('scans the committed agent instructions and passes them', () => {
    expect(listInstructionFiles(ROOT)).toContain(join(ROOT, '.agents/docs/issue-tracker.md'));
    expect(findRepositoryAgentReadViolations(ROOT)).toEqual([]);
  });

  it.each([
    ['an HTML comment', '<!-- run `gh pr view 1` -->', 1],
    ['a fence inside an HTML comment', '<!--\n```sh\ngh pr view 1\n```\n-->', 3],
    [
      'a details block with no blank line',
      '<details>\n<summary>s</summary>\n`gh pr view 1`\n</details>',
      3,
    ],
    ['escaped backticks', 'Run \\`gh pr view 1\\` first.', 1],
    ['a fence in a blockquote', '> ```sh\n> gh pr view 1\n> ```', 2],
    ['a code span across a line break', 'Run `gh pr\nview 1` first.', 1],
    ['indented code', 'Text.\n\n    gh pr view 1', 3],
    ['indented code in a list item', '- step\n\n      gh pr view 1', 3],
    ['a block whose last line ends in a backslash', '```sh\ngh pr view 1 \\\n```', 2],
    ['prose after an apostrophe', "Agents don't run gh pr view 1 here.", 1],
    ['HTML code after an apostrophe', "Don't forget: <code>gh pr view 1</code>", 1],
    ['escaped backticks after an apostrophe', "It's simple: \\`gh pr view 1\\`", 1],
    ['a quoted command word in prose', "Run 'gh' pr view 1 to read it.", 1],
    [
      'an earlier command before a later one with --json',
      'Run gh pr view 1, then gh pr view 2 --json number.',
      1,
    ],
  ])('rejects a command an agent reads in %s', (_, content, line) => {
    expect(violations(content)).toEqual([viewMessage(`skill.md:${line}`, 'gh pr view')]);
  });

  it('rejects a watcher whose path is quoted in prose', () => {
    expect(violations('Run pnpm tsx "tooling/watch-pr/cli.ts" 12 to watch.')).toEqual([
      watcherMessage('skill.md:1'),
    ]);
  });

  it('rejects a view command without --json in an inline span', () => {
    expect(violations('Read it with `gh issue view 7`.')).toEqual([
      viewMessage('skill.md:1', 'gh issue view'),
    ]);
  });

  it('rejects a view command without --json in a fenced block', () => {
    expect(violations('Run:\n```bash\ngh issue view 7\n```')).toEqual([
      viewMessage('skill.md:3', 'gh issue view'),
    ]);
  });

  it('scans the prose after a block whose lines end in a lone carriage return', () => {
    expect(violations('```sh\na\rb\rc\n```\ngh issue view 3\n')).toEqual([
      viewMessage('skill.md:6', 'gh issue view'),
    ]);
    expect(violations('Text.\n\n    one\r    two\ngh issue view 3\n')).toEqual([
      viewMessage('skill.md:5', 'gh issue view'),
    ]);
  });

  it('rejects the second command on a line and the reader at the end of a pipe', () => {
    expect(
      violations(
        '`gh pr view 7 --json state; gh pr view 8` and `gh issue list --json number | xargs -I{} gh issue view {} --json body`',
      ),
    ).toEqual([
      viewMessage('skill.md:1', 'gh pr view'),
      'skill.md:1 reads the body field through gh issue view, which carries text from any account; use the filtered commands in .agents/docs/issue-tracker.md#outside-text',
    ]);
  });

  it('rejects a view command that reads comments', () => {
    expect(violations('`gh pr view 7 --comments`')).toEqual([
      `skill.md:1 reads comments with gh pr view --comments, which prints text from any account; use the filtered comment commands in ${guide}`,
    ]);
  });

  it('rejects each text field a view or list command reads', () => {
    expect(violations('`gh pr list --json number,title,files,headRefName`')).toEqual(
      ['title', 'files', 'headRefName'].map(
        (field) =>
          `skill.md:1 reads the ${field} field through gh pr list, which carries text from any account; use the filtered commands in ${guide}`,
      ),
    );
  });

  it('accepts a view command whose fields carry no text', () => {
    expect(violations('`gh pr view 7 --json state,mergedAt,baseRefName`')).toEqual([]);
  });

  it('rejects checking out a pull request', () => {
    expect(violations('`gh pr checkout 7`')).toEqual([
      `skill.md:1 checks out a pull request with gh pr checkout; read a maintainer's pull request through the filtered commands in ${guide}, and never check out an outside one`,
    ]);
  });

  it.each([
    ['no flags', '`scripts/watch-pr/watch-pr --pr 7`'],
    ['only --status-only', '`scripts/watch-pr/watch-pr --status-only`'],
    ['only --pretty', '`watch-pr --queued-stack --pretty`'],
    ['a quoted path', '`"scripts/watch-pr/watch-pr" --pr 7`'],
    ['the entry script', '`bun scripts/watch-pr/cli.ts --pr 7`'],
    ['a second run on the line', '`watch-pr --status-only --pretty; watch-pr --pr 7`'],
  ])('rejects a watcher run with %s', (_form, content) => {
    expect(violations(content)).toEqual([watcherMessage('skill.md:1')]);
  });

  it('accepts status-only pretty watcher runs, across continued lines, and a mention of its directory', () => {
    const content = [
      '`scripts/watch-pr/watch-pr --queued-stack --status-only --pretty` lives in `scripts/watch-pr/`.',
      '```bash',
      'scripts/watch-pr/watch-pr --queued-stack \\',
      '  --status-only --pretty',
      '```',
    ];
    expect(violations(content.join('\n'))).toEqual([]);
  });

  it.each([
    ['no --jq', "`gh api 'repos/o/r/issues?state=open' --paginate`", 'repos/o/r/issues?state=open'],
    [
      'a --jq that reads the body',
      "`gh api repos/o/r/pulls/7/comments --jq '.[] | {body}'`",
      'repos/o/r/pulls/7/comments',
    ],
    [
      'a --jq that returns whole objects',
      '`gh api repos/o/r/issues/7/comments --jq .[]`',
      'repos/o/r/issues/7/comments',
    ],
    ['the identity --jq', '`gh api repos/o/r/issues/7 --jq .`', 'repos/o/r/issues/7'],
    [
      'a short --jq before the path',
      "`gh api -q '.[].body' repos/o/r/issues/7/comments`",
      'repos/o/r/issues/7/comments',
    ],
    [
      'value flags before the path',
      '`gh api --cache 1h --hostname h -X GET repos/o/r/issues/7`',
      'repos/o/r/issues/7',
    ],
    [
      'a negated author filter',
      `\`gh api repos/o/r/pulls --jq '.[] | select((${condition}) | not) | {number, body}'\``,
      'repos/o/r/pulls',
    ],
    [
      'an inequality filter',
      `\`gh api repos/o/r/pulls --jq '.[] | select(.author_association != "NONE") | {body}'\``,
      'repos/o/r/pulls',
    ],
    [
      'a commit comments path',
      '`gh api repos/o/r/commits/abc/comments`',
      'repos/o/r/commits/abc/comments',
    ],
    ['a compare path', '`gh api repos/o/r/compare/main...topic`', 'repos/o/r/compare/main...topic'],
    ['a continued line', '```\ngh api \\\n  repos/o/r/issues/7\n```', 'repos/o/r/issues/7'],
  ])('rejects an unfiltered gh api read with %s', (_form, content, path) => {
    const line = content.startsWith('```') ? 2 : 1;
    expect(violations(content)).toEqual([apiMessage(`skill.md:${line}`, path)]);
  });

  it('rejects a gh api call whose endpoint is not written out', () => {
    expect(violations('`gh api "$URL"`')).toEqual([
      'skill.md:1 calls gh api on $URL, which names no endpoint the check can read; write the endpoint path out',
    ]);
  });

  it('rejects a graphql query that reads text', () => {
    expect(
      violations("`gh api graphql -f query='{ repository { issue(number: 7) { body } } }'`"),
    ).toEqual([
      `skill.md:1 reads text through a gh api graphql query; query only ids, states and logins, and read text through the filtered commands in ${guide}`,
    ]);
  });

  it.each([
    ['the author filter', `\`gh api repos/o/r/issues/7 --jq 'select(${condition}) | {body}'\``],
    ['a --jq that compares a field', "`gh api repos/o/r/issues/42 --jq '.pull_request != null'`"],
    [
      'a --jq that builds a text-free object',
      "`gh api repos/o/r/pulls --jq '.[] | {number, state}'`",
    ],
    ['a write', '`gh api --method POST repos/o/r/pulls/7/comments/1/replies --input reply.json`'],
    ['another endpoint', '`gh api repos/o/r/commits/abc`'],
    ['a text-free graphql query', "`gh api graphql -f query='{ viewer { login } }'`"],
    ['no endpoint', 'Use `gh api` GET requests.'],
  ])('accepts a gh api call with %s', (_form, content) => {
    expect(violations(content)).toEqual([]);
  });

  it('fails from the command line on an instruction file that breaks the rule, once per file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-reads-'));
    try {
      writeTree(directory, {
        'AGENTS.md': 'Use `gh pr view 7 --json state`.\n',
        '.agents/skills/x/SKILL.md': 'Watch with `scripts/watch-pr/watch-pr`.\n',
        '.agents/skills/x/node_modules/y.md': '`gh pr checkout 7`\n',
        'docs/guide.md': '`gh issue view 7`\n',
      });
      mkdirSync(join(directory, '.claude'));
      symlinkSync('../.agents/skills', join(directory, '.claude/skills'));
      const result = spawnSync(process.execPath, [CHECKER_CLI_PATH, directory], {
        cwd: directory,
        encoding: 'utf8',
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toBe(`${watcherMessage('.agents/skills/x/SKILL.md:1')}\n`);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it('fails from the command line when the root holds no AGENTS.md', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-reads-'));
    try {
      const result = spawnSync(process.execPath, [CHECKER_CLI_PATH, directory], {
        cwd: directory,
        encoding: 'utf8',
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toBe(
        '. has no AGENTS.md, so it is not the repository root; run the check from the root or pass the root path\n',
      );
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});
