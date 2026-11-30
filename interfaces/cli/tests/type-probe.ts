import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const packageRoot = fileURLToPath(new URL('../', import.meta.url));
export const probeDirectory = join(packageRoot, 'src', 'integration');

const packageConfig = (): ts.ParsedCommandLine => {
  const configPath = join(packageRoot, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  return ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
};

export const probeProgram = (input: {
  readonly probes: ReadonlyMap<string, string>;
  readonly withPackageSources: boolean;
}): ts.Program => {
  const parsed = packageConfig();
  const options = { ...parsed.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const source = input.probes.get(fileName);
    return source === undefined
      ? getSourceFile(fileName, languageVersion, onError, shouldCreate)
      : ts.createSourceFile(fileName, source, languageVersion, true);
  };
  host.fileExists = (fileName) => input.probes.has(fileName) || fileExists(fileName);
  host.readFile = (fileName) => input.probes.get(fileName) ?? readFile(fileName);
  const roots = [...(input.withPackageSources ? parsed.fileNames : []), ...input.probes.keys()];
  return ts.createProgram(roots, options, host);
};

export interface CompileDiagnostic {
  readonly code: number;
  readonly message: string;
}

export const compileDiagnostics = <const Name extends string>(
  header: string,
  probes: Readonly<Record<Name, string>>,
): Readonly<Record<Name, readonly CompileDiagnostic[]>> => {
  const names = Object.keys(probes) as Name[];
  const paths = new Map(
    names.map((name, index) => [join(probeDirectory, `type-probe-${String(index)}.ts`), name]),
  );
  const program = probeProgram({
    probes: new Map(
      [...paths].map(([path, name]) => [path, `${header}\n${probes[name]}\n`] as const),
    ),
    withPackageSources: false,
  });
  const diagnostics = {} as Record<Name, readonly CompileDiagnostic[]>;
  for (const [path, name] of paths) {
    diagnostics[name] = ts
      .getPreEmitDiagnostics(program, program.getSourceFile(path))
      .map((diagnostic) => ({
        code: diagnostic.code,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
      }));
  }
  return diagnostics;
};

export const compileErrors = <const Name extends string>(
  header: string,
  probes: Readonly<Record<Name, string>>,
): Readonly<Record<Name, readonly string[]>> => {
  const diagnostics = compileDiagnostics(header, probes);
  const errors = {} as Record<Name, readonly string[]>;
  for (const name of Object.keys(probes) as Name[]) {
    errors[name] = diagnostics[name].map(({ message }) => message);
  }
  return errors;
};
