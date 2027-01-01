import ts from 'typescript';

const scriptKinds: Readonly<Record<string, ts.ScriptKind>> = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
};

export const scriptExtensions: readonly string[] = Object.keys(scriptKinds);

function scriptKindOf(path: string): ts.ScriptKind | undefined {
  const extension = /\.[cm]?[jt]sx?$/u.exec(path)?.[0];
  return extension === undefined ? undefined : scriptKinds[extension];
}

export function parseScript(path: string, source: string): ts.SourceFile | undefined {
  const scriptKind = scriptKindOf(path);
  return scriptKind === undefined
    ? undefined
    : ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, scriptKind);
}
