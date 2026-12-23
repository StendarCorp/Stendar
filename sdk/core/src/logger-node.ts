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

const LONGEST_WAIT_MILLISECONDS = 1_000;

const stderrWriter = descriptorDiagnosticWriter(process.stderr.fd);

const unfinishedWriters = new WeakSet<DiagnosticWriter>();

type Attempt = number | 'full' | 'failed';

const attempt = (writer: DiagnosticWriter, bytes: Uint8Array, offset: number): Attempt => {
  try {
    const written = writer.write(bytes, offset, bytes.length - offset);
    return written > 0 ? written : 'failed';
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EAGAIN' ? 'full' : 'failed';
  }
};

export function writeDiagnosticLine(
  payload: string,
  writer: DiagnosticWriter = stderrWriter,
): boolean {
  const bytes = Buffer.from(`${unfinishedWriters.has(writer) ? '\n' : ''}${payload}\n`);
  const failed = () => {
    if (offset > 0) unfinishedWriters.add(writer);
    return false;
  };
  const deadline = writer.now() + LONGEST_WAIT_MILLISECONDS;
  let offset = 0;
  while (offset < bytes.length) {
    if (writer.now() >= deadline) return failed();
    const tried = attempt(writer, bytes, offset);
    if (tried === 'failed') return failed();
    if (tried === 'full') writer.wait();
    else offset += tried;
  }
  unfinishedWriters.delete(writer);
  return true;
}

export interface DiagnosticQueue {
  readonly write: (payload: string) => void;
  readonly writeRest: () => void;
}

const NEW_LINE = 0x0a;

const MOST_QUEUED_BYTES = 1024 * 1024;

export interface DiagnosticSchedule {
  readonly afterThisTurn: (run: () => void) => void;
  readonly onceThereMayBeRoom: (run: () => void) => void;
}

const eventLoopSchedule: DiagnosticSchedule = {
  afterThisTurn: (run) => {
    setImmediate(run);
  },
  onceThereMayBeRoom: (run) => {
    setTimeout(run, 20).unref();
  },
};

export const diagnosticQueue = ({
  writer,
  reportDropped,
  schedule = eventLoopSchedule,
}: {
  readonly writer: DiagnosticWriter;
  readonly reportDropped: (lines: number) => void;
  readonly schedule?: DiagnosticSchedule;
}): DiagnosticQueue => {
  const nothing = Buffer.alloc(0);
  let queued: Buffer = nothing;
  let scheduled = false;
  let insideLine = false;
  let dropped = 0;
  let reporting = false;
  const reportAnyDropped = (): void => {
    if (dropped === 0) return;
    const lines = dropped;
    dropped = 0;
    reporting = true;
    try {
      reportDropped(lines);
    } finally {
      reporting = false;
    }
  };
  const writeUntilFull = (): void => {
    while (queued.length > 0) {
      const tried = attempt(writer, queued, 0);
      if (tried === 'full') return;
      if (tried === 'failed') {
        queued = nothing;
        return;
      }
      insideLine = queued[tried - 1] !== NEW_LINE;
      queued = queued.subarray(tried);
      if (queued.length === 0) reportAnyDropped();
    }
  };
  const writeWithoutWaiting = (): void => {
    scheduled = false;
    writeUntilFull();
    if (queued.length === 0) return;
    scheduled = true;
    schedule.onceThereMayBeRoom(writeWithoutWaiting);
  };
  return {
    write: (payload) => {
      const bytes = Buffer.byteLength(payload) + 1;
      if (!reporting) {
        if (queued.length > 0 && queued.length + bytes > MOST_QUEUED_BYTES) {
          dropped += 1;
          return;
        }
        reportAnyDropped();
      }
      const start = queued.length === 0 && insideLine ? '\n' : '';
      queued = Buffer.concat([queued, Buffer.from(`${start}${payload}\n`)]);
      if (scheduled || reporting) return;
      scheduled = true;
      schedule.afterThisTurn(writeWithoutWaiting);
    },
    writeRest: () => {
      const deadline = writer.now() + LONGEST_WAIT_MILLISECONDS;
      writeUntilFull();
      while (queued.length > 0 && writer.now() < deadline) {
        writer.wait();
        writeUntilFull();
      }
    },
  };
};

export const queuedStderr = (
  reportDropped: (lines: number) => void,
): ((payload: string) => void) => {
  const queue = diagnosticQueue({
    writer: stderrWriter,
    reportDropped,
  });
  process.once('exit', queue.writeRest);
  return queue.write;
};
