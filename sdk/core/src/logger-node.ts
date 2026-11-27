import { writeSync } from 'node:fs';

export interface DiagnosticWriter {
  write(bytes: Uint8Array, offset: number, length: number): number;
  now(): number;
  wait(): void;
}

const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

export const descriptorDiagnosticWriter = (descriptor: number): DiagnosticWriter => ({
  write: (bytes, offset, length) => writeSync(descriptor, bytes, offset, length),
  now: () => performance.now(),
  wait: () => {
    Atomics.wait(waitBuffer, 0, 0, 1);
  },
});

const stderrWriter = descriptorDiagnosticWriter(process.stderr.fd);

const unfinishedWriters = new WeakSet<DiagnosticWriter>();

export function writeDiagnosticLine(
  payload: string,
  writer: DiagnosticWriter = stderrWriter,
): boolean {
  const bytes = Buffer.from(`${unfinishedWriters.has(writer) ? '\n' : ''}${payload}\n`);
  const failed = () => {
    if (offset > 0) unfinishedWriters.add(writer);
    return false;
  };
  const deadline = writer.now() + 1_000;
  let offset = 0;
  while (offset < bytes.length) {
    if (writer.now() >= deadline) return failed();
    try {
      const written = writer.write(bytes, offset, bytes.length - offset);
      if (written <= 0) return failed();
      offset += written;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EAGAIN')
        return failed();
      writer.wait();
    }
  }
  unfinishedWriters.delete(writer);
  return true;
}
