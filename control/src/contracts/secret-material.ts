const credentialPrefix =
  /\bstendar_(?:credential|agent|automation)_[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*\b/;
const pemPrivateKey = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const groupedRecoveryCode = /\b[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){4}\b/i;
const compactRecoveryCode = /\b[0-9A-HJKMNP-TV-Z]{20}\b/i;
const telegramBotToken = /(?<![A-Za-z0-9_-])[0-9]{5,16}:[A-Za-z0-9_-]{30}[A-Za-z0-9_-]*/u;
const credentialIdSource = 'ncr_[0-9a-f]{32}';
const issuanceSecretSuffixSource = '[A-Za-z0-9_-]{43}';

export const CREDENTIAL_SECRET_PREFIX = 'stendar_credential_';
export const CREDENTIAL_ID_PATTERN = new RegExp(`^${credentialIdSource}$`, 'u');
export const ISSUANCE_SECRET_SUFFIX_PATTERN = new RegExp(`^${issuanceSecretSuffixSource}$`, 'u');
export const FORMATTED_CREDENTIAL_SECRET_PATTERN = new RegExp(
  `^${CREDENTIAL_SECRET_PREFIX}(${credentialIdSource})_(${issuanceSecretSuffixSource})$`,
  'u',
);

export const ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE =
  'authority.issuance-secret.single-reveal' as const;

export type SecretMaterialPath = readonly (string | number)[];

interface ScanState {
  readonly seen: Set<object>;
  readonly found: SecretMaterialPath[];
}

const textHasSecret = (value: string, permitRecoveryCodes: boolean): boolean =>
  credentialPrefix.test(value) ||
  pemPrivateKey.test(value) ||
  telegramBotToken.test(value) ||
  (!permitRecoveryCodes && (groupedRecoveryCode.test(value) || compactRecoveryCode.test(value)));

const textHasIssuanceSecretImpurity = (value: string): boolean =>
  pemPrivateKey.test(value) || groupedRecoveryCode.test(value);

const permittedIssuanceSecret = (credentialId: unknown, secret: unknown): secret is string => {
  if (typeof credentialId !== 'string' || typeof secret !== 'string') return false;
  const prefix = `${CREDENTIAL_SECRET_PREFIX}${credentialId}_`;
  if (!secret.startsWith(prefix)) return false;
  return ISSUANCE_SECRET_SUFFIX_PATTERN.test(secret.slice(prefix.length));
};

const scanChildren = (
  value: object,
  path: SecretMaterialPath,
  scan: ScanState,
  permitRecoveryCodes: boolean,
  skipSecret: boolean,
): void => {
  if (Array.isArray(value)) {
    value.forEach((entry: unknown, index) => {
      visit(entry, [...path, index], scan, permitRecoveryCodes && typeof entry === 'string');
    });
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!(skipSecret && key === 'secret')) visit(entry, [...path, key], scan, false);
  }
};

const scanIssuanceReveal = (value: object, path: SecretMaterialPath, scan: ScanState): void => {
  if (!('kind' in value) || value.kind !== 'revealed') {
    scanChildren(value, path, scan, false, false);
    return;
  }
  const secret = 'secret' in value ? value.secret : undefined;
  const credentialId = 'credentialId' in value ? value.credentialId : undefined;
  const permitted =
    permittedIssuanceSecret(credentialId, secret) && !textHasIssuanceSecretImpurity(secret);
  scanChildren(value, path, scan, false, permitted);
};

const visit = (
  value: unknown,
  path: SecretMaterialPath,
  scan: ScanState,
  permitRecoveryCodes: boolean,
  disclosureProfile?: string,
): void => {
  if (typeof value === 'string') {
    if (textHasSecret(value, permitRecoveryCodes)) scan.found.push(path);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  if (scan.seen.has(value)) return;
  scan.seen.add(value);
  if ('kind' in value && value.kind === 'passphrase-material') {
    scan.found.push(path);
    return;
  }
  if (
    !permitRecoveryCodes &&
    'kind' in value &&
    value.kind === 'recovery-codes-replaced' &&
    'codes' in value &&
    Array.isArray(value.codes)
  ) {
    for (const [key, entry] of Object.entries(value)) {
      visit(entry, [...path, key], scan, key === 'codes' && Array.isArray(entry));
    }
    return;
  }
  if (disclosureProfile === ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE && !Array.isArray(value)) {
    scanIssuanceReveal(value, path, scan);
    return;
  }
  scanChildren(value, path, scan, permitRecoveryCodes, false);
};

export const secretMaterialPaths = (
  value: unknown,
  disclosureProfile?: string,
): readonly SecretMaterialPath[] => {
  const scan: ScanState = { seen: new Set(), found: [] };
  visit(value, [], scan, false, disclosureProfile);
  return scan.found;
};

export const containsSecretMaterial = (
  value: unknown,
  seen = new Set<object>(),
  permitRecoveryCodes = false,
  disclosureProfile?: string,
): boolean => {
  const scan: ScanState = { seen, found: [] };
  visit(value, [], scan, permitRecoveryCodes, disclosureProfile);
  return scan.found.length > 0;
};

const MINIMUM_SUBMITTED_SECRET_LENGTH = 8;

export const submittedSecretValues = (
  secretInputFields: readonly string[] | undefined,
  input: unknown,
): readonly string[] => {
  const fields = new Set(secretInputFields);
  return typeof input === 'object' && input !== null
    ? Object.entries(input).flatMap(([field, value]) =>
        fields.has(field) &&
        typeof value === 'string' &&
        value.length >= MINIMUM_SUBMITTED_SECRET_LENGTH
          ? [value]
          : [],
      )
    : [];
};

export const containsSubmittedSecret = (text: string, secrets: readonly string[]): boolean =>
  secrets.some((secret) => text.includes(secret));

export const submittedSecretPaths = (
  value: unknown,
  secrets: readonly string[],
): readonly SecretMaterialPath[] => {
  if (secrets.length === 0) return [];
  const seen = new Set<object>();
  const found: SecretMaterialPath[] = [];
  const echoes = (text: string): boolean => containsSubmittedSecret(text, secrets);
  const walk = (entry: unknown, path: SecretMaterialPath): void => {
    if (typeof entry === 'string') {
      if (echoes(entry)) found.push(path);
      return;
    }
    if (typeof entry !== 'object' || entry === null || seen.has(entry)) return;
    seen.add(entry);
    if (Array.isArray(entry)) {
      entry.forEach((child: unknown, index) => walk(child, [...path, index]));
      return;
    }
    for (const [key, child] of Object.entries(entry)) {
      if (echoes(key)) found.push([...path, key]);
      else walk(child, [...path, key]);
    }
  };
  walk(value, []);
  return found;
};
