import { firstOption, type Plugin } from './plugin-api.ts';

const directive =
  /@ts-(?:ignore|expect-error|nocheck)\b|\b(?:eslint|oxlint)-(?:disable|enable)(?:-next-line|-line)?\b|\b(?:prettier|oxfmt|biome)-ignore\b|\bistanbul\s+ignore\b|\bc8\s+ignore\b|\bv8\s+ignore\b|\bgitleaks[:]allow\b/u;

const remedies: Readonly<Record<string, string>> = {
  source:
    'Found a type, lint, formatting or coverage suppression. Remove it and fix what it hid: narrow an unknown value with a parser or type guard instead of a type suppression, change the code so the lint rule passes, let oxfmt format the code, and test the branch that coverage missed. A rule that is wrong for the whole repository changes in .oxlintrc.json in a reviewed change. A suppression is not the fix, with or without a reason or ticket.',
  'runtime-test':
    'Found a type, lint, formatting or coverage suppression in a runtime test. Remove it: pass malformed data as unknown through the public parsing boundary, and prove a negative compile-time contract with a type test or compile-fail fixture. A suppression is not the fix, with or without a reason or ticket.',
};

const plugin: Plugin = {
  meta: { name: 'suppression-policy' },
  rules: {
    'no-suppression': {
      meta: {
        type: 'problem',
        schema: [
          {
            type: 'object',
            properties: { context: { enum: Object.keys(remedies) } },
            additionalProperties: false,
          },
        ],
      },
      create(context) {
        const selected = firstOption(context)?.context ?? 'source';
        const remedy = typeof selected === 'string' ? remedies[selected] : undefined;
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (!directive.test(comment.value)) continue;
              const error = new SyntaxError(
                `${context.filename}:${comment.loc.start.line}: suppression-policy/no-suppression: ${remedy}`,
              );
              error.stack = `${error.name}: ${error.message}`;
              throw error;
            }
          },
        };
      },
    },
  },
};

export default plugin;
