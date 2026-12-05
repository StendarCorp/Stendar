import type { SecretFormName } from '../../sdk/core/src/secret-forms.ts';
import type { Node, NodeOf, Plugin } from './plugin-api.ts';

const recoveryCodeAlphabet = /A-HJKMNP-TV-Z|GHJKMNPQRSTVWXYZ/iu;

const secretFormMarkers = {
  privateKey: /PRIVATE KEY/u,
  stendarSecret: /stendar_(?:\(\?:)?(?:credential|agent|automation|mcp)[_|]/iu,
  recoveryCode: recoveryCodeAlphabet,
  compactRecoveryCode: recoveryCodeAlphabet,
  telegramBotToken:
    /(?:\[0-9\]|\\d)(?:\{\d+(?:,\d*)?\}|[+*])?:(?:\[[^\]]*(?:A-Z|a-z|\\w)[^\]]*\]|\\w)\{\d/u,
} as const satisfies Readonly<Record<SecretFormName, RegExp>>;

const markedForms = Object.entries(secretFormMarkers);

function literalText(node: NodeOf<'Literal'>): string | undefined {
  if ('regex' in node && node.regex !== undefined && node.regex !== null) return node.regex.pattern;
  return typeof node.value === 'string' ? node.value : undefined;
}

function templateText(node: NodeOf<'TemplateLiteral'>): string {
  const raw = node.parent?.type === 'TaggedTemplateExpression';
  return node.quasis
    .map((quasi) => (raw ? quasi.value.raw : (quasi.value.cooked ?? quasi.value.raw)))
    .join('0');
}

const plugin: Plugin = {
  meta: { name: 'secret-form-policy' },
  rules: {
    'one-owner': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          copy: 'Found the {{form}} secret form outside its table in sdk/core/src/secret-form-registry.ts. The log redactor and the disclosure scan read every secret form, Stendar secret prefix and the recovery code alphabet from SECRET_FORMS, STENDAR_SECRET_PREFIXES and RECOVERY_CODE_ALPHABET in @stendar/core/secret-forms, so a copy here can drift from what they catch. Import it from @stendar/core/secret-forms, or add the form to that table, instead; a suppression comment is not the fix.',
        },
      },
      create(context) {
        const check = (node: Node, text: string | undefined): void => {
          if (text === undefined) return;
          const form = markedForms.find(([, marker]) => marker.test(text))?.[0];
          if (form !== undefined) context.report({ node, messageId: 'copy', data: { form } });
        };
        return {
          Literal(node) {
            check(node, literalText(node));
          },
          TemplateLiteral(node) {
            check(node, templateText(node));
          },
        };
      },
    },
  },
};

export default plugin;
