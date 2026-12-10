import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Schema } from 'effect';

export const sourcesFile = '.agents/skill-sources.json';
const skillsDirectory = '.agents/skills';
const authoredSource = 'stendar';

const sourceEntry = Schema.Struct({
  skills: Schema.Array(Schema.String),
  manifest: Schema.optionalKey(Schema.String),
  license: Schema.optionalKey(Schema.Unknown),
  notice: Schema.optionalKey(Schema.Unknown),
});

type SourceEntry = typeof sourceEntry.Type;

const sourcesRecord = Schema.Struct({ sources: Schema.Record(Schema.String, sourceEntry) });

type SourcesRecord = typeof sourcesRecord.Type;

const skillManifest = Schema.Struct({ skills: Schema.Array(Schema.String) });

const property = (value: unknown, key: string): unknown => {
  if (typeof value !== 'object' || value === null) return undefined;
  const found: unknown = Reflect.get(value, key);
  return found;
};

function skillDirectories(root: string): string[] {
  return readdirSync(join(root, skillsDirectory), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

const isSkillList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((skill) => typeof skill === 'string');

function shapeProblems(root: string, record: unknown): string[] {
  const sources = property(record, 'sources');
  if (typeof sources !== 'object' || sources === null) {
    return [`${sourcesFile} needs a "sources" object that maps each source to its skills`];
  }
  const problems: string[] = [];
  for (const [source, entry] of Object.entries(sources)) {
    if (!isSkillList(property(entry, 'skills'))) {
      problems.push(`${sourcesFile} source ${source} needs a "skills" list of skill names`);
    }
    const manifest = property(entry, 'manifest');
    if (manifest === undefined) continue;
    if (typeof manifest !== 'string') {
      throw new TypeError(`${sourcesFile} source ${source} names a manifest that is not a path`);
    }
    if (!existsSync(join(root, manifest))) {
      problems.push(
        `${sourcesFile} source ${source} names manifest ${manifest}, which does not exist`,
      );
    } else if (
      !isSkillList(property(JSON.parse(readFileSync(join(root, manifest), 'utf8')), 'skills'))
    ) {
      problems.push(`${manifest} needs a "skills" list of skill names`);
    }
  }
  return problems;
}

function recordedOwners(root: string, record: SourcesRecord): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  const add = (skill: string, source: string): Map<string, string[]> =>
    owners.set(skill, [...(owners.get(skill) ?? []), source]);
  for (const [source, entry] of Object.entries(record.sources)) {
    if (entry.manifest !== undefined) {
      const { skills } = Schema.decodeUnknownSync(skillManifest)(
        JSON.parse(readFileSync(join(root, entry.manifest), 'utf8')),
      );
      for (const skill of skills) add(skill, `${source} (${entry.manifest})`);
    }
    for (const skill of entry.skills) add(skill, source);
  }
  return owners;
}

function noticeProblems(root: string, source: string, entry: SourceEntry): string[] {
  if (source === authoredSource) return [];
  const problems: string[] = [];
  for (const field of ['license', 'notice'] as const) {
    const path = entry[field];
    if (typeof path !== 'string' || !existsSync(join(root, path))) {
      problems.push(
        `${source} copies skills from another project but its ${field} file ${String(path)} does not exist; add the upstream ${field === 'license' ? 'licence text' : 'notice README'} under .agents/third-party/`,
      );
    }
  }
  const noticePath = entry.notice;
  if (problems.length > 0 || typeof noticePath !== 'string') return problems;
  const notice = readFileSync(join(root, noticePath), 'utf8');
  for (const skill of entry.skills) {
    if (!notice.includes(`\`${skill}\``)) {
      problems.push(`${noticePath} does not name the ${source} skill \`${skill}\`; list it there`);
    }
  }
  return problems;
}

export function checkSkillSources(root: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(join(root, sourcesFile), 'utf8'));
  const invalid = shapeProblems(root, parsed);
  if (invalid.length > 0) return invalid;
  const record = Schema.decodeUnknownSync(sourcesRecord, { onExcessProperty: 'preserve' })(parsed);
  const owners = recordedOwners(root, record);
  const directories = skillDirectories(root);
  const problems: string[] = [];
  for (const skill of directories) {
    const sources = owners.get(skill) ?? [];
    if (sources.length === 0) {
      problems.push(
        `${skillsDirectory}/${skill} has no recorded source; add it to ${sourcesFile} under the project it was copied from, with that project's licence under .agents/third-party/, or under "${authoredSource}" if Stendar wrote it`,
      );
    } else if (sources.length > 1) {
      problems.push(
        `${skillsDirectory}/${skill} is recorded under more than one source (${sources.join(', ')}); keep one`,
      );
    }
  }
  for (const skill of owners.keys()) {
    if (!directories.includes(skill)) {
      problems.push(
        `A source in ${sourcesFile} records ${skill}, but ${skillsDirectory}/${skill} does not exist; remove the entry`,
      );
    }
  }
  for (const [source, entry] of Object.entries(record.sources)) {
    problems.push(...noticeProblems(root, source, entry));
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkSkillSources(process.cwd());
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`Every skill in ${skillsDirectory} has a recorded source and notice.\n`);
  }
}
