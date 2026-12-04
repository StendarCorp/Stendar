export const STENDAR_SECRET_PREFIXES = {
  credential: 'stendar_credential_',
  agent: 'stendar_agent_',
  automation: 'stendar_automation_',
  mcp: 'stendar_mcp_',
} as const;

export const RECOVERY_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const afterEscape = String.raw`(?<=%[0-9A-Fa-f]{2})|(?<=\\[a-z])`;
const wordStart = String.raw`(?:(?<![A-Za-z0-9_])|${afterEscape})`;
const tokenStart = String.raw`(?:(?<![A-Za-z0-9_-])|${afterEscape}|(?<=bot))`;
const stendarSecretPrefix = `(?:${Object.values(STENDAR_SECRET_PREFIXES).join('|')})`;
const recoveryCodeCharacter = `[${RECOVERY_CODE_ALPHABET}]`;
const groupedRecoveryCode = `${recoveryCodeCharacter}{4}(?:-${recoveryCodeCharacter}{4}){4}`;

export const SECRET_FORMS = {
  privateKey:
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[\s\S]*$)/i,
  stendarSecret: new RegExp(
    `${wordStart}${stendarSecretPrefix}[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*`,
    'i',
  ),
  recoveryCode: new RegExp(`${wordStart}${groupedRecoveryCode}\\b`, 'i'),
  compactRecoveryCode: new RegExp(`${wordStart}${recoveryCodeCharacter}{20}\\b`, 'i'),
  telegramBotToken: new RegExp(`${tokenStart}[0-9]{5,16}:[A-Za-z0-9_-]{30}[A-Za-z0-9_-]*`, 'u'),
} as const satisfies Readonly<Record<string, RegExp>>;

export type SecretFormName = keyof typeof SECRET_FORMS;

export const GROUPED_RECOVERY_CODE = new RegExp(`^${groupedRecoveryCode}$`, 'u');
