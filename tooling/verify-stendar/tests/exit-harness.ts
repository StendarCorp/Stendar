import { Schema } from 'effect';

import { runVerifier } from '../dist/index.js';

const harnessInput = Schema.Struct({
  root: Schema.String,
  evidenceRoot: Schema.optionalKey(Schema.String),
  scratchRoot: Schema.optionalKey(Schema.String),
  releaseScratch: Schema.optionalKey(Schema.Boolean),
  context: Schema.optionalKey(Schema.Literals(['local', 'ci'])),
  os: Schema.optionalKey(Schema.String),
  daemonEntry: Schema.optionalKey(Schema.String),
  verificationDaemonEntry: Schema.optionalKey(Schema.String),
  cliEntry: Schema.optionalKey(Schema.String),
  daemonEnvironment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  startupTimeoutMs: Schema.optionalKey(Schema.Number),
  startupIntervalMs: Schema.optionalKey(Schema.Number),
  shutdownTimeoutMs: Schema.optionalKey(Schema.Number),
  suppressMarker: Schema.optionalKey(Schema.Boolean),
});

const input = Schema.decodeUnknownSync(harnessInput, { onExcessProperty: 'preserve' })(
  JSON.parse(process.env.STENDAR_VERIFY_HARNESS_INPUT ?? '{}'),
);
const result = await runVerifier(input);
process.stdout.write(
  `${JSON.stringify({ exitCode: result.exitCode, cleanup: result.summary.cleanup })}\n`,
);
process.exitCode = result.exitCode;
