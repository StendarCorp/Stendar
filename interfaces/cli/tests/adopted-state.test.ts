import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  enrollmentClientPath,
  readSetupReleaseRecord,
} from '@stendar/client-protocol/installation';
import {
  productDatabaseFile,
  setupReleaseRecordPath,
  setupReleaseRecordText,
} from '@stendar/control/lifecycle';
import { afterEach, describe, expect, it } from 'vitest';
import { recordSetupRelease } from '../src/integration/state-tie.js';
import { matching } from '../../../tests/matchers.js';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { treeSnapshot } from './file-tree.js';
import { compileDiagnostics } from './type-probe.js';

const adoptionErrors = compileDiagnostics(
  `import { probeState, recordProfile, TiedState } from './state-tie.js';
import type { RecordedInstallationProfile } from '@stendar/control/lifecycle';
declare const directories: { readonly stateDirectory: string; readonly configDirectory: string };
declare const profile: RecordedInstallationProfile;
declare const adopt: (tied: TiedState) => void;`,
  {
    probed: `const probed = probeState(directories);
if (probed.kind === 'tied') adopt(probed.tied);`,
    minted: `adopt(new TiedState(directories.stateDirectory));`,
    forged: `adopt({ directory: directories.stateDirectory });`,
    recorded: `const probed = probeState(directories);
if (probed.kind === 'empty') {
  void recordProfile({
    configDirectory: directories.configDirectory,
    change: { kind: 'write', profile, state: probed.empty },
  });
}`,
    unprobed: `void recordProfile({
  configDirectory: directories.configDirectory,
  change: { kind: 'write', profile, state: { directory: directories.stateDirectory } },
});`,
  },
);

const roots: string[] = [];

const developmentRelease = {
  layout: { kind: 'source', root: '/opt/stendar-release' },
  stamp: { kind: 'development' },
} as const;

const layoutHoldingADatabase = (): {
  readonly stateDirectory: string;
  readonly configDirectory: string;
} => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-adopted-state-'));
  roots.push(root);
  const stateDirectory = path.join(root, 'state');
  const configDirectory = path.join(root, 'config');
  mkdirSync(stateDirectory, { recursive: true });
  mkdirSync(configDirectory, { recursive: true });
  writeFileSync(path.join(stateDirectory, productDatabaseFile), '');
  return { stateDirectory, configDirectory };
};

const damagedTieRecords = {
  'the setup release record': setupReleaseRecordPath,
  'the enrollment record': enrollmentClientPath,
};

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('the state directory that a setup adopts', () => {
  it('compiles only from a probe that found a record tying that directory to this install', () => {
    expect(adoptionErrors.probed).toStrictEqual([]);
    expect(codesOf(adoptionErrors.minted)).toStrictEqual([diagnosticCodes.privateConstructor]);
    expect(codesOf(adoptionErrors.forged)).toStrictEqual([diagnosticCodes.argumentNotAssignable]);
  });

  it('records an install profile only against state a probe found, never a bare directory name', () => {
    expect(adoptionErrors.recorded).toStrictEqual([]);
    expect(codesOf(adoptionErrors.unprobed)).toStrictEqual([diagnosticCodes.typeNotAssignable]);
  });
});

describe('the setup release record', () => {
  it('writes nothing and refuses the setup when the state directory holds a database that no record in the config directory ties to this install', () => {
    const layout = layoutHoldingADatabase();

    const refusal = recordSetupRelease(developmentRelease, layout);

    expect(refusal).toEqual({
      code: 2,
      message: matching.stringContaining(
        `Setup found Stendar's database in ${layout.stateDirectory}`,
      ),
    });
    expect(existsSync(setupReleaseRecordPath(layout.configDirectory))).toBe(false);
  });

  it.each(Object.entries(damagedTieRecords))(
    'writes nothing and refuses the setup, naming the file, when the state directory holds a database and %s cannot be read',
    (_description, recordPath) => {
      const layout = layoutHoldingADatabase();
      writeFileSync(recordPath(layout.configDirectory), '{ "version": "truncated');
      const before = treeSnapshot(layout.configDirectory);

      const refusal = recordSetupRelease(developmentRelease, layout);

      expect(refusal).toEqual({
        code: 2,
        message: matching.stringContaining(
          `${recordPath(layout.configDirectory)} could not be read`,
        ),
      });
      expect(treeSnapshot(layout.configDirectory)).toEqual(before);
    },
  );

  it('writes nothing and refuses the setup when the state directory holds a database and the setup release record names another state directory', () => {
    const layout = layoutHoldingADatabase();
    const recorded = path.join(path.dirname(layout.stateDirectory), 'other-state');
    writeFileSync(
      setupReleaseRecordPath(layout.configDirectory),
      setupReleaseRecordText({ release: 'development', stateDirectory: recorded }),
    );
    const before = treeSnapshot(layout.configDirectory);

    const refusal = recordSetupRelease(developmentRelease, layout);

    expect(refusal).toEqual({
      code: 2,
      message: matching.stringContaining(`ties this install to the state in ${recorded}`),
    });
    expect(treeSnapshot(layout.configDirectory)).toEqual(before);
  });

  it('records the state directory it probed when that directory holds no database', () => {
    const layout = layoutHoldingADatabase();
    rmSync(path.join(layout.stateDirectory, productDatabaseFile));

    const refusal = recordSetupRelease(developmentRelease, layout);

    expect(refusal).toBeUndefined();
    expect(readSetupReleaseRecord(layout.configDirectory)).toEqual({
      kind: 'recorded',
      release: 'development',
      stateDirectory: layout.stateDirectory,
    });
  });
});
