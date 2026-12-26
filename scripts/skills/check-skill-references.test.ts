import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';

import { checkSkillReferences, findDanglingSkillReferences } from './check-skill-references.ts';

const skills = new Set(['poteto-mode', 'tdd']);

function dangling(
  files: Record<string, string>,
  vendored: string[] = [],
  unvendored: string[] = [],
) {
  return findDanglingSkillReferences({
    files: Object.keys(files),
    read: (file: string) => files[file]!,
    skillExists: (skill: string) => skills.has(skill),
    vendored,
    unvendored,
  });
}

describe('skill references in instruction files', () => {
  it('reports a skill path, a bold or backticked skill name, and a relative skill link that name no existing skill', () => {
    expect(
      dangling({
        'AGENTS.md': 'Read `.agents/skills/implement/SKILL.md`.\nUse the **grilling** skill.',
        '.agents/skills/tdd/SKILL.md': 'See [why](../wayfinder/SKILL.md) and the `/triage` skill.',
        '.agents/README.md': 'Run [it](./skills/to-spec/SKILL.md).',
      }),
    ).toEqual([
      { file: 'AGENTS.md', line: 1, skill: 'implement' },
      { file: 'AGENTS.md', line: 2, skill: 'grilling' },
      { file: '.agents/skills/tdd/SKILL.md', line: 1, skill: 'wayfinder' },
      { file: '.agents/skills/tdd/SKILL.md', line: 1, skill: 'triage' },
      { file: '.agents/README.md', line: 1, skill: 'to-spec' },
    ]);
  });

  it('reports a retired skill named as a slash command or, when its name is distinctive, in plain prose', () => {
    expect(
      dangling({
        '.agents/docs/issue-tracker.md': 'File it with `/triage`, then run `/wayfinder now`.',
        'CONTRIBUTING.md': 'Plan it in a wayfinder ticket after grill-with-docs.',
      }),
    ).toEqual([
      { file: '.agents/docs/issue-tracker.md', line: 1, skill: 'triage' },
      { file: '.agents/docs/issue-tracker.md', line: 1, skill: 'wayfinder' },
      { file: 'CONTRIBUTING.md', line: 1, skill: 'wayfinder' },
      { file: 'CONTRIBUTING.md', line: 1, skill: 'grill-with-docs' },
    ]);
  });

  it('reports codebase-design, research, wizard and writing-for-agents as retired skills', () => {
    const found = dangling({
      'AGENTS.md': 'Use codebase-design and writing-for-agents, then `/research` and `/wizard`.',
    }).map(({ skill }) => skill);

    expect(found.toSorted()).toEqual([
      'codebase-design',
      'research',
      'wizard',
      'writing-for-agents',
    ]);
  });

  it('leaves slash commands, URL paths and common words that are not retired skill names alone', () => {
    expect(
      dangling({
        'docs/guide.md':
          'Send `/newbot`, poll `/metrics`, run `/loop 1h`, and write a handoff note.\nDo the research behind the setup wizard.',
      }),
    ).toEqual([]);
  });

  it('reports a skill once per line even when several forms match it', () => {
    expect(dangling({ 'AGENTS.md': 'Use the **wayfinder** skill (`/wayfinder`).' })).toEqual([
      { file: 'AGENTS.md', line: 1, skill: 'wayfinder' },
    ]);
  });

  it('accepts references to skills that exist', () => {
    expect(
      dangling({
        'CLAUDE.md':
          'Start with `.agents/skills/poteto-mode/`, `/poteto-mode` and the **tdd** skill.',
      }),
    ).toEqual([]);
  });

  it('accepts a name that upstream text uses for a skill Stendar does not vendor, only inside vendored text', () => {
    const files = {
      '.agents/skills/poteto-help/SKILL.md':
        'Run the **setup-pstack** skill, then `/setup-pstack`.',
      'AGENTS.md': 'Run `/setup-pstack`.',
    };
    expect(dangling(files, ['.agents/skills/poteto-help'], ['setup-pstack'])).toEqual([
      { file: 'AGENTS.md', line: 1, skill: 'setup-pstack' },
    ]);
  });

  it('refuses a link among the vendored files instead of reading what it points at', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-references-test-'));
    try {
      const outside = join(root, 'outside.md');
      const checkout = join(root, 'checkout');
      writeFileSync(outside, 'Use the **wayfinder** skill.\n');
      mkdirSync(join(checkout, '.agents/skills/tdd'), { recursive: true });
      writeFileSync(
        join(checkout, '.agents/pstack.json'),
        JSON.stringify({
          repository: 'https://example.invalid/pstack.git',
          ref: 'main',
          subdirectory: 'pstack',
          commit: '0'.repeat(40),
          version: '0.0.0',
          files: [],
          exclude: [],
          skills: ['tdd'],
        }),
      );
      symlinkSync(outside, join(checkout, '.agents/skills/tdd/SKILL.md'));
      for (const args of [
        ['init', '--quiet'],
        ['add', '--all'],
      ]) {
        execFileSync('git', args, {
          cwd: checkout,
          env: withoutRepositoryEnvironment(process.env),
        });
      }

      expect(() => checkSkillReferences(checkout)).toThrow(
        'these are links or something else: .agents/skills/tdd/SKILL.md.',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a linked manifest and a linked .agents folder by name', () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-references-test-'));
    try {
      writeFileSync(join(root, 'pstack.json'), 'not JSON');
      for (const [target, link] of [
        [join(root, 'pstack.json'), '.agents/pstack.json'],
        [root, '.agents'],
      ] as const) {
        const checkout = mkdtempSync(join(root, 'checkout-'));
        mkdirSync(dirname(join(checkout, link)), { recursive: true });
        symlinkSync(target, join(checkout, link));

        expect(() => checkSkillReferences(checkout)).toThrow(
          `.agents may hold only files and folders, and these are links or something else: ${link}.`,
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds no dangling skill name in the repository', () => {
    expect(checkSkillReferences(fileURLToPath(new URL('../..', import.meta.url)))).toEqual([]);
  });
});
