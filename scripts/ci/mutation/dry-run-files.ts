import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Schema } from 'effect';
import { createVitest } from 'vitest/node';

const root = fileURLToPath(new URL('../../../', import.meta.url));

const reportSchema = Schema.fromJsonString(
  Schema.Struct({
    testFiles: Schema.Record(
      Schema.String,
      Schema.Struct({ tests: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    ),
  }),
);

export const filesMissingFromDryRun = (input: {
  readonly sliceFiles: readonly string[];
  readonly report: string;
  readonly reportRoot: string;
}): readonly string[] => {
  const { testFiles } = Schema.decodeUnknownSync(reportSchema)(input.report);
  const reported = new Set(
    Object.entries(testFiles)
      .filter(([, { tests }]) => tests.length > 0)
      .map(([file]) => resolve(input.reportRoot, file)),
  );
  return input.sliceFiles.filter((file) => !reported.has(file));
};

const sliceTestFiles = async (): Promise<readonly string[]> => {
  const vitest = await createVitest('test', {
    config: 'scripts/ci/mutation/vitest.config.ts',
    root,
    watch: false,
  });
  try {
    const specifications = await vitest.globTestSpecifications();
    return [...new Set(specifications.map((specification) => specification.moduleId))];
  } finally {
    await vitest.close();
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reportPath = process.argv[2];
  if (reportPath === undefined) {
    throw new TypeError('give the path of the mutation.json report the run wrote');
  }
  const missing = filesMissingFromDryRun({
    sliceFiles: await sliceTestFiles(),
    report: readFileSync(reportPath, 'utf8'),
    reportRoot: root,
  });
  if (missing.length > 0) {
    process.stderr.write(
      `::error::The mutation dry run reported no test from ${String(missing.length)} test files of the slice, so their tests killed no mutant. A failing test in the dry run ends it early. Run the slice tests with the mutation setup to find it:\n${missing.map((file) => relative(root, file)).join('\n')}\n`,
    );
    process.exitCode = 1;
  }
}
