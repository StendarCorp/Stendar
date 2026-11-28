import { writeFileSync } from 'node:fs';
import { harnessLoaded } from './pty-driver.ts';

const [mode, loadStall, reportPath] = process.argv.slice(2);
if (mode === undefined || loadStall === undefined || reportPath === undefined) process.exit(2);
if (mode === 'exits-before-loading') process.exit(0);

Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(loadStall));
harnessLoaded();

if (mode === 'hangs') setInterval(() => undefined, 1_000);
else writeFileSync(reportPath, `${JSON.stringify({ mode })}\n`);
