import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  recoverInterruptedEvidence,
  recoveryPending,
  redactEvidenceFile,
} from './evidence-file.js';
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

export function inspectAndRedactEvidence(
  evidenceRoot: string,
  secrets: readonly string[],
  required: ReadonlySet<string>,
  known: ReadonlySet<string>,
  onLeak: (name: string) => void,
  onFailure: (name?: string, missing?: boolean) => void,
): void {
  const names = new Set(required);
  try {
    for (const name of readdirSync(evidenceRoot)) names.add(name);
  } catch {
    onFailure();
    for (const name of known) names.add(name);
  }
  recoverInterruptedEvidence(onFailure);
  for (const name of names) {
    if (!name || basename(name) !== name || name === '.' || name === '..') {
      onFailure(name);
      continue;
    }
    try {
      const path = join(evidenceRoot, name);
      if (recoveryPending(path)) continue;
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (!file) {
        if (required.has(name)) onFailure(name, true);
        continue;
      }
      if (file.isDirectory() && !required.has(name)) continue;
      if (!file.isFile() || file.nlink !== 1) {
        onFailure(name);
        continue;
      }
      const text = readFileSync(path, 'utf8');
      const sanitized = redactText(text, secrets);
      const redacted = forbiddenEvidenceMaterial(sanitized) === undefined ? sanitized : replacement;
      if (redacted === text) continue;
      onLeak(name);
      if (!redactEvidenceFile(path, file, redacted, known.has(name))) onFailure(name);
    } catch {
      onFailure(name);
    }
  }
}

export function fileContainsSecret(path: string, secrets: readonly string[]): boolean {
  const text = readFileSync(path).toString('utf8');
  if (secrets.some((secret) => secret.length > 0 && text.includes(secret))) return true;
  return forbiddenEvidenceMaterial(text) !== undefined;
}
