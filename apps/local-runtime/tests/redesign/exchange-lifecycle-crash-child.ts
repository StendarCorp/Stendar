import { writeSync } from 'node:fs';
import { Effect } from 'effect';
import { productionDaemonProgram } from '../../src/composition/daemon.js';
import {
  recordingExecutionBindingAssembly,
  verificationVenueSnapshotEntry,
} from './exchange-lifecycle-binding.js';

const { assembly } = recordingExecutionBindingAssembly({
  bindingId: 'crash-binding',
  executionPosture: 'verification_fixture',
  configurationDigest: 'ab'.repeat(32),
  onAcquire: (stateDirectory) => {
    writeSync(1, `acquired ${stateDirectory}\n`);
  },
});

await Effect.runPromise(
  productionDaemonProgram({
    env: process.env,
    platform: process.platform,
    lineagePosture: 'verification_fixture',
    executionBindings: [assembly],
    additionalSnapshotEntries: [verificationVenueSnapshotEntry],
  }).pipe(Effect.scoped),
);
