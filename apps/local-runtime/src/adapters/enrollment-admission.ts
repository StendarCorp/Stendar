import { Socket } from 'node:net';
import { Clock, Duration, Effect } from 'effect';

const maximumRequestBytes = 4096;

export type EnrollmentAdmissionDecision =
  | { readonly kind: 'admitted'; readonly attemptId: string }
  | { readonly kind: 'initialized'; readonly humanId: string | null }
  | {
      readonly kind: 'rejected';
      readonly reason: string;
      readonly clock?: {
        readonly state: 'stabilizing' | 'behind-last-trusted';
        readonly retryAfterMilliseconds: number;
      };
    };

export type EnrollmentAdmissionOperation = (
  clientPublicKey: Uint8Array,
) => Promise<EnrollmentAdmissionDecision>;

const admissionRetryFloorMs = 250;

export const admitOnceClockStabilizes = <E>(input: {
  readonly admit: Effect.Effect<EnrollmentAdmissionDecision, E>;
  readonly waitMs: number;
}): Effect.Effect<EnrollmentAdmissionDecision, E> =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + input.waitMs;
    for (;;) {
      const decision = yield* input.admit;
      if (decision.kind !== 'rejected' || decision.clock?.state !== 'stabilizing') return decision;
      const wait = Math.max(decision.clock.retryAfterMilliseconds, admissionRetryFloorMs);
      if ((yield* Clock.currentTimeMillis) + wait > deadline) return decision;
      yield* Effect.sleep(Duration.millis(wait));
    }
  });

const admissionReadBoundMs = 5_000;

const readFrame = (socket: Socket): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const stop = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const fail = (cause: Error) => {
      if (settled) return;
      settled = true;
      stop();
      reject(cause);
    };
    const finish = (value: Buffer) => {
      if (settled) return;
      settled = true;
      stop();
      socket.pause();
      resolve(value);
    };
    const onError = (cause: Error) => fail(cause);
    const onEnd = () => fail(new Error('enrollment admission request closed'));
    const onClose = () => fail(new Error('enrollment admission request closed'));
    const onData = (chunk: Buffer) => {
      received += chunk.byteLength;
      if (received > maximumRequestBytes) {
        fail(new Error('enrollment admission request exceeds 4096 bytes'));
        return;
      }
      chunks.push(chunk);
      const combined = Buffer.concat(chunks);
      const newline = combined.indexOf(0x0a);
      if (newline >= 0) finish(combined.subarray(0, newline));
    };
    const timer = setTimeout(() => {
      fail(new Error('enrollment admission request timed out'));
      if (!socket.destroyed) socket.destroy();
    }, admissionReadBoundMs);
    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('error', onError);
    socket.on('close', onClose);
  });

const isAdmissionRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

type AdmissionRequest =
  | { readonly kind: 'request'; readonly key: Uint8Array }
  | { readonly kind: 'malformed' };

const malformedRequest: AdmissionRequest = { kind: 'malformed' };

const parseRequest = (frame: Buffer): AdmissionRequest => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.toString('utf8'));
  } catch {
    return malformedRequest;
  }
  if (!isAdmissionRecord(parsed)) return malformedRequest;
  const record = parsed;
  if (
    record.version !== 'enrollment-admission.v1' ||
    Object.keys(record).length !== 2 ||
    typeof record.clientPublicKey !== 'string'
  ) {
    return malformedRequest;
  }
  const key = Buffer.from(record.clientPublicKey, 'base64');
  if (key.byteLength !== 32 || key.toString('base64') !== record.clientPublicKey)
    return malformedRequest;
  return { kind: 'request', key };
};

const responseLine = (decision: EnrollmentAdmissionDecision): string =>
  `${JSON.stringify(
    decision.kind === 'admitted'
      ? {
          version: 'enrollment-admission.v1',
          kind: 'admitted',
          attemptId: decision.attemptId,
        }
      : decision.kind === 'initialized'
        ? {
            version: 'enrollment-admission.v1',
            kind: 'initialized',
            ...(decision.humanId === null ? {} : { humanId: decision.humanId }),
          }
        : decision.clock === undefined
          ? {
              version: 'enrollment-admission.v1',
              kind: 'rejected',
              reason: decision.reason,
            }
          : {
              version: 'enrollment-admission.v1',
              kind: 'rejected',
              reason: decision.reason,
              clock: decision.clock,
            },
  )}\n`;

const writeResponse = (socket: Socket, decision: EnrollmentAdmissionDecision): Promise<void> =>
  new Promise((resolve) => {
    if (socket.destroyed || socket.writableEnded) {
      resolve();
      return;
    }
    const finish = () => {
      socket.off('error', finish);
      resolve();
    };
    socket.once('error', finish);
    try {
      socket.end(responseLine(decision), finish);
    } catch {
      finish();
    }
  });

const handleSocket = async (socket: Socket, admit: EnrollmentAdmissionOperation): Promise<void> => {
  try {
    const frame = await readFrame(socket);
    const request = parseRequest(frame);
    const decision =
      request.kind === 'malformed'
        ? { kind: 'rejected' as const, reason: 'malformed' }
        : await admit(request.key);
    await writeResponse(socket, decision);
  } catch {
    await writeResponse(socket, { kind: 'rejected', reason: 'malformed' });
  }
};

const adoptDescriptor = (descriptor: number | Socket): Socket => {
  if (typeof descriptor !== 'number') return descriptor;
  return new Socket({ fd: descriptor, readable: true, writable: true });
};

export const serveInheritedEnrollmentAdmission = async (input: {
  readonly descriptor: number | Socket;
  readonly admit: EnrollmentAdmissionOperation;
}): Promise<void> => {
  const socket = adoptDescriptor(input.descriptor);
  try {
    await handleSocket(socket, input.admit);
  } finally {
    if (!socket.destroyed) socket.destroy();
  }
};
