#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';

import {
  type YamlMapping,
  type YamlParseResult,
  isDirectInvocation,
  isMapping,
  parseYaml,
  readMatchingFiles,
  reportViolations,
} from './yaml-config.ts';

const intakeLabels = new Set(['bug', 'enhancement', 'needs-triage', 'dependencies']);
const issueStateLabel = 'needs-triage';
const intakeList = [...intakeLabels].join(', ');
const routingFields = ['assignees', 'reviewers', 'projects'] as const;
const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const templateFile = /\.(?:ya?ml|md)$/i;
const chooserFile = /^config\.ya?ml$/i;

type ListField = { readonly entries: readonly string[]; readonly error?: string };

const isStringList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

function listField(value: unknown, where: string, field: string): ListField {
  if (value === undefined || value === null) return { entries: [] };
  if (typeof value === 'string') {
    return {
      entries: value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    };
  }
  if (isStringList(value)) {
    return { entries: value };
  }
  return {
    entries: [],
    error: `${where} sets ${field} to ${JSON.stringify(value)}; use a list of names`,
  };
}

function routingViolations(
  entry: YamlMapping,
  where: string,
): { violations: string[]; labels: readonly string[] } {
  const violations: string[] = [];
  const labels = listField(entry.labels, where, 'labels');
  if (labels.error) violations.push(labels.error);
  for (const label of labels.entries.filter((name) => !intakeLabels.has(name))) {
    violations.push(
      `${where} applies the label ${JSON.stringify(label)} to text from outside the maintainers; a maintainer applies it after restating the request, and configuration applies only ${intakeList}`,
    );
  }
  for (const field of routingFields) {
    const routed = listField(entry[field], where, field);
    if (routed.error) violations.push(routed.error);
    for (const target of routed.entries) {
      violations.push(
        `${where} sends text from outside the maintainers to ${JSON.stringify(target)} through ${field}; leave ${field} empty`,
      );
    }
  }
  return { violations, labels: labels.entries };
}

export function parseIssueTemplate(file: string, content: string): YamlParseResult {
  if (!/\.md$/i.test(file)) return parseYaml(file, content);
  const header = frontMatter.exec(content);
  return header
    ? parseYaml(file, header[1] ?? '')
    : {
        error: `${file} has no YAML front matter; start it with a --- block that sets name and labels`,
      };
}

export function findIssueTemplateViolations(file: string, content: string): string[] {
  const parsed = parseIssueTemplate(file, content);
  if (parsed.error) return [parsed.error];
  if (!isMapping(parsed.value)) {
    return [
      `${file} is not an issue template mapping; write it as a mapping with name, description and labels`,
    ];
  }
  const { violations, labels } = routingViolations(parsed.value, file);
  if (!labels.includes(issueStateLabel)) {
    violations.push(
      `${file} opens issues without ${issueStateLabel}; add it so a new issue waits for a maintainer`,
    );
  }
  return violations;
}

export function findTemplateChooserViolations(file: string, content: string): string[] {
  const parsed = parseYaml(file, content);
  if (parsed.error) return [parsed.error];
  if (isMapping(parsed.value) && parsed.value.blank_issues_enabled === false) return [];
  return [
    `${file} allows blank issues, which carry no ${issueStateLabel} label; set blank_issues_enabled: false`,
  ];
}

export function findDependabotViolations(file: string, content: string): string[] {
  const parsed = parseYaml(file, content);
  if (parsed.error) return [parsed.error];
  if (!isMapping(parsed.value)) {
    return [
      `${file} is not a Dependabot configuration mapping; write it as a mapping with version and updates`,
    ];
  }
  const { updates } = parsed.value;
  if (!Array.isArray(updates)) {
    return [`${file} has no updates list; list each package ecosystem under updates`];
  }
  const updateList: readonly unknown[] = updates;
  return updateList.flatMap((update, index) => {
    const where = `${file} updates[${index}]`;
    return isMapping(update)
      ? routingViolations(update, where).violations
      : [
          `${where} is not an update mapping; write it as a mapping with package-ecosystem and directory`,
        ];
  });
}

function issueTemplateViolations(root: string): string[] {
  const directory = join(root, '.github/ISSUE_TEMPLATE');
  const where = relative(process.cwd(), directory) || '.github/ISSUE_TEMPLATE';
  const files = existsSync(directory) ? readMatchingFiles(directory, templateFile) : [];
  const chooser = files.filter(({ file }) => chooserFile.test(file.split(/[\\/]/).pop() ?? ''));
  const templates = files.filter((entry) => !chooser.includes(entry));
  const violations: string[] = [];
  if (templates.length === 0) {
    violations.push(
      `${where} has no issue template, so new issues open without ${issueStateLabel}; add a template that applies it`,
    );
  }
  if (chooser.length === 0) {
    violations.push(
      `${where} has no config.yml, so blank issues are allowed; add one with blank_issues_enabled: false`,
    );
  }
  for (const { file, content } of chooser) {
    violations.push(...findTemplateChooserViolations(file, content));
  }
  for (const { file, content } of templates) {
    violations.push(...findIssueTemplateViolations(file, content));
  }
  return violations;
}

export function findPublicIntakeViolations(root: string): string[] {
  const violations = issueTemplateViolations(root);
  for (const name of ['dependabot.yml', 'dependabot.yaml']) {
    const path = join(root, '.github', name);
    if (existsSync(path)) {
      violations.push(
        ...findDependabotViolations(relative(process.cwd(), path), readFileSync(path, 'utf8')),
      );
    }
  }
  return violations;
}

if (isDirectInvocation(import.meta.url)) {
  reportViolations(findPublicIntakeViolations(process.argv[2] ?? process.cwd()));
}
