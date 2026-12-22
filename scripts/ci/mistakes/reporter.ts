import { writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';

import type { Reporter, TestModule } from 'vitest/node';

import type { TestReport } from './judge.ts';

export const reportVariable = 'STENDAR_MISTAKE_REPORT';
export const treeVariable = 'STENDAR_MISTAKE_TREE';

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export default class MistakeReporter implements Reporter {
  onTestRunEnd(
    modules: readonly TestModule[],
    unhandled: readonly { readonly message: string }[],
    reason: TestReport['reason'],
  ): void {
    const output = process.env[reportVariable];
    const tree = process.env[treeVariable];
    if (output === undefined || tree === undefined)
      throw new Error(`Expected ${reportVariable} and ${treeVariable}`);
    const report: TestReport = {
      reason,
      tests: modules.flatMap((module) =>
        [...module.children.allTests()].map((entry) => {
          const { state, errors } = entry.result();
          return {
            file: relative(tree, module.moduleId).split(sep).join('/'),
            test: entry.fullName,
            state,
            failures: (errors ?? []).map(({ name, message, expected, actual }) => ({
              name: textOrNull(name),
              message,
              expected: textOrNull(expected),
              actual: textOrNull(actual),
            })),
          };
        }),
      ),
      errors: [
        ...unhandled.map(({ message }) => message),
        ...modules.flatMap((module) => [
          ...module.errors().map(({ message }) => message),
          ...[...module.children.allSuites()].flatMap((suite) =>
            suite.errors().map(({ message }) => message),
          ),
        ]),
      ],
    };
    writeFileSync(output, JSON.stringify(report), { mode: 0o600 });
  }
}
