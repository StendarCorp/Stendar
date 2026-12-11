import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRET_FORMS } from '@stendar/core/secret-forms';

const replacement = '[redacted]';

const forbiddenEvidenceForms = [
  ['privateKey', SECRET_FORMS.privateKey],
  ['stendarSecret', SECRET_FORMS.stendarSecret],
  ['custodyHandle', /(?:pcr|mcr|rcr)_[0-9a-f]{32}/u],
  [
    'signedToken',
    /eyJ[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*/u,
  ],
] as const satisfies readonly (readonly [string, RegExp])[];

export type ForbiddenEvidenceForm = (typeof forbiddenEvidenceForms)[number][0];

export function forbiddenEvidenceMaterial(text: string): ForbiddenEvidenceForm | undefined {
  return forbiddenEvidenceForms.find(([, form]) => form.test(text))?.[0];
}

const secretFragmentBytes = 16;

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
