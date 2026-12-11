import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  changeMessages,
  changeRanges,
  changeWaivers,
  type ChangeMessages,
} from './change-trailers.ts';

export const BUDGET_PATH = 'ai/mcp/context-budget.json';

export type ContextBudget = Readonly<Record<string, number>>;

const waiver = 'Context-Budget-Raised';
const INVALID_BUDGET = `${BUDGET_PATH} must be a JSON object of whole byte counts`;

export interface Verdict {
  readonly passed: boolean;
  readonly text: string;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new TypeError(INVALID_BUDGET, { cause: error });
  }
};

const readMeasurements = (text: string): ContextBudget => {
  const value = parseJson(text);
  const entries =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.entries(value)
      : null;
  if (
    entries === null ||
    !entries.every(([, bytes]) => Number.isSafeInteger(bytes) && Number(bytes) >= 0)
  )
    throw new TypeError(INVALID_BUDGET);
  return Object.fromEntries(entries.map(([name, bytes]) => [name, Number(bytes)]));
};

export const parseContextBudget = (text: string): ContextBudget => {
  const measurements = readMeasurements(text);
  if (Object.keys(measurements).length === 0) throw new TypeError(INVALID_BUDGET);
  return measurements;
};

export const budgetVerdict = ({
  base,
  head,
  commitMessages,
  squashConstituents = commitMessages,
  cwd = process.cwd(),
  queuedSquash = false,
}: ChangeMessages & {
  readonly cwd?: string;
  readonly base: ContextBudget;
  readonly head: ContextBudget;
  readonly queuedSquash?: boolean;
}): Verdict => {
  const missing = Object.keys(base).filter((name) => !Object.hasOwn(head, name));
  if (missing.length > 0)
    return {
      passed: false,
      text: [
        `${BUDGET_PATH} is missing measurements recorded in the base:`,
        ...missing.map((name) => `  ${JSON.stringify(name)}`),
        'Restore each measurement under its original name.',
      ].join('\n'),
    };
  const grown = Object.entries(head).flatMap(([name, bytes]) => {
    const before = Object.hasOwn(base, name) ? base[name] : undefined;
    if (before === undefined) return [`  ${name}: none -> ${String(bytes)}`];
    return bytes > before ? [`  ${name}: ${String(before)} -> ${String(bytes)}`] : [];
  });
  if (grown.length === 0)
    return { passed: true, text: `${BUDGET_PATH} did not grow against the base.` };
  const { values, problem } = changeWaivers(
    cwd,
    waiver,
    { commitMessages, squashConstituents },
    queuedSquash,
  );
  if (values.length > 0)
    return {
      passed: true,
      text: [
        `${BUDGET_PATH} grew against the base:`,
        ...grown,
        'A commit of this change gives the reason:',
        ...values.map((reason) => `  ${waiver}: ${reason}`),
      ].join('\n'),
    };
  return {
    passed: false,
    text: [
      `${BUDGET_PATH} grew against the base:`,
      ...grown,
      ...(problem ? [problem] : []),
      'Every agent that connects to the Stendar MCP server reads this tool list and these instructions.',
      ...(problem
        ? ['Reduce the listed measurements to their previous budgets.']
        : [
            'Cut the text back, or keep the larger number, add a "Context-Budget-Raised: <reason>" trailer',
            'to a commit, and give the same reason in the pull request description.',
          ]),
      'An update of @modelcontextprotocol/* or zod can change the generated schemas without a text change.',
      'Name that update in the reason.',
    ].join('\n'),
  };
};

const git = (args: readonly string[]) => {
  const run = spawnSync('git', args, { encoding: 'utf8' });
  if (run.error) throw run.error;
  return run;
};

const committed = (commit: string): string | null => {
  const run = git(['show', `${commit}:${BUDGET_PATH}`]);
  return run.status === 0 ? run.stdout : null;
};

const compare = (base: string, head: string, queuedSquash: boolean): Verdict => {
  const forkPoint = git(['merge-base', base, head]);
  if (forkPoint.status !== 0)
    throw new Error(`git merge-base ${base} ${head} failed: ${forkPoint.stderr}`);
  const from = forkPoint.stdout.trim();
  const headText = committed(head);
  if (headText === null)
    return {
      passed: false,
      text: `${BUDGET_PATH} is missing at the head. Restore it: the pull request check compares it with the base.`,
    };
  const baseText = committed(from);
  if (baseText === null) {
    parseContextBudget(headText);
    return {
      passed: true,
      text: `${BUDGET_PATH} is new in this change, so no base number limits it.`,
    };
  }
  return budgetVerdict({
    base: parseContextBudget(baseText),
    head: readMeasurements(headText),
    cwd: process.cwd(),
    ...changeMessages(process.cwd(), from, head, queuedSquash),
    queuedSquash,
  });
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , base, head] = process.argv;
  if (!base || !head) throw new Error('usage: node scripts/ci/mcp-context-budget.ts <base> <head>');
  const queuedSquash = process.env.GITHUB_EVENT_NAME === 'merge_group';
  for (const range of changeRanges(process.cwd(), base, head, queuedSquash)) {
    const verdict = compare(range.base, range.head, queuedSquash);
    if (verdict.passed) process.stdout.write(`${verdict.text}\n`);
    else {
      process.stderr.write(`${verdict.text}\n`);
      process.exitCode = 1;
    }
  }
}
