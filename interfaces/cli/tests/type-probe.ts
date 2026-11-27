import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const probeDirectory = join(packageRoot, 'src', 'integration');

const compilerOptions = (): ts.CompilerOptions => {
  const configPath = join(packageRoot, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  return {
    ...ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath)).options,
    noEmit: true,
  };
};

export const compileErrors = <const Name extends string>(
  header: string,
  probes: Readonly<Record<Name, string>>,
): Readonly<Record<Name, readonly string[]>> => {
  const names = Object.keys(probes) as Name[];
  const paths = new Map(
    names.map((name, index) => [join(probeDirectory, `type-probe-${String(index)}.ts`), name]),
  );
  const sourceOf = (path: string): string | undefined => {
    const name = paths.get(path);
    return name === undefined ? undefined : `${header}\n${probes[name]}\n`;
  };
  const options = compilerOptions();
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const source = sourceOf(fileName);
    return source === undefined
      ? getSourceFile(fileName, languageVersion, onError, shouldCreate)
      : ts.createSourceFile(fileName, source, languageVersion, true);
  };
  host.fileExists = (fileName) => paths.has(fileName) || fileExists(fileName);
  host.readFile = (fileName) => sourceOf(fileName) ?? readFile(fileName);
  const program = ts.createProgram([...paths.keys()], options, host);
  const errors = {} as Record<Name, readonly string[]>;
  for (const [path, name] of paths) {
    errors[name] = ts
      .getPreEmitDiagnostics(program, program.getSourceFile(path))
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  }
  return errors;
};
