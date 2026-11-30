import { LOG_ERROR_TAGS } from '../../control/src/resources/log-error-tags.ts';
import type { Node, Plugin } from './plugin-api.ts';
import {
  calleePath,
  globalIdentifier,
  memberName,
  nameOrValue,
  specifierName,
  staticString,
} from './scope-binding.ts';

const annotationWriters: ReadonlySet<unknown> = new Set(['annotateLogs', 'annotateLogsScoped']);
const forwardedErrorTags: ReadonlySet<string> = new Set(LOG_ERROR_TAGS);

const subclassingClass = (node: Node | null | undefined): boolean => {
  for (let current = node?.parent; current; current = current.parent) {
    if (current.type === 'ClassDeclaration' || current.type === 'ClassExpression')
      return current.superClass !== null && current.superClass !== undefined;
  }
  return false;
};

const plugin: Plugin = {
  meta: { name: 'log-annotation-policy' },
  rules: {
    'one-owner': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          owner:
            'Annotate a log with annotateLog from @stendar/control/resources, or a sweep with the sweep log its producer takes from SWEEP_LOGS there. Their LogAnnotations type takes an error only as a LogErrorTag and a sweep only from that producer entry, so the daemon log forwards every annotation a producer writes. Effect annotateLogs here skips that type; a suppression comment is not the fix.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        return {
          MemberExpression(node) {
            if (annotationWriters.has(memberName(node, sourceCode)))
              context.report({ node, messageId: 'owner' });
          },
          ImportSpecifier(node) {
            if (annotationWriters.has(specifierName(node.imported)))
              context.report({ node, messageId: 'owner' });
          },
          Property(node) {
            if (
              node.parent?.type === 'ObjectPattern' &&
              !node.computed &&
              annotationWriters.has(nameOrValue(node.key))
            )
              context.report({ node, messageId: 'owner' });
          },
        };
      },
    },
    'known-error-tag': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          unlisted:
            'The daemon log forwards an error annotation and classifies a logged cause only by a name in LOG_ERROR_TAGS in control/src/resources/log-error-tags.ts, so a failure named {{name}} reaches the log as Unclassified. Add {{name}} to that list; a suppression comment is not the fix.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        const report = (node: Node, name: string | null | undefined): void => {
          if (typeof name === 'string' && !forwardedErrorTags.has(name))
            context.report({ node, messageId: 'unlisted', data: { name } });
        };
        return {
          CallExpression(node) {
            if (calleePath(node.callee)?.split('.').at(-1) === 'TaggedError')
              report(node, staticString(node.arguments[0], sourceCode));
          },
          ClassDeclaration(node) {
            if (globalIdentifier(node.superClass, ['Error'], sourceCode))
              report(node, node.id?.name);
          },
          PropertyDefinition(node) {
            if (!node.computed && nameOrValue(node.key) === 'name' && subclassingClass(node))
              report(node, staticString(node.value, sourceCode));
          },
          AssignmentExpression(node) {
            if (
              node.left.type === 'MemberExpression' &&
              node.left.object.type === 'ThisExpression' &&
              memberName(node.left, sourceCode) === 'name' &&
              subclassingClass(node)
            )
              report(node, staticString(node.right, sourceCode));
          },
        };
      },
    },
  },
};

export default plugin;
