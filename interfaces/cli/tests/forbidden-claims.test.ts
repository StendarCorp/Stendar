import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';

import { createCli } from '../src/cli.js';

const CRYPTOGRAPHIC_PROVENANCE_CARVE_OUTS: readonly RegExp[] = [
  /signature[ -]verified/giu,
  /digest[ -]verified/giu,
  /verified evidence/giu,
  /digestVerified/gu,
];

const FORBIDDEN_CLAIM_PATTERNS: readonly RegExp[] = [
  /\bverified\b/iu,
  /\bguaranteed\b/iu,
  /\bcertified\b/iu,
  /\btrusted\b/iu,
  /safe[- ]defaults?\b/iu,
  /secure[- ]by[- ]default/iu,
  /trusted[ _-]local/iu,
  /trusted[ _-]subprocess/iu,
];

interface HelpTextEntry {
  readonly path: string;
  readonly text: string;
}

const collectHelpText = (command: Command, parentPath: string): HelpTextEntry[] => {
  const here = parentPath.length > 0 ? `${parentPath} ${command.name()}` : command.name();
  const entries: HelpTextEntry[] = [];

  const description = command.description();
  if (typeof description === 'string' && description.length > 0) {
    entries.push({ path: `${here} (description)`, text: description });
  }

  const summary = command.summary();
  if (typeof summary === 'string' && summary.length > 0) {
    entries.push({ path: `${here} (summary)`, text: summary });
  }

  for (const option of command.options) {
    if (typeof option.description === 'string' && option.description.length > 0) {
      entries.push({ path: `${here} '${option.flags}' (option)`, text: option.description });
    }
  }

  for (const argument of command.registeredArguments) {
    if (typeof argument.description === 'string' && argument.description.length > 0) {
      entries.push({ path: `${here} '${argument.name()}' (argument)`, text: argument.description });
    }
  }

  for (const subcommand of command.commands) {
    entries.push(...collectHelpText(subcommand, here));
  }

  return entries;
};

const stripCryptographicCarveOuts = (text: string): string => {
  let scannable = text;
  for (const carveOut of CRYPTOGRAPHIC_PROVENANCE_CARVE_OUTS) {
    scannable = scannable.replace(carveOut, ' ');
  }
  return scannable;
};

const matchesForbiddenClaim = (text: string): boolean =>
  FORBIDDEN_CLAIM_PATTERNS.some((pattern) => pattern.test(stripCryptographicCarveOuts(text)));

describe('CLI help text states provenance and never claims certification', () => {
  it('keeps every command and option description free of certification-claim vocabulary', () => {
    const entries = collectHelpText(createCli(), '');

    expect(
      entries.length,
      'the scan must cover the curated daemon commands and their options',
    ).toBeGreaterThan(50);

    const argumentEntries = entries.filter((entry) => entry.path.endsWith('(argument)'));
    expect(
      argumentEntries.some((entry) => entry.text === 'Operation identifier'),
      'the scan must walk positional-argument descriptions such as invoke [operation]',
    ).toBe(true);

    const offences = entries
      .filter((entry) => matchesForbiddenClaim(entry.text))
      .map((entry) => `${entry.path} :: ${entry.text}`);

    expect(offences, offences.join('\n')).toEqual([]);
  });

  it('would flag the pre-fix certification-flavoured wording the MCP/web surfaces removed', () => {
    expect(matchesForbiddenClaim('Verified flip: yes; resulting decision: allow')).toBe(true);
    expect(
      matchesForbiddenClaim(
        'Show fail-closed wasi_preview readiness; trusted_subprocess requires accepted-agent or local-owner control',
      ),
    ).toBe(true);
  });

  it('allows only factual cryptographic provenance phrases such as a verified signature or digest', () => {
    for (const phrase of [
      'Promote a module to wasi_preview using verified evidence, approval, grants, audit, and executor config',
      'Get a digest-verified cached BYO registry definition',
      'signature verified',
    ]) {
      expect(matchesForbiddenClaim(phrase), phrase).toBe(false);
    }
  });
});
