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

const MOST_HELD_BYTES = 1024 * 1024;

const MOST_WRITTEN_BYTES = 4096;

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
  const held: Buffer[] = [];
  let heldBytes = 0;
  let offset = 0;
  let insideLine = false;
  let dropped = 0;
  let scheduled = false;
  const reportAnyDropped = (): void => {
    if (dropped === 0 || held.length > 0) return;
    const lines = dropped;
    dropped = 0;
    reportDropped(lines);
  };
  const hold = (payload: string): void => {
    const start = held.length === 0 && insideLine ? '\n' : '';
    const framed = `${start}${payload}\n`;
    const bytes = Buffer.byteLength(framed);
    if (dropped > 0 || heldBytes + bytes > MOST_HELD_BYTES) {
      dropped += 1;
      return;
    }
    held.push(Buffer.from(framed));
    heldBytes += bytes;
  };
  const writeOnce = (deadline = Number.POSITIVE_INFINITY): 'idle' | 'more' | 'full' | 'late' => {
    reportAnyDropped();
    const [line] = held;
    if (line === undefined) return 'idle';
    if (writer.now() >= deadline) return 'late';
    const tried = attempt(writer, line.subarray(offset, offset + MOST_WRITTEN_BYTES), 0);
    if (tried === 'full') return 'full';
    if (tried === 'failed') {
      held.length = 0;
      heldBytes = 0;
      offset = 0;
    } else {
      offset += tried;
      insideLine = line[offset - 1] !== NEW_LINE;
      if (offset === line.length) {
        held.shift();
        heldBytes -= line.length;
        offset = 0;
      }
    }
    return held.length > 0 || dropped > 0 ? 'more' : 'idle';
  };
  const takeTurn = (): void => {
    const next = writeOnce();
    scheduled = next !== 'idle';
    if (next === 'more') schedule.afterThisTurn(takeTurn);
    if (next === 'full') schedule.onceThereMayBeRoom(takeTurn);
  };
  return {
    write: (payload) => {
      reportAnyDropped();
      hold(payload);
      if (scheduled) return;
      scheduled = true;
      schedule.afterThisTurn(takeTurn);
    },
    writeRest: () => {
      const deadline = writer.now() + LONGEST_WAIT_MILLISECONDS;
      for (;;) {
        const next = writeOnce(deadline);
        if (next === 'idle' || next === 'late') return;
        if (next === 'full') writer.wait();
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
