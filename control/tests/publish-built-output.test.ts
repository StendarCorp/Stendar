import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { publishBuiltOutput } from '../scripts/publish-built-output.ts';

const valueModule = "export const canonicalJsonSha256 = () => 'digest';\n";
const barrelVersions = [
  "export { canonicalJsonSha256 } from './canonical-json.js';\n",
  "export { canonicalJsonSha256 } from './canonical-json.js';\nexport const publishedGeneration = 1;\n",
] as const;

const publishedVersion0 = 0;
const publishedVersion1 = 1;
const tornReads = 2;
const completedReads = 3;
const readerStop = 4;

const readerSource = `import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

const counters = new Int32Array(workerData.counters);
const samples = [];
await new Promise((resolve) => setTimeout(resolve, workerData.readerStartDelayMs));
while (Atomics.load(counters, ${readerStop}) === 0) {
  let text;
  try {
    text = readFileSync(workerData.file, 'utf8');
  } catch (error) {
    Atomics.add(counters, ${tornReads}, 1);
    if (samples.length < 4) samples.push(String(error));
    continue;
  }
  Atomics.add(counters, ${completedReads}, 1);
  const version = workerData.expected.indexOf(text);
  if (version < 0) {
    Atomics.add(counters, ${tornReads}, 1);
    if (samples.length < 4) samples.push(JSON.stringify(text).slice(0, 160));
  } else {
    Atomics.add(counters, version, 1);
  }
}
parentPort.postMessage({ samples });
`;

describe('built output publish', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the contracts barrel named export readable while the built file is replaced, including when the reader starts late', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-publish-'));
    directories.push(root);
    const staging = join(root, 'dist-staging');
    const destination = join(root, 'dist');
    mkdirSync(join(staging, 'contracts'), { recursive: true });
    mkdirSync(join(destination, 'contracts'), { recursive: true });
    writeFileSync(join(staging, 'contracts', 'canonical-json.js'), valueModule);
    writeFileSync(join(destination, 'contracts', 'canonical-json.js'), valueModule);
    writeFileSync(join(destination, 'contracts', 'index.js'), barrelVersions[0]);
    const readerPath = join(root, 'reader.mjs');
    writeFileSync(readerPath, readerSource);
    const barrelPath = join(destination, 'contracts', 'index.js');
    const counters = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 5));
    const worker = new Worker(readerPath, {
      workerData: {
        file: barrelPath,
        expected: [...barrelVersions],
        counters: counters.buffer,
        readerStartDelayMs: 300,
      },
    });
    const reading = new Promise<{ samples: string[] }>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    let generation = 0;
    let version: 0 | 1 = 0;
    let result: { samples: string[] };
    try {
      const deadline = Date.now() + 8_000;
      while (
        Date.now() < deadline &&
        (Atomics.load(counters, publishedVersion0) === 0 ||
          Atomics.load(counters, publishedVersion1) === 0 ||
          Atomics.load(counters, completedReads) <= 1000)
      ) {
        writeFileSync(join(staging, 'contracts', 'index.js'), barrelVersions[version]);
        publishBuiltOutput(staging, destination);
        generation += 1;
        if (Atomics.load(counters, version) > 0) version = version === 0 ? 1 : 0;
        if (generation % 25 === 0)
          await new Promise((resolve) => {
            setImmediate(resolve);
          });
      }
      Atomics.store(counters, readerStop, 1);
      result = await reading;
    } finally {
      await worker.terminate();
    }
    const observed = {
      generation,
      version0: Atomics.load(counters, publishedVersion0),
      version1: Atomics.load(counters, publishedVersion1),
      torn: Atomics.load(counters, tornReads),
      reads: Atomics.load(counters, completedReads),
      samples: result.samples,
    };
    expect(observed.generation).toBeGreaterThan(1);
    expect(observed.reads).toBeGreaterThan(1000);
    expect(observed.torn, JSON.stringify(observed)).toBe(0);
    expect(observed.version0, JSON.stringify(observed)).toBeGreaterThan(0);
    expect(observed.version1, JSON.stringify(observed)).toBeGreaterThan(0);
    const loaderPath = join(destination, 'load-barrel.mjs');
    writeFileSync(
      loaderPath,
      "import { canonicalJsonSha256 } from './contracts/index.js';\nif (canonicalJsonSha256('payload') !== 'digest') process.exitCode = 2;\n",
    );
    const loaded = spawnSync(process.execPath, [loaderPath], { encoding: 'utf8' });
    expect(loaded.status, loaded.stderr).toBe(0);
  }, 15_000);
});
