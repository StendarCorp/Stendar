import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as assembly from '@stendar/control/audit/assembly';
import { callSitesIn } from '../../../../control/tests/support/call-sites.js';
import { functionsOf } from '../../../../control/tests/support/recorded-calls.js';
import { cleanupCompositionHarness, repositoryRoot } from './composition-harness.js';
import { savedInstallation, tourWith, type AuditDamage } from './damaged-audit-tour.js';

const recorder = vi.hoisted(() => {
  const nobodyListens = (_callSite: string) => {};
  return { note: nobodyListens };
});

vi.mock('@stendar/control/audit/assembly', async (original) => {
  const { recordCalls } = await import('../../../../control/tests/support/recorded-calls.js');
  return recordCalls(await original<object>(), (callSite) => {
    recorder.note(callSite);
  });
});

const FAR = 2 ** 40;
const LAST = 'rowid = (SELECT max(rowid) FROM stendar_audit_records)';

const changed = (table: string, value: string, which: string, found = value): AuditDamage => ({
  apply: `UPDATE ${table} SET ${value} WHERE ${which}`,
  isInPlace: `SELECT count(*) FROM ${table} WHERE ${found}`,
});

const DAMAGES = {
  'the hash in the end': changed('stendar_audit_chain_state', "head_hash = 'garbage'", 'true'),
  'the number in the end': changed('stendar_audit_chain_state', 'next_ordinal = 2', 'true'),
  'no end': {
    apply: 'DELETE FROM stendar_audit_chain_state',
    isInPlace: 'SELECT count(*) = 0 FROM stendar_audit_chain_state',
  },
  'the number of the last record': changed(
    'stendar_audit_records',
    `ordinal = ordinal + ${String(FAR)}`,
    LAST,
    `ordinal > ${String(FAR)}`,
  ),
  'the time of the last record': changed('stendar_audit_records', "recorded_at = 'garbage'", LAST),
  'the evidence of the first record': changed(
    'stendar_audit_records',
    "evidence_json = 'garbage'",
    'rowid = 1',
  ),
  'the evidence of the records about the owner': changed(
    'stendar_audit_records',
    "evidence_json = 'garbage'",
    "event_type = 'identity.owner.established'",
  ),
} satisfies Readonly<Record<string, AuditDamage>>;

const repaired = {
  atOnce: 'broken by unmatched-end',
  afterwards: 'recovered',
  read: 'read',
  exported: 'exported',
  manifests: 1,
};

const unreadable = {
  atOnce: 'broken by modified-record',
  afterwards: 'broken by modified-record',
  read: 'refused',
  exported: 'export-failed',
  manifests: 0,
};

const WHAT_THE_AUDIT_SAYS = {
  'the hash in the end': repaired,
  'the number in the end': repaired,
  'no end': repaired,
  'the number of the last record': {
    ...unreadable,
    read: 'read',
    exported: 'exported',
    manifests: 1,
  },
  'the time of the last record': unreadable,
  'the evidence of the first record': unreadable,
  'the evidence of the records about the owner': unreadable,
} satisfies Readonly<Record<keyof typeof DAMAGES, typeof repaired>>;

const NEVER_CALLED = {
  'the transitions that hold it are run by no code': [
    'control/src/coordination/assembly.ts appendAuditRecord',
    'control/src/coordination/assembly.ts appendAuditRecord',
    'control/src/coordination/assembly.ts appendAuditRecord',
  ],
};

const CALLED_ONLY_WITHIN_ITS_MODULE = {
  'an export that stores its manifest calls it': ['writeEvidenceManifest'],
};

const named = (reasons: Readonly<Record<string, readonly string[]>>) =>
  Object.values(reasons).flat().toSorted();

const withoutLine = (callSite: string) => callSite.replace(/:\d+ /u, ' ');

const exportsOfTheAudit = functionsOf(assembly);

const callSites = ['control/src', 'apps/local-runtime/src']
  .flatMap((directory) =>
    callSitesIn(path.join(repositoryRoot, directory), (specifier) =>
      /(?:^|\/)audit\/assembly(?:\.js)?$/u.test(specifier),
    ),
  )
  .filter((callSite) => exportsOfTheAudit.some((name) => callSite.endsWith(` ${name}`)))
  .map((callSite) => path.relative(repositoryRoot, callSite));

type Tour = Awaited<ReturnType<typeof tourWith>>;

let undamaged: Tour;
const tours = new Map<string, Tour & { readonly ran: ReadonlySet<string> }>();

beforeAll(async () => {
  const installation = await savedInstallation();
  undamaged = await tourWith(installation, null);
  for (const [name, damage] of Object.entries(DAMAGES)) {
    installation.restore();
    const ran = new Set<string>();
    recorder.note = (callSite) => {
      if (installation.count(damage.isInPlace) > 0) {
        ran.add(path.relative(repositoryRoot, callSite));
      }
    };
    tours.set(name, { ...(await tourWith(installation, damage)), ran });
  }
}, 240_000);

afterAll(cleanupCompositionHarness);

const missingFrom = (names: readonly string[], sites = callSites) => {
  const ran = new Set(names.flatMap((name) => [...(tours.get(name)?.ran ?? [])]));
  return sites.filter((callSite) => !ran.has(callSite));
};

const DAMAGED_ENDS = ['the hash in the end', 'the number in the end', 'no end'];

describe('an installation with damaged audit records', () => {
  it.each(Object.entries(WHAT_THE_AUDIT_SAYS))(
    'answers every step as an undamaged one, and the audit tells of the damage: %s',
    (name, says) => {
      expect(undamaged.audit).toEqual({ ...repaired, atOnce: 'verified', afterwards: 'verified' });
      expect(tours.get(name)?.answers).toEqual(undamaged.answers);
      expect(tours.get(name)?.audit).toEqual(says);
    },
  );

  it.each(Object.keys(DAMAGES))(
    'exports only records it can read, unchanged except for the damage, and gives no number twice: %s',
    (name) => {
      const { exportedCount, exportedRecords, numbersGivenTwice } = tours.get(name) ?? undamaged;
      expect(exportedRecords).toHaveLength(Number(exportedCount));
      expect(exportedRecords.filter(({ fits }) => !fits)).toEqual(
        exportedRecords.filter(({ ordinal }) => ordinal > FAR),
      );
      expect(numbersGivenTwice).toEqual([]);
    },
  );

  it('has reached every place that uses the audit module, and every function of it, with the damage in place', () => {
    const missing = missingFrom(Object.keys(DAMAGES));
    expect(missing.map(withoutLine), missing.join('\n')).toEqual(named(NEVER_CALLED));
    const reached = new Set(callSites.filter((callSite) => !missing.includes(callSite)));
    expect(
      exportsOfTheAudit.filter((name) => ![...reached].some((site) => site.endsWith(` ${name}`))),
    ).toEqual(named(CALLED_ONLY_WITHIN_ITS_MODULE));
  });

  it('has reached every place that writes an audit record with a damaged end', () => {
    const writes = callSites.filter((callSite) => callSite.endsWith(' appendAuditRecord'));
    const missing = missingFrom(DAMAGED_ENDS, writes);
    expect(missing.map(withoutLine), missing.join('\n')).toEqual(named(NEVER_CALLED));
  });

  it('finds every call in the list of places, so none comes from a place that the list leaves out', () => {
    const ran = [...tours.values()].flatMap((tour) => [...tour.ran]);
    expect(ran.length).toBeGreaterThan(0);
    expect([...new Set(ran)].filter((callSite) => !callSites.includes(callSite))).toEqual([]);
  });
});
