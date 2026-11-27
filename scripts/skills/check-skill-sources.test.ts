import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { checkSkillSources } from './check-skill-sources.ts';

const scratch: string[] = [];

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

type Source = { license?: string; manifest?: string; notice?: string; skills: string[] };

const vendor: Source = {
  license: '.agents/third-party/upstream/LICENSE',
  manifest: '.agents/vendor.json',
  notice: '.agents/third-party/upstream/README.md',
  skills: [],
};

function repository(skills: string[], sources: Record<string, Source>): string {
  const root = mkdtempSync(join(tmpdir(), 'skill-sources-test-'));
  scratch.push(root);
  write(root, '.agents/vendor.json', JSON.stringify({ skills: ['vendored'] }));
  write(root, '.agents/skill-sources.json', JSON.stringify({ sources: { vendor, ...sources } }));
  write(root, '.agents/third-party/upstream/LICENSE', 'MIT License\n');
  write(root, '.agents/third-party/upstream/README.md', 'Copied: `copied`.\n');
  for (const skill of skills) write(root, `.agents/skills/${skill}/SKILL.md`, `# ${skill}\n`);
  return root;
}

const upstream: Source = {
  license: '.agents/third-party/upstream/LICENSE',
  notice: '.agents/third-party/upstream/README.md',
  skills: ['copied'],
};

afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('agent skill sources', () => {
  it('passes when every skill directory has one recorded source and each copied source has its licence and notice', () => {
    const root = repository(['vendored', 'copied', 'ours'], {
      upstream,
      stendar: { skills: ['ours'] },
    });

    expect(checkSkillSources(root)).toEqual([]);
  });

  it('fails on a skill directory that no source records', () => {
    const root = repository(['vendored', 'copied', 'unrecorded'], { upstream });

    expect(checkSkillSources(root)).toEqual([
      '.agents/skills/unrecorded has no recorded source; add it to .agents/skill-sources.json under the project it was copied from, with that project\'s licence under .agents/third-party/, or under "stendar" if Stendar wrote it',
    ]);
  });

  it('fails when a copied source has no licence file', () => {
    const root = repository(['vendored', 'copied'], {
      upstream: { ...upstream, license: '.agents/third-party/missing/LICENSE' },
    });

    expect(checkSkillSources(root)).toEqual([
      'upstream copies skills from another project but its license file .agents/third-party/missing/LICENSE does not exist; add the upstream licence text under .agents/third-party/',
    ]);
  });

  it('fails when the notice does not name a copied skill', () => {
    const root = repository(['vendored', 'copied', 'unlisted'], {
      upstream: { ...upstream, skills: ['copied', 'unlisted'] },
    });

    expect(checkSkillSources(root)).toEqual([
      '.agents/third-party/upstream/README.md does not name the upstream skill `unlisted`; list it there',
    ]);
  });

  it('fails when a skill is recorded under two sources', () => {
    const root = repository(['vendored', 'copied'], {
      stendar: { skills: ['vendored'] },
      upstream,
    });

    expect(checkSkillSources(root)).toEqual([
      '.agents/skills/vendored is recorded under more than one source (vendor (.agents/vendor.json), stendar); keep one',
    ]);
  });

  it('fails when a recorded skill no longer exists', () => {
    const root = repository(['vendored', 'copied'], {
      stendar: { skills: ['removed'] },
      upstream,
    });

    expect(checkSkillSources(root)).toEqual([
      'A source in .agents/skill-sources.json records removed, but .agents/skills/removed does not exist; remove the entry',
    ]);
  });

  it('names the fix when a source has no skills list', () => {
    const root = repository(['vendored'], { stendar: {} as Source });

    expect(checkSkillSources(root)).toEqual([
      '.agents/skill-sources.json source stendar needs a "skills" list of skill names',
    ]);
  });
});
