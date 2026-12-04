import { subscribe } from 'node:diagnostics_channel';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { harnessLoadedChannel } from '../../../interfaces/cli/tests/harness-loaded.ts';
import { childSettings, childTestId, mutantNamespace } from './child-coverage.ts';

const { coverageDirectory, activeMutant } = childSettings(import.meta.url);
const namespace = mutantNamespace();

if (activeMutant !== null) {
  namespace.activeMutant = activeMutant;
} else if (coverageDirectory !== null) {
  subscribe(harnessLoadedChannel, () => {
    namespace.currentTestId = childTestId;
  });
  process.on('exit', () => {
    const hits = namespace.mutantCoverage?.perTest[childTestId];
    if (hits !== undefined && existsSync(coverageDirectory)) {
      writeFileSync(join(coverageDirectory, `${String(process.pid)}.json`), JSON.stringify(hits));
    }
  });
}
