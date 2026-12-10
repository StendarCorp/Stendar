import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withoutRepositoryEnvironment } from './git-environment.ts';

const rootBudgetBytes = 3072;
const agentFile = /(?:^|\/)(?:AGENTS(?:\.override)?\.md|CLAUDE(?:\.local)?\.md|\.cursorrules)$/iu;
const agentDirectory =
  /(?:^|\/)(?:\.cursor\/rules|\.(?:agents|codex)\/skills|\.claude\/(?:agents|commands|rules|skills)|\.github\/(?:instructions|skills|agents))(?:\/|$)/iu;

export function agentContextIssues(root: string, tracked: readonly string[]): string[] {
  const issues: string[] = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const file = join(root, name);
    if (!tracked.includes(name) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      issues.push(`${name} must be a tracked regular file`);
      continue;
    }
    const bytes = readFileSync(file);
    const source = bytes.toString('utf8');
    if (name === 'AGENTS.md' && (!source.trim() || bytes.length > rootBudgetBytes))
      issues.push(
        `AGENTS.md must contain instructions within ${rootBudgetBytes} UTF-8 bytes (found ${bytes.length})`,
      );
    if (name === 'AGENTS.md' && /(?:^|\s)@\S/u.test(source))
      issues.push('Use Markdown links instead of @ imports in AGENTS.md');
    if (name === 'CLAUDE.md' && !/^@AGENTS\.md(?:\r?\n)?$/u.test(source))
      issues.push('CLAUDE.md must import AGENTS.md');
  }
  const adapter = '.claude/skills';
  const adapterPath = join(root, adapter);
  if (
    !tracked.includes(adapter) ||
    !lstatSync(adapterPath, { throwIfNoEntry: false })?.isSymbolicLink() ||
    readlinkSync(adapterPath) !== '../.agents/skills'
  )
    issues.push('.claude/skills must link to ../.agents/skills');
  for (const file of tracked) {
    if (file === 'AGENTS.md' || file === 'CLAUDE.md' || file === adapter) continue;
    const relativeToCatalog = file.startsWith('.agents/skills/')
      ? file.slice('.agents/skills/'.length)
      : file;
    if (
      agentFile.test(file) ||
      (agentDirectory.test(relativeToCatalog) && !/^\.claude\/agents\/[\w-]+\.md$/u.test(file)) ||
      /(?:^|\/)\.github\/copilot-instructions\.md$/iu.test(file)
    )
      issues.push(`Unexpected instruction loader: ${file}`);
  }
  return issues;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const tracked = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    env: withoutRepositoryEnvironment(process.env),
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const issues = agentContextIssues(root, tracked);
  if (issues.length) {
    process.stderr.write(issues.join('\n') + '\n');
    process.exitCode = 1;
  }
}
