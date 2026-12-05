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

export const SECRET_TOKEN_CHARACTER_CLASS = '[A-Za-z0-9_-]';
export const SECRET_TOKEN_PREFIXES = {
  stendarSecret: { source: `${wordStart}${stendarSecretPrefix}`, minimum: 8 },
  telegramBotToken: { source: `${tokenStart}[0-9]{5,16}:`, minimum: 30 },
} as const;

export const PRIVATE_KEY_FENCE = '-----';
export const PRIVATE_KEY_LABEL_CLASS = '[A-Z0-9 ]';
const PRIVATE_KEY_SUFFIX = 'PRIVATE KEY';
const PRIVATE_KEY_OPTIONAL_BLOCK = ' BLOCK';
export const PRIVATE_KEY_SUFFIX_SOURCE = `${PRIVATE_KEY_SUFFIX}(?:${PRIVATE_KEY_OPTIONAL_BLOCK})?`;
export const PRIVATE_KEY_MAX_SUFFIX_WIDTH =
  PRIVATE_KEY_SUFFIX.length + PRIVATE_KEY_OPTIONAL_BLOCK.length;

const privateKeyBoundary = (direction: 'BEGIN' | 'END'): string =>
  `${PRIVATE_KEY_FENCE}${direction} ${PRIVATE_KEY_LABEL_CLASS}*${PRIVATE_KEY_SUFFIX_SOURCE}${PRIVATE_KEY_FENCE}`;

const tokenSource = ({
  source,
  minimum,
}: {
  readonly source: string;
  readonly minimum: number;
}): string =>
  `${source}${SECRET_TOKEN_CHARACTER_CLASS}{${minimum}}${SECRET_TOKEN_CHARACTER_CLASS}*`;

export const SECRET_FORMS = {
  privateKey: new RegExp(
    String.raw`${privateKeyBoundary('BEGIN')}(?:[\s\S]*?${privateKeyBoundary('END')}|[\s\S]*$)`,
    'i',
  ),
  stendarSecret: new RegExp(tokenSource(SECRET_TOKEN_PREFIXES.stendarSecret), 'i'),
  recoveryCode: new RegExp(`${wordStart}${groupedRecoveryCode}\\b`, 'i'),
  compactRecoveryCode: new RegExp(`${wordStart}${recoveryCodeCharacter}{20}\\b`, 'i'),
  telegramBotToken: new RegExp(tokenSource(SECRET_TOKEN_PREFIXES.telegramBotToken), 'u'),
} as const satisfies Readonly<Record<string, RegExp>>;

export type SecretFormName = keyof typeof SECRET_FORMS;

export const GROUPED_RECOVERY_CODE = new RegExp(`^${groupedRecoveryCode}$`, 'u');
