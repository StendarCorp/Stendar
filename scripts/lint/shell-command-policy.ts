import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import { firstOption, type Node, type NodeOf, type Plugin, type SourceCode } from './plugin-api.ts';
import { calleeName, decodingCall, unwrapped } from './scope-binding.ts';

const helperModule = '@stendar/control/contracts/shell-words';
const helperCalls: ReadonlySet<string> = new Set([
  'posixWord',
  'posixCommand',
  'posixAdvice',
  'powerShellWord',
  'powerShellCommand',
]);

const quoteCharacters: ReadonlySet<string> = new Set(["'", '‘', '’', '‚', '‛']);
const quotePattern = /^(?:'|\\u201[89ab]|\[(?:'|\\u201[89ab]|[‘-‛])+\])$/u;
const quotingCalls: ReadonlySet<string> = new Set(['replace', 'replaceAll']);

const blankPattern = /^(?:\\s|\[ ?\\t ?\]|\[\\t ?\]| |\\t)[+*]?$/u;
const blanks = /^[ \t]+$/u;
const commandName = /command|cmd|script|advi[cs]e/iu;
const commandBinding = /command(?:s|line)?$/iu;
const advisedText = /(?:`|: |\b[Rr]un )(?:sudo )?stendar\b[^`.,;!?\n]*$/u;
const programElement = /^(?:sudo|stendar)(?: |$)/u;

const quotingMessage = `Quote shell words only with posixWord, posixCommand, powerShellWord or powerShellCommand from ${helperModule}. A hand-written quoting rule misses characters that the shell treats as special.`;
const splittingMessage = `Split a command line only with posixWords or powerShellWords from ${helperModule}. Splitting at blanks breaks a quoted word apart and keeps the quotes in it.`;
const concatenationMessage = `Build a command from its words with posixCommand, posixAdvice or powerShellCommand from ${helperModule}, or pass each value through posixWord or powerShellWord. A value placed in a command unquoted splits at a blank and runs any shell syntax it holds.`;

const literalString = (node: Node | null | undefined): string | undefined => {
  const current = unwrapped(node);
  if (current?.type === 'Literal' && typeof current.value === 'string') return current.value;
  if (current?.type === 'TemplateLiteral' && current.expressions.length === 0) {
    return current.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
};

const regexPattern = (node: Node | null | undefined): string | undefined => {
  const current = unwrapped(node);
  return current?.type === 'Literal' && 'regex' in current && current.regex
    ? current.regex.pattern
    : undefined;
};

const holdsQuote = (text: string): boolean =>
  [...text].some((character) => quoteCharacters.has(character));

const quoteOnly = (node: Node | null | undefined): boolean => {
  const text = literalString(node);
  if (text !== undefined) return text.length === 1 && quoteCharacters.has(text);
  const pattern = regexPattern(node);
  return pattern !== undefined && quotePattern.test(pattern);
};

const mayWriteQuote = (node: Node | null | undefined): boolean => {
  const current = unwrapped(node);
  if (current?.type === 'ArrowFunctionExpression' || current?.type === 'FunctionExpression')
    return true;
  if (current?.type === 'TemplateLiteral') {
    return (
      current.expressions.length > 0 ||
      current.quasis.some((quasi) => holdsQuote(quasi.value.cooked ?? ''))
    );
  }
  const text = literalString(current);
  return text !== undefined && holdsQuote(text);
};

const quoteSplitJoined = (node: NodeOf<'CallExpression'>): boolean => {
  const call = memberCall(node);
  if (call?.name !== 'join' || !mayWriteQuote(node.arguments[0])) return false;
  const split = unwrapped(call.receiver);
  if (split?.type !== 'CallExpression') return false;
  return memberCall(split)?.name === 'split' && quoteOnly(split.arguments[0]);
};

const memberCall = (
  node: NodeOf<'CallExpression'>,
): { readonly name: string; readonly receiver: Node } | undefined => {
  const callee = unwrapped(node.callee);
  if (callee?.type !== 'MemberExpression' || callee.computed) return undefined;
  if (callee.property.type !== 'Identifier') return undefined;
  return { name: callee.property.name, receiver: callee.object };
};

const namesInReceiver = (node: Node | null | undefined): readonly string[] => {
  const current = unwrapped(node);
  if (!current) return [];
  if (current.type === 'Identifier') return [current.name];
  if (current.type === 'MemberExpression') {
    const property =
      current.property.type === 'Identifier' && !current.computed
        ? [current.property.name]
        : [literalString(current.property) ?? ''];
    return [...property, ...namesInReceiver(current.object)];
  }
  if (current.type === 'CallExpression') return namesInReceiver(current.callee);
  if (current.type === 'LogicalExpression') {
    return [...namesInReceiver(current.left), ...namesInReceiver(current.right)];
  }
  return [];
};

const blankSeparator = (node: Node | null | undefined): boolean => {
  const text = literalString(node);
  if (text !== undefined) return blanks.test(text);
  const pattern = regexPattern(node);
  return pattern !== undefined && blankPattern.test(pattern);
};

const helperCall = (node: Node | null | undefined, sourceCode: SourceCode): boolean => {
  const current = unwrapped(node);
  if (current?.type !== 'CallExpression') return false;
  const name = calleeName(current.callee, sourceCode);
  return name !== undefined && helperCalls.has(name);
};

const keyName = (node: Node): string | undefined => {
  if (node.type === 'Identifier') return node.name;
  return literalString(node);
};

const functionTypes: ReadonlySet<Node['type']> = new Set([
  'FunctionExpression',
  'FunctionDeclaration',
  'ArrowFunctionExpression',
]);

const functionName = (node: Node): string | undefined => {
  if (node.type === 'FunctionDeclaration') return node.id?.name;
  const parent = node.parent;
  if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
    return parent.id.name;
  }
  if (parent?.type === 'Property') return keyName(parent.key);
  const decoding = decodingCall(node);
  const running = decoding && enclosingFunction(decoding);
  return running && functionName(running);
};

const enclosingFunction = (node: Node): Node | undefined => {
  let current = node.parent;
  while (current && !functionTypes.has(current.type)) current = current.parent;
  return current ?? undefined;
};

const bindingName = (node: Node): string | undefined => {
  let child: Node = node;
  let parent = node.parent;
  let listed = false;
  while (parent) {
    if (parent.type === 'ArrayExpression') listed = true;
    if (
      parent.type === 'ParenthesizedExpression' ||
      parent.type === 'TSAsExpression' ||
      parent.type === 'TSSatisfiesExpression' ||
      parent.type === 'TSNonNullExpression' ||
      parent.type === 'ArrayExpression' ||
      parent.type === 'SpreadElement' ||
      (parent.type === 'ConditionalExpression' && parent.test !== child) ||
      (parent.type === 'LogicalExpression' && parent.right === child)
    ) {
      child = parent;
      parent = parent.parent;
      continue;
    }
    if (parent.type === 'VariableDeclarator' && parent.init === child) {
      return parent.id.type === 'Identifier' ? parent.id.name : undefined;
    }
    if (parent.type === 'Property' && parent.value === child) return keyName(parent.key);
    if (parent.type === 'AssignmentExpression' && parent.right === child) {
      const target = parent.left;
      if (target.type === 'Identifier') return target.name;
      return target.type === 'MemberExpression' && target.property.type === 'Identifier'
        ? target.property.name
        : undefined;
    }
    if (listed) return undefined;
    if (parent.type === 'ArrowFunctionExpression' && parent.body === child) {
      return functionName(parent);
    }
    if (parent.type === 'ReturnStatement') {
      const owner = enclosingFunction(parent);
      return owner === undefined ? undefined : functionName(owner);
    }
    return undefined;
  }
  return undefined;
};

const namedCommand = (node: Node): boolean => {
  const name = bindingName(node);
  return name !== undefined && commandBinding.test(name);
};

const advisedAt = (prefix: string): boolean => advisedText.test(prefix);

const programWords = (elements: readonly (Node | null)[]): boolean =>
  elements.some((element) => programElement.test(literalString(element) ?? ''));

const concatenationParts = (node: Node): readonly Node[] => {
  const current = unwrapped(node);
  if (current?.type === 'BinaryExpression' && current.operator === '+') {
    return [...concatenationParts(current.left), ...concatenationParts(current.right)];
  }
  return current ? [current] : [];
};

const plugin: Plugin = {
  meta: { name: 'shell-command-policy' },
  rules: {
    'one-quoting-helper': {
      meta: {
        type: 'problem',
        schema: [reasonedOwnerSchema],
        messages: { quoting: quotingMessage },
      },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        return {
          CallExpression(node) {
            const call = memberCall(node);
            const replacesQuote =
              call !== undefined &&
              quotingCalls.has(call.name) &&
              quoteOnly(node.arguments[0]) &&
              mayWriteQuote(node.arguments[1]);
            if (replacesQuote || quoteSplitJoined(node)) {
              context.report({ node, messageId: 'quoting' });
            }
          },
        };
      },
    },
    'one-command-splitter': {
      meta: {
        type: 'problem',
        schema: [reasonedOwnerSchema],
        messages: { splitting: splittingMessage },
      },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        return {
          CallExpression(node) {
            const call = memberCall(node);
            if (call?.name !== 'split' || !blankSeparator(node.arguments[0])) return;
            if (namesInReceiver(call.receiver).some((name) => commandName.test(name))) {
              context.report({ node, messageId: 'splitting' });
            }
          },
        };
      },
    },
    'no-command-concatenation': {
      meta: {
        type: 'problem',
        schema: [reasonedOwnerSchema],
        messages: { concatenation: concatenationMessage },
      },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        const report = (node: Node) => context.report({ node, messageId: 'concatenation' });
        return {
          TemplateLiteral(node) {
            if (node.parent?.type === 'TaggedTemplateExpression') return;
            if (node.expressions.length === 0) return;
            const named = namedCommand(node);
            const texts = node.quasis.map((quasi) => quasi.value.cooked ?? '');
            node.expressions.forEach((expression, index) => {
              const inCommand = named || advisedAt(texts.slice(0, index + 1).join('x'));
              if (inCommand && !helperCall(expression, context.sourceCode)) report(expression);
            });
          },
          BinaryExpression(node) {
            if (node.operator !== '+') return;
            const parent = unwrapped(node.parent);
            if (parent?.type === 'BinaryExpression' && parent.operator === '+') return;
            const parts = concatenationParts(node);
            if (!parts.some((part) => literalString(part) !== undefined)) return;
            const named = namedCommand(node);
            let prefix = '';
            for (const part of parts) {
              const text = literalString(part);
              if (
                text === undefined &&
                (named || advisedAt(prefix)) &&
                !helperCall(part, context.sourceCode)
              ) {
                report(part);
              }
              prefix += text ?? 'x';
            }
          },
          CallExpression(node) {
            const call = memberCall(node);
            if (call?.name !== 'join' || literalString(node.arguments[0]) !== ' ') return;
            const words = unwrapped(call.receiver);
            if (words?.type !== 'ArrayExpression') return;
            if (!programWords(words.elements) && !namedCommand(node)) return;
            for (const element of words.elements) {
              if (
                element !== null &&
                literalString(element) === undefined &&
                !helperCall(element, context.sourceCode)
              )
                report(element);
            }
          },
        };
      },
    },
  },
};

export default plugin;
