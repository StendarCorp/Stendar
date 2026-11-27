import { writeSync } from 'node:fs';
import { Effect } from 'effect';
import { runDaemonProcess } from '../../src/composition/executable-entry.js';
import {
  recordingExecutionBindingAssembly,
  verificationVenueSnapshotEntry,
} from './exchange-lifecycle-binding.js';

const { assembly } = recordingExecutionBindingAssembly({
  bindingId: 'hung-binding',
  executionPosture: 'verification_fixture',
  configurationDigest: 'ab'.repeat(32),
  onAcquire: (stateDirectory) => {
    writeSync(1, `acquired ${stateDirectory}\n`);
  },
  onClose: () =>
    Effect.sync(() => {
      writeSync(1, 'closing\n');
    }).pipe(Effect.andThen(Effect.never)),
});

await runDaemonProcess({
  daemon: {
    platform: process.platform,
    lineagePosture: 'verification_fixture',
    executionBindings: [assembly],
    additionalSnapshotEntries: [verificationVenueSnapshotEntry],
  },
});
