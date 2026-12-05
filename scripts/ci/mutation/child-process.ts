import { subscribe } from 'node:diagnostics_channel';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { harnessLoadedChannel } from '../../../interfaces/cli/tests/child-instrumentation.ts';
import { childSettings, childTestId, mutantNamespace } from './child-coverage.ts';

const { coverageDirectory, activeMutant } = childSettings(import.meta.url);
const namespace = mutantNamespace();

if (activeMutant !== undefined) {
  namespace.activeMutant = activeMutant;
} else if (coverageDirectory !== undefined) {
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
