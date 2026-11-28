import { writeFileSync } from 'node:fs';
import { harnessLoaded } from './pty-driver.ts';

const [mode, loadStall, reportPath] = process.argv.slice(2);
if (mode === undefined || loadStall === undefined || reportPath === undefined) {
  throw new Error('usage: run-bound-harness.ts <mode> <load stall milliseconds> <report path>');
}

if (mode !== 'exits-before-loading') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(loadStall));
  harnessLoaded();
}

if (mode === 'hangs') setInterval(() => undefined, 1_000);
else if (mode === 'finishes') writeFileSync(reportPath, `${JSON.stringify({ mode })}\n`);
