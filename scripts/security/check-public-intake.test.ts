import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { dump } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import {
  findDependabotViolations,
  findIssueTemplateViolations,
  findPublicIntakeViolations,
  findTemplateChooserViolations,
  parseIssueTemplate,
} from './check-public-intake.ts';
import { readMatchingFiles } from './yaml-config.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHECKER_CLI_PATH = fileURLToPath(new URL('./check-public-intake.ts', import.meta.url));
const queueLabelMessage = (where: string, label: string) =>
  `${where} applies the label "${label}" to text from outside the maintainers; a maintainer applies it after restating the request, and configuration applies only bug, enhancement, needs-triage, dependencies`;
const missingStateMessage = (where: string) =>
  `${where} opens issues without needs-triage; add it so a new issue waits for a maintainer`;

function template(fields: Record<string, unknown>): string {
  return dump({ name: 'Report', description: 'A report.', body: [], ...fields });
}

function dependabot(update: Record<string, unknown>): string {
  return dump({
    version: 2,
    updates: [{ 'package-ecosystem': 'npm', directory: '/', ...update }],
  });
}

function runCli(files: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), 'public-intake-'));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), content);
    }
    return spawnSync(process.execPath, [CHECKER_CLI_PATH, directory], {
      cwd: directory,
      encoding: 'utf8',
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('public intake check', () => {
  it('passes the committed issue templates and Dependabot configuration', () => {
    expect(findPublicIntakeViolations(ROOT)).toEqual([]);
  });

  it('gives each committed issue template exactly one category label and needs-triage', () => {
    const templates = readMatchingFiles(join(ROOT, '.github/ISSUE_TEMPLATE'), /\.ya?ml$/).filter(
      ({ file }) => !file.endsWith('config.yml'),
    );
    expect(templates).not.toEqual([]);
    for (const { file, content } of templates) {
      const parsed = parseIssueTemplate(file, content);
      expect(parsed.error).toBeUndefined();
      expect([
        ['bug', 'needs-triage'],
        ['enhancement', 'needs-triage'],
      ]).toContainEqual([...(parsed.value as { labels: string[] }).labels].sort());
    }
  });

  it.each([
    ['a list', ['bug', 'needs-triage', 'next-up']],
    ['a comma-separated string', 'bug, needs-triage, next-up'],
  ])('rejects an issue form that applies a label outside the intake set as %s', (_form, labels) => {
    expect(findIssueTemplateViolations('bug.yml', template({ labels }))).toEqual([
      queueLabelMessage('bug.yml', 'next-up'),
    ]);
  });

  it('rejects an issue form that opens issues without needs-triage', () => {
    expect(findIssueTemplateViolations('bug.yml', template({ labels: ['bug'] }))).toEqual([
      missingStateMessage('bug.yml'),
    ]);
  });

  it.each([
    ['assignees', ['some-bot']],
    ['projects', ['StendarCorp/1']],
  ])('rejects an issue form that routes new issues through %s', (field, value) => {
    expect(
      findIssueTemplateViolations(
        'bug.yml',
        template({ labels: ['needs-triage'], [field]: value }),
      ),
    ).toEqual([
      `bug.yml sends text from outside the maintainers to "${value[0]}" through ${field}; leave ${field} empty`,
    ]);
  });

  it('reads a Markdown issue template from its front matter', () => {
    const content = ['---', 'name: Bug', 'labels: needs-triage, ready-for-agent', '---', 'Body'];
    expect(findIssueTemplateViolations('bug.md', content.join('\n'))).toEqual([
      queueLabelMessage('bug.md', 'ready-for-agent'),
    ]);
  });

  it('rejects a Markdown issue template without front matter', () => {
    expect(findIssueTemplateViolations('bug.md', 'Body only')).toEqual([
      'bug.md has no YAML front matter; start it with a --- block that sets name and labels',
    ]);
  });

  it('rejects an issue template that is not valid YAML', () => {
    expect(findIssueTemplateViolations('bug.yml', 'labels: [bug')[0]).toMatch(
      /^bug\.yml is not valid YAML \(.+\); fix the syntax$/s,
    );
  });

  it('rejects an issue template that is not a mapping', () => {
    expect(findIssueTemplateViolations('bug.yml', '- bug\n')).toEqual([
      'bug.yml is not an issue template mapping; write it as a mapping with name, description and labels',
    ]);
  });

  it('rejects a labels value it cannot read instead of passing it', () => {
    expect(findIssueTemplateViolations('bug.yml', template({ labels: { next: 'up' } }))).toEqual([
      'bug.yml sets labels to {"next":"up"}; use a list of names',
      missingStateMessage('bug.yml'),
    ]);
  });

  it.each([
    ['allows blank issues', 'blank_issues_enabled: true\n'],
    ['leaves blank issues at their default', 'contact_links: []\n'],
  ])('rejects a template chooser that %s', (_form, content) => {
    expect(findTemplateChooserViolations('config.yml', content)).toEqual([
      'config.yml allows blank issues, which carry no needs-triage label; set blank_issues_enabled: false',
    ]);
  });

  it('rejects a repository with no issue template or template chooser', () => {
    const result = runCli({ 'README.md': 'x\n' });
    expect(result.stderr).toBe(
      [
        '.github/ISSUE_TEMPLATE has no issue template, so new issues open without needs-triage; add a template that applies it',
        '.github/ISSUE_TEMPLATE has no config.yml, so blank issues are allowed; add one with blank_issues_enabled: false',
        '',
      ].join('\n'),
    );
  });

  it('rejects a Dependabot update that applies a label outside the intake set', () => {
    expect(
      findDependabotViolations(
        'dependabot.yml',
        dependabot({ labels: ['dependencies', 'next-up'] }),
      ),
    ).toEqual([queueLabelMessage('dependabot.yml updates[0]', 'next-up')]);
  });

  it.each(['assignees', 'reviewers'])(
    'rejects a Dependabot update that routes its pull requests through %s',
    (field) => {
      expect(findDependabotViolations('dependabot.yml', dependabot({ [field]: ['a'] }))).toEqual([
        `dependabot.yml updates[0] sends text from outside the maintainers to "a" through ${field}; leave ${field} empty`,
      ]);
    },
  );

  it('rejects a Dependabot configuration whose updates it cannot read', () => {
    expect(findDependabotViolations('dependabot.yml', dump({ version: 2 }))).toEqual([
      'dependabot.yml has no updates list; list each package ecosystem under updates',
    ]);
  });

  it('fails from the command line on a template that breaks the rule and names it', () => {
    const result = runCli({
      '.github/ISSUE_TEMPLATE/config.yml': 'blank_issues_enabled: false\n',
      '.github/ISSUE_TEMPLATE/ok.yml': template({ labels: ['bug', 'needs-triage'] }),
      '.github/ISSUE_TEMPLATE/queue.yml': template({ labels: ['needs-triage', 'next-up'] }),
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      `${queueLabelMessage('.github/ISSUE_TEMPLATE/queue.yml', 'next-up')}\n`,
    );
  });
});
