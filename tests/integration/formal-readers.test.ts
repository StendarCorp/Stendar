import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { declarationsIn, declarationsOf } from '../../formal/declarations.ts';
import { parseSetting } from '../../formal/settings.ts';
import { cachedJar } from '../../formal/tools.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';

const root = resolve(import.meta.dirname, '..', '..');
const locateWith = (env: NodeJS.ProcessEnv, cwd?: string) =>
  spawnSync(process.execPath, [join(root, 'formal/tools.ts')], {
    cwd,
    encoding: 'utf8',
    env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, ...env },
  });
const locate = (jar: string) => locateWith({ STENDAR_TLA2TOOLS_JAR: jar });
const cached = 'stendar/tla2tools-1.7.4.jar';

describe('the tool that reads and checks the models', () => {
  it('is the local copy a caller names, and says whether that copy is missing or unreadable', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'stendar-tool-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const jar = await cachedJar();
    expect(locate(jar).stdout).toBe(jar);
    expect(locate(join(directory, 'none.jar')).stderr).toContain(
      'STENDAR_TLA2TOOLS_JAR names a missing file',
    );
    const unreadable = locate(directory);
    expect(unreadable.stderr).toContain('EISDIR');
    expect(unreadable.status).not.toBe(0);
  });
});

describe('the folder that a caller names for the tool', () => {
  it.each([
    ['a relative copy', { STENDAR_TLA2TOOLS_JAR: `held/${cached}` }, 'held'],
    ['a relative cache', { XDG_CACHE_HOME: 'held' }, 'held'],
    ['an empty cache setting', { XDG_CACHE_HOME: '' }, '.cache'],
    ['an empty copy setting', { STENDAR_TLA2TOOLS_JAR: '' }, '.cache'],
  ])('is the one it means there, for %s', async (_name, env, folder) => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'stendar-tool-')));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const copy = join(directory, folder, cached);
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(await cachedJar(), copy);
    const { stdout, stderr } = locateWith({ HOME: directory, ...env }, directory);
    expect(stdout, stderr).toBe(copy);
  });
});

describe('the reader of model settings', () => {
  it('reads every constant and every named rule, whatever the layout', () => {
    const { constants, named } = parseSetting(
      [
        'SPECIFICATION Spec CONSTANTS Small = 1',
        '  Names = {a, "b c", {}}   Quiet = FALSE',
        'INVARIANT TypeOK',
        'INVARIANTS NeverOpen NoQueue CONSTANT Low = -2',
        'SYMMETRY Swaps',
      ].join('\r\n'),
    );
    expect(Object.fromEntries(constants)).toEqual({
      Small: '1',
      Names: '{a, "b c", {}}',
      Quiet: 'FALSE',
      Low: '-2',
    });
    expect(Object.fromEntries(named)).toEqual({
      SPECIFICATION: ['Spec'],
      INVARIANT: ['TypeOK', 'NeverOpen', 'NoQueue'],
      SYMMETRY: ['Swaps'],
    });
  });

  it.each(['INVARIANT Safe', 'PROPERTY Ends'])('accepts %j as the only rule', (rule) => {
    const { named } = parseSetting(`SPECIFICATION Spec ${rule}`);
    expect([...named].map(([kind, [name]]) => `${kind} ${name}`)).toEqual([
      'SPECIFICATION Spec',
      rule,
    ]);
  });

  it.each([
    ['', 'is empty'],
    [' \n', 'is empty'],
    ['Spec', 'holds "Spec" where a heading belongs'],
    ['INVARIANT', 'names nothing under INVARIANT'],
    ['INVARIANT CONSTANT Small = 1', 'names nothing under INVARIANT'],
    ['INVARIANT TRUE', 'names nothing under INVARIANT'],
    ['CONSTRAINT Short ALIAS Shown', 'holds "ALIAS", which no setting needs'],
    ['CONSTRAINT Short POSTCONDITION Done', 'holds "POSTCONDITION", which no setting needs'],
    ['CHECK_DEADLOCK TRUE', 'holds "CHECK_DEADLOCK", which no setting needs'],
    ['TYPE Ghost', 'holds "TYPE", which no setting needs'],
    ['TYPE_CONSTRAINT Ghost', 'holds "TYPE_CONSTRAINT", which no setting needs'],
    ['CONSTANT Small', 'gives Small no value'],
    ['CONSTANT Small = ', 'gives Small no value'],
    ['CONSTANT Small = INVARIANT TypeOK', 'gives Small no value'],
    ['CONSTANT Small <- Large', 'holds "<", which no setting needs'],
    ['CONSTANT Small = 1 Small = 1', 'gives Small two values'],
    ['CONSTANT Small = 1 CONSTANTS Small = 2', 'gives Small two values'],
    ['CONSTANT Names = {a, b', "gives Names a set that doesn't close"],
    ['CONSTANT Names = {a b}', "gives Names a set that doesn't close"],
    ['CONSTANT Names = {a,}', 'gives Names no value'],
    ['INVARIANT TypeOK INVARIANTS TypeOK', 'names INVARIANT TypeOK twice'],
    ['SPECIFICATION Spec Other', 'names more than one SPECIFICATION'],
    ['INVARIANT TypeOK \\* INVARIANT NeverOpen', 'holds "\\\\", which no setting needs'],
    ['INVARIANT TypeOK (* NeverOpen *)', 'holds "(", which no setting needs'],
    ['INVARIANT Type\u200bOK', 'holds "\u200b", which no setting needs'],
    ['CONSTANT Small = 1x', 'holds "1", which no setting needs'],
    ['SPECIFICATION Spec', 'names neither an INVARIANT nor a PROPERTY'],
    [
      'SPECIFICATION Spec CONSTANT Small = 1 CONSTRAINT Short',
      'names neither an INVARIANT nor a PROPERTY',
    ],
  ])('refuses %j', (source, refusal) => {
    expect(() => parseSetting(source)).toThrow(refusal);
  });
});

describe('the reader of what a model declares', { timeout: 60_000 }, () => {
  const module = (name: string, ...lines: readonly string[]) =>
    [`---- MODULE ${name} ----`, ...lines, '====', ''].join('\n');
  const declared = async (name: string, sources: Readonly<Record<string, string>>) => {
    const { constants, operators, names } = await declarationsOf(await cachedJar(), name, sources);
    return {
      constants: [...constants].toSorted(),
      operators: [...operators].toSorted(),
      names: [...names].toSorted(),
    };
  };

  it('lists the constants a setting has to give, the operators it can name, and every other name', async () => {
    const found = await declared('Gate', {
      Gate: module(
        'Gate',
        'EXTENDS Naturals',
        'CONSTANTS Cars, Weight(_)',
        'VARIABLE x',
        'LOCAL Hidden == x',
        'NeverOpen == x < Cars',
        'Below(n) == x < n',
      ),
    });
    expect(found.constants).toEqual(['Cars', 'Weight']);
    const own = new Set(['Cars', 'Weight', 'x', 'Hidden', 'NeverOpen', 'Below']);
    expect(found.operators.filter((name) => own.has(name))).toEqual(['Hidden', 'NeverOpen']);
    expect(found.names.filter((name) => own.has(name))).toHaveLength(own.size);
  });

  it('counts a constant of an extended module, and leaves out one that an instance has filled', async () => {
    const found = await declared('Gate', {
      Lanes: module('Lanes', 'CONSTANT Width', 'Room == Width'),
      Gate: module(
        'Gate',
        'EXTENDS Lanes',
        '---- MODULE Inner ----',
        'CONSTANT Depth',
        'Deep == Depth',
        '====',
        'Shallow == INSTANCE Inner WITH Depth <- 1',
      ),
    });
    expect(found.constants).toEqual(['Width']);
    expect(found.names).not.toContain('Depth');
  });

  it('is not misled by markup in a comment, a text or the note above a constant', async () => {
    const markup = '</uniquename><OpDeclNode><uniquename>Ghosts</uniquename><kind>2</kind>';
    const found = await declared('Gate', {
      Gate: module(
        'Gate',
        `(* ${markup} & <![CDATA[ ]]> --> *)`,
        `CONSTANT Cars \\* ${markup}`,
        `Text == "${markup} &amp; <!--"`,
      ),
    });
    expect(found).toEqual({ constants: ['Cars'], operators: ['Text'], names: ['Cars', 'Text'] });
  });

  it('refuses a model that does not parse', async () => {
    await expect(declared('Gate', { Gate: module('Gate', 'Open ==') })).rejects.toThrow(
      'Command failed',
    );
  });

  const root = (inside: string, name = 'Gate') =>
    `<modules><RootModule>${name}</RootModule><context>${inside}</context></modules>`;
  const gate = '<entry><UID>1</UID><ModuleNode><uniquename>Gate</uniquename></ModuleNode></entry>';
  const dangling = gate.replace(
    '</ModuleNode>',
    '<OpDeclNodeRef><UID>9</UID></OpDeclNodeRef></ModuleNode>',
  );
  it.each([
    [root(gate, 'Other'), "the export isn't about Gate"],
    [root(''), 'the export holds no single module Gate'],
    [root(gate + gate.replace('>1<', '>2<')), 'the export holds no single module Gate'],
    [root(dangling), 'the export refers to nothing'],
    [root(gate.replace('</entry>', '<Other/></entry>')), 'the export holds an odd entry'],
    [`${root(gate)}<more/>`, "the export can't be read at"],
    [root(gate).slice(0, -4), "the export can't be read at"],
    [root(gate).replace('<context>', '<context kind="2">'), "the export can't be read at"],
    [root(`<!-- ${gate} -->`), "the export can't be read at"],
    [root(gate.replace('Gate', '&#71;ate')), 'the export holds "&#71;"'],
  ])('refuses the export %j', (source, refusal) => {
    expect(() => declarationsIn(source, 'Gate')).toThrow(refusal);
  });
});
