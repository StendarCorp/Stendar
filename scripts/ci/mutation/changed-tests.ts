import { dirname, join } from 'node:path/posix';
import ts from 'typescript';

interface ChangedTree {
  readonly changed: readonly string[];
  readonly files: readonly string[];
  readonly read: (file: string) => string;
  readonly sliceTests: readonly string[];
}

const setupDirectory = 'scripts/ci/mutation';
const setupEntry = `${setupDirectory}/vitest.config.ts`;
const sliceInventory = `${setupDirectory}/slices.ts`;

const isTest = (file: string): boolean => file.endsWith('.test.ts');

const isInside = (directory: string, file: string): boolean => file.startsWith(`${directory}/`);

const isSetup = (file: string): boolean => isInside(setupDirectory, file) && !isTest(file);

const isTestCode = (file: string): boolean =>
  dirname(file).split('/').includes('tests') || (isSetup(file) && file !== sliceInventory);

const pathsNamedIn = (file: string, source: string): readonly string[] => {
  const paths: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && node.text !== '') {
      paths.push(join(dirname(file), node.text), join(node.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return paths.map((path) => path.replace(/\/$/u, ''));
};

const testCodeByPath = (files: Iterable<string>): ReadonlyMap<string, readonly string[]> => {
  const byPath = new Map<string, string[]>();
  for (const file of new Set(files)) {
    for (let path = file; isTestCode(`${path}/file`) || path === file; path = dirname(path)) {
      byPath.set(path, [...(byPath.get(path) ?? []), file]);
    }
  }
  return byPath;
};

const testCodeNamedBy = ({ changed, files, read }: ChangedTree) => {
  const present = new Set(files);
  const testCode = testCodeByPath([...files, ...changed].filter(isTestCode));
  const known = new Map<string, readonly string[]>();
  const filesAt = (path: string, reader: string): readonly string[] =>
    isInside(path, reader)
      ? []
      : [path, path.replace(/\.([cm]?)js$/u, '.$1ts')].flatMap((name) => testCode.get(name) ?? []);
  return (reader: string): readonly string[] => {
    const named =
      known.get(reader) ??
      (present.has(reader) && /\.[cm]?[jt]sx?$/u.test(reader)
        ? pathsNamedIn(reader, read(reader)).flatMap((path) => filesAt(path, reader))
        : []);
    known.set(reader, named);
    return named;
  };
};

export const testsAffectedBy = (tree: ChangedTree): readonly string[] => {
  const present = new Set(tree.files);
  const changed = tree.changed.filter(isTestCode);
  const namedBy = testCodeNamedBy(tree);
  const readFrom = (starts: readonly string[]): ReadonlySet<string> => {
    const reached = new Set(starts);
    for (const file of reached) for (const named of namedBy(file)) reached.add(named);
    return reached;
  };
  const readsChange = (starts: readonly string[]): boolean => {
    const reached = readFrom(starts);
    return changed.some((file) => reached.has(file));
  };

  const testDirectories = [...new Set(tree.sliceTests.map((file) => dirname(file)))];
  const besideSliceTests = (file: string): boolean =>
    testDirectories.some((directory) => isInside(directory, file));
  const traced = readFrom(tree.files.filter((file) => isTest(file) && besideSliceTests(file)));
  const untraced = changed.filter(
    (file) => present.has(file) && besideSliceTests(file) && !traced.has(file),
  );
  if (untraced.length > 0) {
    throw new Error(
      `Cannot determine which tests these changed files affect, because no test names them. Write the path of each file, or of its directory, in the test or helper that reads it:\n${untraced.join('\n')}`,
    );
  }

  const setupChanged = tree.changed.some(isSetup) || readsChange([setupEntry]);
  return tree.sliceTests.filter((test) => setupChanged || readsChange([test])).toSorted();
};
