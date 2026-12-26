import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { javaEnvironment } from './environment.ts';

interface Element {
  readonly name: string;
  readonly text: string;
  readonly children: readonly Element[];
}

const entities: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&apos;': "'",
  '&gt;': '>',
  '&lt;': '<',
  '&quot;': '"',
};

const plain = (text: string) =>
  text.replaceAll(/&[^;&]*;?/gu, (entity) => {
    const character = entities[entity];
    if (character === undefined) throw new Error(`the export holds ${JSON.stringify(entity)}`);
    return character;
  });

function parseExport(source: string): Element {
  const declaration = /^<\?xml [^<>]*\?>\s*/u.exec(source)?.[0] ?? '';
  let at = declaration.length;
  const take = (pattern: RegExp): string => {
    const found = new RegExp(pattern.source, 'uy');
    found.lastIndex = at;
    const [text, inner = ''] = found.exec(source) ?? [];
    if (text === undefined)
      throw new Error(`the export can't be read at ${JSON.stringify(source.slice(at, at + 40))}`);
    at += text.length;
    return inner;
  };
  const element = (): Element => {
    const name = take(/<([A-Za-z]\w*)(?=\/?>)/u);
    if (take(/(\/?)>/u) === '/') return { name, text: '', children: [] };
    const text = plain(take(/([^<>]*)/u));
    const children: Element[] = [];
    while (!source.startsWith('</', at)) {
      children.push(element());
      take(/(\s*)/u);
    }
    if (children.length > 0 && text.trim() !== '')
      throw new Error(`the export mixes text into ${name}`);
    if (take(/<\/([A-Za-z]\w*)>/u) !== name) throw new Error(`the export doesn't close ${name}`);
    return { name, text, children };
  };
  const root = element();
  take(/(\s*)$/u);
  return root;
}

const childrenOf = (parent: Element, name: string) =>
  parent.children.filter((child) => child.name === name);

function textOf(parent: Element, name: string): string {
  const [child, ...more] = childrenOf(parent, name);
  if (child === undefined || more.length > 0)
    throw new Error(`the export gives ${parent.name} no single ${name}`);
  return child.text;
}

export interface Declarations {
  readonly constants: ReadonlySet<string>;
  readonly operators: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
}

const constantKind = '2';

export function declarationsIn(source: string, module: string): Declarations {
  const root = parseExport(source);
  if (textOf(root, 'RootModule') !== module) throw new Error(`the export isn't about ${module}`);
  const nodes = new Map(
    childrenOf(root, 'context').flatMap((context) =>
      childrenOf(context, 'entry').flatMap((entry) => {
        const held = entry.children.filter(({ name }) => name !== 'UID');
        if (held.length !== 1) throw new Error('the export holds an odd entry');
        const id = textOf(entry, 'UID');
        return held.map((node) => [id, node] as const);
      }),
    ),
  );
  const [own, another] = [...nodes.values()].flatMap((node) =>
    node.name === 'ModuleNode' && textOf(node, 'uniquename') === module ? [node] : [],
  );
  if (own === undefined || another !== undefined)
    throw new Error(`the export holds no single module ${module}`);
  const listed = own.children
    .filter(({ name }) => name === 'OpDeclNodeRef' || name === 'UserDefinedOpKindRef')
    .map((reference) => {
      const node = nodes.get(textOf(reference, 'UID'));
      if (node === undefined) throw new Error('the export refers to nothing');
      return node;
    });
  const nameOf = (node: Element) => textOf(node, 'uniquename');
  return {
    constants: new Set(
      listed
        .filter((node) => node.name === 'OpDeclNode' && textOf(node, 'kind') === constantKind)
        .map(nameOf),
    ),
    operators: new Set(
      listed
        .filter((node) => node.name === 'UserDefinedOpKind' && textOf(node, 'arity') === '0')
        .map(nameOf),
    ),
    names: new Set(listed.map(nameOf)),
  };
}

const outputOf = (
  directory: string,
  program: string,
  args: readonly string[],
  env: Record<string, string>,
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      { cwd: directory, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (error === null) resolve(stdout);
        else reject(error);
      },
    );
  });

export async function declarationsOf(
  jar: string,
  module: string,
  sources: Readonly<Record<string, string>>,
): Promise<Declarations> {
  const scratch = await mkdtemp(join(tmpdir(), 'stendar-declarations-'));
  const directory = join(scratch, 'model');
  const modules = join(scratch, 'modules');
  try {
    await mkdir(directory);
    await mkdir(modules);
    for (const [name, source] of Object.entries(sources))
      await writeFile(join(directory, `${name}.tla`), source);
    const stdout = await outputOf(
      directory,
      'java',
      [
        '-XX:TieredStopAtLevel=1',
        '-XX:+UseSerialGC',
        `-Djava.io.tmpdir=${modules}`,
        '-cp',
        jar,
        'tla2sany.xml.XMLExporter',
        '-o',
        `${module}.tla`,
      ],
      javaEnvironment(),
    );
    return declarationsIn(stdout, module);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
