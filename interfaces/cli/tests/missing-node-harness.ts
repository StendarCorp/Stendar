import { fileURLToPath } from 'node:url';

process.execPath = fileURLToPath(new URL('./missing-node', import.meta.url));
await import('./integration-spawn-harness.js');
