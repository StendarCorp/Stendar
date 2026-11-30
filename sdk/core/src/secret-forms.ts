const afterEscape = String.raw`(?<=%[0-9A-Fa-f]{2})|(?<=\\[a-z])`;
const wordStart = String.raw`(?:(?<![A-Za-z0-9_])|${afterEscape})`;
const tokenStart = String.raw`(?:(?<![A-Za-z0-9_-])|${afterEscape}|(?<=bot))`;
const crockfordCharacter = '[0-9A-HJKMNP-TV-Z]';

export const SECRET_FORMS = {
  privateKey:
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)/iu,
  stendarSecret: new RegExp(
    `${wordStart}stendar_(?:credential|agent|automation|mcp)_[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*`,
    'iu',
  ),
  recoveryCode: new RegExp(
    `${wordStart}${crockfordCharacter}{4}(?:-${crockfordCharacter}{4}){4}\\b`,
    'iu',
  ),
  compactRecoveryCode: new RegExp(`${wordStart}${crockfordCharacter}{20}\\b`, 'iu'),
  telegramBotToken: new RegExp(`${tokenStart}[0-9]{5,16}:[A-Za-z0-9_-]{30}[A-Za-z0-9_-]*`, 'u'),
} as const satisfies Readonly<Record<string, RegExp>>;

export type SecretFormName = keyof typeof SECRET_FORMS;
