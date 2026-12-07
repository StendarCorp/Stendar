import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Node, Plugin } from './plugin-api.ts';

const controlSource = resolve(import.meta.dirname, '../../control/src');

const dottedIdentifier =
  /^[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)*\.[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)*$/u;

const quotedString = /'([^'\\\n]*)'|"([^"\\\n]*)"/gu;

const typeScriptFiles = (directory: string): readonly string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return typeScriptFiles(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  });

const identifiersIn = (source: string): readonly string[] =>
  Array.from(source.matchAll(quotedString), (match) => match[1] ?? match[2] ?? '').filter((value) =>
    dottedIdentifier.test(value),
  );

let controlIdentifiers: ReadonlySet<string> | undefined;

const definedByControl = (value: unknown): value is string => {
  if (typeof value !== 'string' || !dottedIdentifier.test(value)) return false;
  controlIdentifiers ??= new Set(
    typeScriptFiles(controlSource).flatMap((path) => identifiersIn(readFileSync(path, 'utf8'))),
  );
  return controlIdentifiers.has(value);
};

const plugin: Plugin = {
  meta: { name: 'operation-id-policy' },
  rules: {
    'one-writer': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          repeated:
            "'{{value}}' repeats an identifier that @stendar/control defines, such as an operation ID, so the CLI holds a second copy that can drift from the daemon's. Import control's exported constant for it, and export one from control where none exists yet. A suppression comment is not the fix.",
        },
      },
      create(context) {
        const report = (node: Node, value: unknown) => {
          if (definedByControl(value))
            context.report({ node, messageId: 'repeated', data: { value } });
        };
        return {
          Literal(node) {
            report(node, node.value);
          },
          TemplateLiteral(node) {
            if (node.expressions.length === 0) report(node, node.quasis[0]?.value.cooked);
          },
        };
      },
    },
  },
};

export default plugin;
