import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { agentFiles, readManifest, vendoredPaths } from './refresh-pstack.ts';

const skillRoot = '.agents/skills';
const instructionFile = /\.(md|mdc)$/;
const retiredSkills = [
  'ask-matt',
  'codebase-design',
  'diagnosing-bugs',
  'domain-modeling',
  'grill-me',
  'grill-with-docs',
  'grilling',
  'handoff',
  'implement',
  'improve-codebase-architecture',
  'prototype',
  'research',
  'resolving-merge-conflicts',
  'to-questionnaire',
  'to-spec',
  'to-tickets',
  'triage',
  'wait-what',
  'wayfinder',
  'wizard',
  'writing-for-agents',
];
const distinctiveRetiredSkills = retiredSkills.filter(
  (skill) => skill.includes('-') || ['grilling', 'wayfinder'].includes(skill),
);
const skillName = '[a-z0-9]+(?:-[a-z0-9]+)*';
const nameEnd = '(?![a-z0-9<-])';
const namedForms = [
  new RegExp(`(?:\\.agents|\\.claude)/skills/(${skillName})${nameEnd}`, 'g'),
  new RegExp(`\\]\\((?:\\./)?skills/(${skillName})/`, 'g'),
  new RegExp(`(?:\\.\\.?/)+(${skillName})/SKILL\\.md`, 'g'),
  new RegExp(`(?<![Aa] )\\*\\*(${skillName})\\*\\* skill`, 'g'),
  new RegExp(`\`/?(${skillName})\` skill`, 'g'),
];
const slashCommand = new RegExp(`\`/(${skillName})(?:\`| )`, 'g');
const plainRetiredName = new RegExp(
  `(?<![a-z0-9/.-])(${distinctiveRetiredSkills.join('|')})(?![a-z0-9-])`,
  'g',
);

function trackedFiles(root: string): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

export function isInstructionFile(file: string): boolean {
  return instructionFile.test(file);
}

function isVendored(file: string, vendored: readonly string[]): boolean {
  return vendored.some((path) => file === path || file.startsWith(`${path}/`));
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

export interface DanglingSkillReference {
  readonly file: string;
  readonly line: number;
  readonly skill: string;
}

export function findDanglingSkillReferences({
  files,
  read,
  skillExists,
  vendored,
  unvendored,
}: {
  readonly files: readonly string[];
  readonly read: (file: string) => string;
  readonly skillExists: (skill: string) => boolean;
  readonly vendored: readonly string[];
  readonly unvendored: readonly string[];
}): DanglingSkillReference[] {
  const dangling = new Map<string, DanglingSkillReference>();
  for (const file of files.filter(isInstructionFile)) {
    const text = read(file);
    const upstreamNames = isVendored(file, vendored) ? new Set(unvendored) : new Set<string>();
    const named = namedForms.flatMap((form) => [...text.matchAll(form)]);
    const knownNames = [...text.matchAll(slashCommand), ...text.matchAll(plainRetiredName)].filter(
      (match) => retiredSkills.includes(match[1] ?? '') || unvendored.includes(match[1] ?? ''),
    );
    for (const match of [...named, ...knownNames]) {
      const skill = match[1] ?? '';
      if (skillExists(skill) || upstreamNames.has(skill)) continue;
      const line = lineOf(text, match.index);
      dangling.set(`${file}:${line}:${skill}`, { file, line, skill });
    }
  }
  return [...dangling.values()];
}

export function checkSkillReferences(root: string): DanglingSkillReference[] {
  const present = new Set(agentFiles(root));
  const manifest = readManifest(root);
  return findDanglingSkillReferences({
    files: trackedFiles(root),
    read: (file) => readFileSync(join(root, file), 'utf8'),
    skillExists: (skill) => present.has(`${skillRoot}/${skill}/SKILL.md`),
    vendored: vendoredPaths(manifest),
    unvendored: manifest.unvendored ?? [],
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const dangling = checkSkillReferences(root);
  for (const { file, line, skill } of dangling) {
    process.stderr.write(
      `${file}:${line} names the skill "${skill}", which has no ${skillRoot}/${skill}/SKILL.md. Point it at an existing skill or remove the reference.\n`,
    );
  }
  if (dangling.length > 0) process.exitCode = 1;
  else process.stdout.write('Every skill that an instruction file names exists.\n');
}
