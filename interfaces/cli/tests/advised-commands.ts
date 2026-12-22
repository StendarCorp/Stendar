import { posixWords } from '@stendar/control/contracts/shell-words';
import type { Command } from 'commander';
import ts from 'typescript';

import { markdownCode, sourceLines } from '../../../scripts/security/markdown.ts';

export interface AdvisedText {
  readonly text: string;
  readonly line: number;
  readonly shell?: boolean;
}

export interface AdvisedCommand {
  readonly kind: 'code' | 'cued' | 'bare';
  readonly toRun: boolean;
  readonly written: string;
  readonly words: readonly string[];
}

type ParseResult =
  | { readonly kind: 'runs' }
  | { readonly kind: 'names' }
  | { readonly kind: 'rejected'; readonly code: string };

const hole = '\u0001';
const placeholderPart = /<[^<>]*>|\{[^{}]*\}|\u0001/gu;
const suppliedName = /(?<![A-Za-z0-9_${%])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*(?![A-Za-z0-9_=%])/gu;
const assets: ReadonlySet<string> = new Set(['BTC', 'ETH', 'USD', 'USDC']);
const suppliedNames = (text: string): readonly string[] =>
  (text.match(suppliedName) ?? []).filter((name) => !assets.has(name));
const isPlaceholder = (token: string): boolean =>
  token.search(placeholderPart) !== -1 || suppliedNames(token).length > 0;
const word = /"[^"]*"|'[^']*'|(?:<[^<>]*>|[^\s<])+/gu;
const mention = /(?:(?<=\/\.?bin\/)|(?<![\w@./-]))stendar(?= )/gu;
const commandPrefix = /(?:\$ )?(?:[A-Z_][A-Z0-9_]*=\S* )*(?:sudo(?: -[A-Za-z]+)* )?(?:\S*\/)?$/u;
const codeStart = new RegExp(`\`${commandPrefix.source}`, 'u');
const runCue = /(?:\b[Rr]un:?|\b[Ww]ith:)\s+(?:sudo(?:\s+-[A-Za-z]+)*\s+)?$/u;
const codeRunCue = /(?:\b[Rr]un:?|\b[Ww]ith:|\b[Uu]se)\s+`$/u;
const proseEnd = /[.;,:)](?=\s|$)|[^\S \t\u00a0]|`| \(/u;
const shellEnd = /\s(?:#|\|\|?|&&|>|2>)|;/u;

const lineOf = (source: ts.SourceFile, node: ts.Node): number =>
  source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

const literalText = (node: ts.Node): string | undefined => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return `${node.head.text}${node.templateSpans.map((span) => `${hole}${span.literal.text}`).join('')}`;
  }
  return undefined;
};

const unparenthesized = (expression: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(expression) ? unparenthesized(expression.expression) : expression;

const arrayPieces = (elements: readonly ts.Expression[]): readonly string[] =>
  elements.flatMap((element) => {
    const text = literalText(element);
    if (text !== undefined) return [text];
    if (!ts.isSpreadElement(element)) return [hole];
    const spread = unparenthesized(element.expression);
    const branches = ts.isConditionalExpression(spread)
      ? [spread.whenTrue, spread.whenFalse]
      : [spread];
    return branches.flatMap((branch) =>
      ts.isArrayLiteralExpression(branch) ? arrayPieces(branch.elements) : [hole],
    );
  });

const joinedText = (node: ts.Node): string | undefined => {
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'join' &&
    ts.isArrayLiteralExpression(node.expression.expression) &&
    node.arguments.length === 1 &&
    node.arguments[0] !== undefined &&
    literalText(node.arguments[0]) === ' '
  ) {
    return arrayPieces(node.expression.expression.elements).join(' ');
  }
  return undefined;
};

const isConcatenation = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

const outside = (node: ts.Node): ts.Node =>
  ts.isParenthesizedExpression(node.parent) ? outside(node.parent) : node.parent;

const concatenatedText = (node: ts.Node): string | undefined => {
  if (!isConcatenation(node) || isConcatenation(outside(node))) return undefined;
  const pieces = (part: ts.Expression): readonly string[] => {
    const bare = unparenthesized(part);
    return isConcatenation(bare)
      ? [...pieces(bare.left), ...pieces(bare.right)]
      : [literalText(bare) ?? hole];
  };
  return pieces(node).join('');
};

export const sourceTexts = (path: string, content: string): readonly AdvisedText[] => {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
  const texts: AdvisedText[] = [];
  const visit = (node: ts.Node): void => {
    const text = literalText(node) ?? joinedText(node) ?? concatenatedText(node);
    if (text !== undefined) texts.push({ text, line: lineOf(source, node) });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return texts;
};

const shellLine = ({ text, line }: AdvisedText): AdvisedText => ({
  text: `\`${text.replaceAll('`', '')}\``,
  line,
  shell: true,
});

export const documentTexts = (document: string): readonly AdvisedText[] => {
  const blocks = markdownCode(document).filter((code) => code.block === true);
  const blockLines = new Set(
    blocks.flatMap(({ line, lines }) => lines.map((_, index) => line + index)),
  );
  const prose = sourceLines(document).flatMap((text, index) =>
    blockLines.has(index + 1) ? [] : [{ text, line: index + 1 }],
  );
  const shell = blocks.flatMap(({ line: first, lines }) => {
    const texts: AdvisedText[] = [];
    let pending: AdvisedText | undefined;
    lines.forEach((text, index) => {
      const joined = pending === undefined ? text.trim() : `${pending.text} ${text.trim()}`;
      const line = pending?.line ?? first + index;
      if (joined.endsWith('\\')) {
        pending = { text: joined.slice(0, -1).trimEnd(), line };
        return;
      }
      pending = undefined;
      texts.push(shellLine({ text: joined, line }));
    });
    if (pending !== undefined) texts.push(shellLine(pending));
    return texts;
  });
  return [...prose, ...shell].sort((left, right) => left.line - right.line);
};

const redirection = /<[A-Za-z][^<>]*>/u;
const flagRedirection = /--[a-z][a-z-]*[ =]<[A-Za-z][^<>]*>/gu;
const flagDeclaration = /^(?:-[A-Za-z], )?--[a-z][a-z-]*[ =]<[^<>]+>$/u;
const redirectionProblem = (written: string): string =>
  `${written} marks a value to supply with < and >, which a shell reads as redirections`;

export const flagTextProblems = (text: string): readonly string[] =>
  flagDeclaration.test(text) ? [] : (text.match(flagRedirection) ?? []).map(redirectionProblem);

const shellLanguage = /^(?:(?:ba|z)?sh|shell)$/u;
const otherProgram = /^(?:sudo|git|ssh|ssh-keygen|claude|codex|systemctl|wsl\.exe) /u;
const stendarProgram = /(?:(?<=\/\.?bin\/)|(?<![\w@./-]))stendar(?:-mcp-(?:stdio|http))? /u;
const pipedChoice = /^(?:[^'"]|'[^']*'|"[^"]*")*?[^\s|]\|[^\s|]/u;
const syntaxLabel = /(?:^|\s)Syntax:$/u;

const statements = (lines: readonly string[]): readonly string[] => {
  const joined: string[] = [];
  let continued = '';
  for (const line of lines) {
    const statement = `${continued}${line.trim()}`;
    continued = statement.endsWith('\\') ? statement.slice(0, -1) : '';
    if (continued === '') joined.push(statement);
  }
  if (continued !== '') joined.push(continued);
  return joined.filter((line) => line !== '' && !line.startsWith('#'));
};

export interface SyntaxProblem {
  readonly line: number;
  readonly problem: string;
}

export const syntaxProblems = (document: string): readonly SyntaxProblem[] => {
  const written = sourceLines(document);
  const code = markdownCode(document);
  const spans = code
    .filter(({ block, lines }) => block !== true && otherProgram.test(lines[0] ?? ''))
    .flatMap(({ line, lines }) =>
      lines
        .filter((text) => redirection.test(text))
        .map((text) => ({
          line,
          problem: redirectionProblem(text),
        })),
    );
  const blocks = code
    .filter(({ language }) => shellLanguage.test(language ?? ''))
    .flatMap(({ line, lines }) => {
      const label = written
        .slice(0, line - 2)
        .findLast((text) => text.trim() !== '')
        ?.trim();
      const labelled = syntaxLabel.test(label ?? '');
      return statements(lines).flatMap((statement): readonly SyntaxProblem[] => {
        if (redirection.test(statement)) return [{ line, problem: redirectionProblem(statement) }];
        if (pipedChoice.test(statement)) {
          return [
            {
              line,
              problem: `${statement} separates choices with |, which a shell reads as a pipe`,
            },
          ];
        }
        const names = stendarProgram.test(statement) ? suppliedNames(statement) : [];
        if (labelled === names.length > 0) return [];
        return [
          {
            line,
            problem: labelled
              ? `${statement} runs as written, so it belongs outside the block labelled Syntax:`
              : `${statement} leaves ${names.join(', ')} to supply, so its block needs the label Syntax:`,
          },
        ];
      });
    });
  return [...spans, ...blocks];
};

const kindOf = (before: string): AdvisedCommand['kind'] => {
  if (codeStart.test(before)) return 'code';
  return runCue.test(before) ? 'cued' : 'bare';
};

const toRunAfter = (before: string, kind: AdvisedCommand['kind'], shell: boolean): boolean => {
  if (kind === 'cued') return true;
  if (kind === 'bare') return false;
  return shell || codeRunCue.test(before.replace(commandPrefix, ''));
};

export const advisedCommands = (text: string, shell = false): readonly AdvisedCommand[] =>
  [...text.matchAll(mention)].map((match) => {
    const before = text.slice(0, match.index);
    const kind = kindOf(before);
    const after = text.slice(match.index + 'stendar '.length);
    const command =
      kind === 'code' ? (after.split('`')[0] ?? '').split(shellEnd)[0] : after.split(proseEnd)[0];
    const words = (command ?? '')
      .match(word)
      ?.map((token) =>
        (kind === 'code' ? token : token.replace(/[.,;:)*]+$/u, '')).replace(/^\[|\]$/gu, ''),
      )
      .filter((token) => token !== '');
    return {
      kind,
      toRun: toRunAfter(before, kind, shell),
      written: `stendar ${command ?? ''}`.trimEnd(),
      words: words ?? [],
    };
  });

class ParsedBeforeAction extends Error {}

const nameOnlyCodes = new Set([
  'commander.helpDisplayed',
  'commander.version',
  'commander.missingArgument',
  'commander.missingMandatoryOptionValue',
]);

const refusedBeforeParsing = 'refused before the parser ran';

const unquoted = (token: string): string => token.replace(/^(["'])(.*)\1$/u, '$2');

const commanderCode = (cause: unknown): string =>
  typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : String(cause);

const silenced = (command: Command): Command => {
  command.exitOverride();
  command.configureOutput({ writeOut: () => undefined, writeErr: () => undefined });
  for (const child of command.commands) silenced(child);
  return command;
};

const parseWith = async (
  createCli: () => Command,
  words: readonly string[],
): Promise<ParseResult> => {
  const program = silenced(createCli());
  program.hook('preAction', () => {
    throw new ParsedBeforeAction('parsed');
  });
  try {
    await program.parseAsync(
      words.map((token) => unquoted(token).replaceAll(placeholderPart, 'value')),
      { from: 'user' },
    );
    return { kind: 'rejected', code: refusedBeforeParsing };
  } catch (cause) {
    if (cause instanceof ParsedBeforeAction) return { kind: 'runs' };
    const code = commanderCode(cause);
    return nameOnlyCodes.has(code) ? { kind: 'names' } : { kind: 'rejected', code };
  }
};

const visibleSubcommands = (command: Command): readonly Command[] =>
  command
    .createHelp()
    .visibleCommands(command)
    .filter((child) => command.commands.includes(child));

const subcommand = (command: Command, token: string): Command | undefined =>
  command.commands.find((child) => child.name() === token || child.aliases().includes(token));

const everyCommand = (command: Command): readonly Command[] => [
  command,
  ...command.commands.flatMap(everyCommand),
];

const isFlag = (token: string): boolean => /^--?[A-Za-z]/u.test(token);

const optionIn = (
  commands: readonly Command[],
  token: string,
): { readonly takesValue: boolean; readonly valueName: string } | undefined => {
  const name = token.split('=')[0] ?? token;
  if (name === '--help' || name === '-h') return { takesValue: false, valueName: '' };
  for (const command of commands) {
    const option = command.options.find(
      (candidate) => candidate.long === name || candidate.short === name,
    );
    if (option !== undefined) {
      return {
        takesValue: option.required && !token.includes('='),
        valueName: valueName(option),
      };
    }
  }
  return undefined;
};

export const commandLine = (words: readonly string[]): string =>
  ['stendar', ...words].join(' ').replaceAll(hole, '<value>');

const pathText = (path: readonly Command[]): string =>
  commandLine(path.slice(1).map((command) => command.name()));

const flagProblems = (
  commands: readonly Command[],
  owner: string,
  words: readonly string[],
): readonly string[] => {
  const problems: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const token = words[index] ?? '';
    if (!isFlag(token)) continue;
    const option = optionIn(commands, token);
    if (option === undefined) problems.push(`${owner} has no option ${token}`);
    else if (option.takesValue) index += 1;
  }
  return problems;
};

const valueName = (option: { readonly flags: string }): string =>
  /[<[]([^\]>]+)[\]>]/u.exec(option.flags)?.[1] ?? '';

const anyTextNames: ReadonlySet<string> = new Set(['file', 'path', 'manifest', 'text']);

const takesAnyText = (command: Command, name: string, flag?: string): boolean =>
  anyTextNames.has(name) ||
  (name === 'name' &&
    flag !== '--credential' &&
    command.parent?.name() !== 'mcp' &&
    command.parent?.parent?.name() !== 'mcp');

const acceptedNameProblems = (
  path: readonly Command[],
  words: readonly string[],
): readonly string[] => {
  const command = path.at(-1);
  if (command === undefined) return [];
  const supplied: { readonly names: readonly string[]; readonly accepted: boolean }[] = [];
  let position = 0;
  for (let index = 0; index < words.length; index += 1) {
    const token = words[index] ?? '';
    const option = isFlag(token) ? optionIn(path, token) : undefined;
    if (isFlag(token) && option?.takesValue !== true) continue;
    if (option !== undefined) index += 1;
    const names = suppliedNames(unquoted(words[index] ?? ''));
    const name = option?.valueName ?? command.registeredArguments[position]?.name() ?? '';
    if (option === undefined) position += 1;
    if (names.length > 0) {
      supplied.push({ names, accepted: takesAnyText(command, name, option && token) });
    }
  }
  return supplied.length > 0 && supplied.every(({ accepted }) => accepted)
    ? [
        `${commandLine([...path.slice(1).map((step) => step.name()), ...words])} would take ${supplied.flatMap(({ names }) => names).join(', ')} as a real value`,
      ]
    : [];
};

const behindPlaceholder = (
  path: readonly Command[],
  advised: AdvisedCommand,
  start: number,
): readonly string[] => {
  let candidates: readonly Command[] = path.at(-1)?.commands ?? [];
  let index = start;
  for (; index < advised.words.length; index += 1) {
    const token = unquoted(advised.words[index] ?? '');
    if (isFlag(token) || isPlaceholder(token)) break;
    const takers = candidates.filter(
      (command) => command.commands.length > 0 || command.registeredArguments.length > 0,
    );
    if (takers.length === 0 || takers.some((command) => command.commands.length === 0)) break;
    const next = takers.flatMap((command) => subcommand(command, token) ?? []);
    if (next.length === 0) {
      if (advised.kind === 'bare') return [];
      const owner = commandLine([...path.slice(1).map((command) => command.name()), hole]);
      return [`${owner} has no command ${token}`];
    }
    candidates = next;
  }
  const owners = [...candidates.flatMap(everyCommand), ...[...path].reverse()];
  return flagProblems(owners, `no ${pathText(path)} command`, advised.words.slice(index));
};

export type AdvisedCommandCheck = (advised: AdvisedCommand) => Promise<readonly string[]>;

export const advisedCommandChecker = (createCli: () => Command): AdvisedCommandCheck => {
  const program = createCli();
  const check: AdvisedCommandCheck = async (advised) => {
    if (advised.kind !== 'bare' && advised.words[0] === 'help') {
      return check({ ...advised, words: advised.words.slice(1) });
    }
    if (advised.words.some((token) => redirection.test(token))) {
      return [redirectionProblem(commandLine(advised.words))];
    }
    const path: Command[] = [program];
    const problems: string[] = [];
    let index = 0;
    for (; index < advised.words.length; index += 1) {
      const token = unquoted(advised.words[index] ?? '');
      const current = path.at(-1) ?? program;
      if (current.commands.length === 0 || isFlag(token)) break;
      if (isPlaceholder(token)) {
        return [...problems, ...behindPlaceholder(path, advised, index + 1)];
      }
      const child = subcommand(current, token);
      if (child === undefined) {
        if (advised.kind === 'bare') return problems;
        const runsAlone =
          path.length > 1 &&
          (
            await parseWith(
              createCli,
              path.slice(1).map((command) => command.name()),
            )
          ).kind === 'runs';
        if (!runsAlone) problems.push(`${pathText(path)} has no command ${token}`);
        break;
      }
      path.push(child);
      const retired =
        !visibleSubcommands(current).includes(child) ||
        (child.commands.length > 0 && visibleSubcommands(child).length === 0);
      if (retired && advised.toRun) problems.push(`${pathText(path)} is retired`);
    }
    problems.push(...flagProblems([...path].reverse(), pathText(path), advised.words.slice(index)));
    if (advised.kind !== 'bare') {
      problems.push(...acceptedNameProblems(path, advised.words.slice(index)));
    }
    if (advised.kind === 'code' && advised.toRun && problems.length === 0) {
      const result = await parseWith(createCli, advised.words);
      if (result.kind === 'rejected') {
        problems.push(`${commandLine(advised.words)} does not parse: ${result.code}`);
      }
    }
    return problems;
  };
  return check;
};

export const adviceWords = (line: string | undefined): string[] => {
  if (line === undefined) return [];
  const split = posixWords(line);
  if (split.kind !== 'words') throw new Error(`the advice ${line} is not a simple command line`);
  return [...split.words];
};
