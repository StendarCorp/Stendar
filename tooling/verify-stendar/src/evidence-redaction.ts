import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRET_FORMS, type SecretFormName } from '@stendar/core/secret-forms';

const replacement = '[redacted]';
const unregisteredEvidenceForms = [
  'privateKey',
  'stendarSecret',
] as const satisfies readonly SecretFormName[];

export function forbiddenEvidenceMaterial(
  text: string,
): (typeof unregisteredEvidenceForms)[number] | undefined {
  return unregisteredEvidenceForms.find((form) => SECRET_FORMS[form].test(text));
}

export const secretFragmentBytes = 16;

export function rememberExactSecrets(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((value) => value.length >= secretFragmentBytes))];
}

export function holdsSecretFragment(text: string, secrets: readonly string[]): boolean {
  for (const secret of secrets) {
    const last = secret.length - secretFragmentBytes;
    for (let start = 0; start <= last; start += 1) {
      if (text.includes(secret.slice(start, start + secretFragmentBytes))) return true;
    }
  }
  return false;
}

export function redactText(text: string, secrets: readonly string[]): string {
  let next = text;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    next = next.split(secret).join(replacement);
  }
  return next;
}

function evidenceFiles(evidenceRoot: string): string[] {
  return readdirSync(evidenceRoot).flatMap((name) => {
    const path = join(evidenceRoot, name);
    return statSync(path).isFile() ? [path] : [];
  });
}

export function redactEvidenceTree(evidenceRoot: string, secrets: readonly string[]): boolean {
  let changed = false;
  for (const path of evidenceFiles(evidenceRoot)) {
    const original = readFileSync(path);
    const text = original.toString('utf8');
    const redacted = redactText(text, secrets);
    if (redacted !== text) {
      writeFileSync(path, redacted, { mode: 0o600 });
      changed = true;
    }
  }
  return changed;
}

export function evidenceContainsSecret(evidenceRoot: string, secrets: readonly string[]): boolean {
  for (const path of evidenceFiles(evidenceRoot)) {
    if (fileContainsSecret(path, secrets)) return true;
  }
  return false;
}

export function fileContainsSecret(path: string, secrets: readonly string[]): boolean {
  const text = readFileSync(path).toString('utf8');
  if (secrets.some((secret) => secret.length > 0 && text.includes(secret))) return true;
  return forbiddenEvidenceMaterial(text) !== undefined;
}
