import { dirname, join } from 'node:path/posix';
import ts from 'typescript';

interface ChangedTree {
  readonly changed: readonly string[];
  readonly files: readonly string[];
  readonly read: (file: string) => string;
  readonly tests: readonly string[];
}

const setupDirectory = 'scripts/ci/mutation';
const setupEntry = `${setupDirectory}/vitest.config.ts`;
const sliceInventory = `${setupDirectory}/slices.ts`;

const isTest = (file: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file);

const isInside = (directory: string, file: string): boolean => file.startsWith(`${directory}/`);

const isSetup = (file: string): boolean => isInside(setupDirectory, file) && !isTest(file);

const isScript = (file: string): boolean => isInside('scripts', file) && file !== sliceInventory;

const testFolder = /^(?:.+\/)?tests(?=\/)/u;

const isTestCode = (file: string): boolean =>
  testFolder.test(file) || isScript(file) || isTest(file);

const pathsNamedIn = (file: string, source: string): readonly string[] => {
  const paths: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node)
    ) {
      const path = node.text.replace(/^\/+/u, '');
      if (path !== '') paths.push(join(dirname(file), path), join(path));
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
    const ran = new Set(starts);
    for (const file of ran) {
      for (const named of namedBy(file)) {
        reached.add(named);
        if (!isTest(named)) ran.add(named);
      }
    }
    return reached;
  };
  const readsChange = (starts: readonly string[]): boolean => {
    const reached = readFrom(starts);
    return changed.some((file) => reached.has(file));
  };

  const folderOf = (file: string): string | undefined => testFolder.exec(file)?.[0];
  const foldersRead = new Set([...readFrom(tree.tests)].map(folderOf));
  const inFolderRead = changed.filter(
    (file) =>
      present.has(file) &&
      !isTest(file) &&
      testFolder.test(file) &&
      foldersRead.has(folderOf(file)),
  );
  const traced =
    inFolderRead.length > 0
      ? readFrom(tree.files.filter((file) => isTest(file) || isScript(file)))
      : new Set<string>();
  const untraced = inFolderRead.filter((file) => !traced.has(file));
  if (untraced.length > 0) {
    throw new Error(
      `Cannot determine which tests these changed files affect, because no test names them. Write the path of each file, or of its directory, in the test or helper that reads it:\n${untraced.join('\n')}`,
    );
  }

  const setupChanged = tree.changed.some(isSetup) || readsChange([setupEntry]);
  return tree.tests.filter((test) => setupChanged || readsChange([test])).toSorted();
};
