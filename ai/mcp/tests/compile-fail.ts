import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const compileFailures = (fixture: string) => {
  const config = ts.getParsedCommandLineOfConfigFile(
    fileURLToPath(new URL(`./fixtures/${fixture}/tsconfig.json`, import.meta.url)),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    },
  );
  if (config === undefined) throw new Error('Could not read the compile-fail fixture project');
  const program = ts.createProgram(config.fileNames, config.options);
  return [...config.errors, ...ts.getPreEmitDiagnostics(program)].map((diagnostic) => ({
    code: diagnostic.code,
    file: basename(diagnostic.file?.fileName ?? ''),
  }));
};
