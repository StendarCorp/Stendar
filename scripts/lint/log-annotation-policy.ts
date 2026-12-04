import type { Plugin } from './plugin-api.ts';
import { memberName, nameOrValue, specifierName } from './scope-binding.ts';

const annotationWriters: ReadonlySet<unknown> = new Set(['annotateLogs', 'annotateLogsScoped']);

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
  },
};

export default plugin;
