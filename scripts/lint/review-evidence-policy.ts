import type { Node, Plugin, SourceCode } from './plugin-api.ts';
import { memberName, nameOrValue, specifierName, staticString } from './scope-binding.ts';

const listings: ReadonlySet<unknown> = new Set(['workflow_runs', 'jobs']);
const decisionHistory = 'review-coverage.yml/runs';

function fieldRead(node: Node, sourceCode: SourceCode): unknown {
  if (node.type === 'MemberExpression') return memberName(node, sourceCode);
  return node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'fieldOf'
    ? staticString(node.arguments[1], sourceCode)
    : undefined;
}

const plugin: Plugin = {
  meta: { name: 'review-evidence-policy' },
  rules: {
    'one-listing-reader': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          owner:
            'Read a GitHub run or job list with completeRows from scripts/ci/review-run.ts, which refuses a list that GitHub counts differently or whose IDs are missing or repeated.',
        },
      },
      create(context) {
        const report = (node: Node) => {
          if (listings.has(fieldRead(node, context.sourceCode)))
            context.report({ node, messageId: 'owner' });
        };
        return { CallExpression: report, MemberExpression: report };
      },
    },
    'one-decision-reader': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          owner:
            'Ask observedRecord or currentRecord from scripts/ci/review-record.ts for the review decision that stands on a pull request.',
        },
      },
      create(context) {
        return {
          Literal(node) {
            if (typeof node.value === 'string' && node.value.includes(decisionHistory))
              context.report({ node, messageId: 'owner' });
          },
          TemplateElement(node) {
            if (node.value.raw.includes(decisionHistory))
              context.report({ node, messageId: 'owner' });
          },
        };
      },
    },
    'one-money-lookup': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          owner:
            'Ask markedOwner from scripts/ci/main-refresh.ts whether a marked module holds a file. It answers for every file type, documents included.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        return {
          MemberExpression(node) {
            if (memberName(node, sourceCode) === 'moneyPath')
              context.report({ node, messageId: 'owner' });
          },
          Property(node) {
            if (node.parent?.type === 'ObjectPattern' && nameOrValue(node.key) === 'moneyPath')
              context.report({ node, messageId: 'owner' });
          },
          ImportSpecifier(node) {
            if (specifierName(node.imported) === 'reviewedModuleTouches')
              context.report({ node, messageId: 'owner' });
          },
        };
      },
    },
  },
};

export default plugin;
