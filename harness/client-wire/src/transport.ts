import { createHash, X509Certificate } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { connect as connectNet } from 'node:net';
import { connect as connectTls, type PeerCertificate, type TLSSocket } from 'node:tls';
import {
  CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL,
  ClientProtocolError,
  ClientProtocolTransportNotSent,
  ClientProtocolTransportUncertain,
  createClientProtocolAuthorizationHeader,
  socketErrorCode,
  type ClientProtocolCredential,
  type ClientProtocolRequest,
} from '@stendar/client-protocol';
import type { TrustRecordReaderResource } from '@stendar/control/resources';
import { Effect } from 'effect';
import type { ClientProtocolTransport, ClientProtocolTransportResponse } from './client.js';

const connectionLossCodes: ReadonlySet<string | undefined> = new Set(['ECONNRESET', 'EPIPE']);

type ExchangePhase = 'connecting' | 'handshaking' | 'sent';

const transportFailure = (
  phase: ExchangePhase,
  cause: unknown,
): ClientProtocolTransportNotSent | ClientProtocolTransportUncertain => {
  const code = socketErrorCode(cause);
  if (phase === 'sent') {
    return new ClientProtocolTransportUncertain({
      reason: code?.startsWith('ERR_SSL_') === true ? 'response_invalid' : 'reset',
      cause,
    });
  }
  return new ClientProtocolTransportNotSent({
    reason: phase === 'handshaking' && !connectionLossCodes.has(code) ? 'tls' : 'connect',
    cause,
  });
};

const authorizationHeader = (
  message: ClientProtocolRequest,
  credential: ClientProtocolCredential | undefined,
): string | undefined => {
  if (message.kind === 'liveness') return undefined;
  if (credential === undefined) {
    if (message.kind === 'ceremony') return undefined;
    throw new ClientProtocolError({
      status: 401,
      code: 'AUTHENTICATION_REQUIRED',
      message: 'authentication is required',
    });
  }
  return createClientProtocolAuthorizationHeader(credential);
};

const encodeMessage = (
  message: ClientProtocolRequest,
): {
  readonly path: string;
  readonly method: 'GET' | 'POST';
  readonly body: unknown;
} => {
  switch (message.kind) {
    case 'liveness':
      return { path: '/stendar/v1/live', method: 'GET', body: undefined };
    case 'capabilities':
      return { path: '/stendar/v1/capabilities', method: 'POST', body: {} };
    case 'describe':
      return {
        path: `/stendar/v1/operations/${encodeURIComponent(message.operationId)}`,
        method: 'POST',
        body: {},
      };
    case 'invoke':
      return { path: '/stendar/v1/invocations', method: 'POST', body: message.invocation };
    case 'query':
      return { path: '/stendar/v1/queries', method: 'POST', body: message.query };
    case 'recover':
      return { path: '/stendar/v1/recoveries', method: 'POST', body: message.recovery };
    case 'wait':
      return { path: '/stendar/v1/waits', method: 'POST', body: message.wait };
    case 'ceremony':
      return { path: '/stendar/v1/ceremonies', method: 'POST', body: message.ceremony };
  }
};

const encodeRequest = (
  message: ClientProtocolRequest,
  credential: ClientProtocolCredential | undefined,
): Buffer => {
  const encoded = encodeMessage(message);
  const bytes =
    encoded.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(encoded.body));
  const header = authorizationHeader(message, credential);
  const authenticationHeaders = header === undefined ? [] : [`Authorization: ${header}`];
  return Buffer.from(
    [
      `${encoded.method} ${encoded.path} HTTP/1.1`,
      'Host: stendar.localhost',
      ...authenticationHeaders,
      'Content-Type: application/json',
      `Content-Length: ${bytes.byteLength}`,
      `Stendar-Protocol-Major: ${message.protocolMajor}`,
      'Connection: close',
      '',
      bytes.toString(),
    ].join('\r\n'),
  );
};

const parseHttpResponse = (bytes: Buffer): ClientProtocolTransportResponse => {
  const separator = bytes.indexOf('\r\n\r\n');
  if (separator < 0) {
    throw new ClientProtocolError({
      status: 0,
      code: 'MALFORMED_RESPONSE',
      message: 'protocol response did not contain HTTP framing',
    });
  }
  const headerLines = bytes.subarray(0, separator).toString('utf8').split('\r\n');
  const statusMatch = /^HTTP\/1\.1 ([0-9]{3}) /u.exec(headerLines[0] ?? '');
  if (statusMatch === null) {
    throw new ClientProtocolError({
      status: 0,
      code: 'MALFORMED_RESPONSE',
      message: 'protocol response status framing is malformed',
    });
  }
  try {
    return {
      status: Number(statusMatch[1]),
      body: JSON.parse(bytes.subarray(separator + 4).toString('utf8')) as unknown,
    };
  } catch {
    throw new ClientProtocolError({
      status: Number(statusMatch[1]),
      code: 'MALFORMED_RESPONSE',
      message: 'protocol response body is not valid JSON',
    });
  }
};

const fingerprintPeer = (peer: PeerCertificate): string => {
  if (peer.raw === undefined) {
    throw new Error('TLS peer did not present a certificate');
  }
  return createHash('sha256')
    .update(new X509Certificate(peer.raw).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
};

const receiveResponse = (socket: TLSSocket): Promise<ClientProtocolTransportResponse> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.once('error', reject);
    socket.once('end', () => {
      try {
        resolve(parseHttpResponse(Buffer.concat(chunks)));
      } catch (cause) {
        reject(cause);
      }
    });
  });

const signalAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

const abortedRequest = (cause?: unknown): Error => {
  const error = new Error(
    'client protocol request aborted',
    cause === undefined ? undefined : { cause },
  );
  error.name = 'AbortError';
  return error;
};

export const createPinnedLocalIpcClientProtocolTransport = (input: {
  readonly socketPath: string;
  readonly credential?: ClientProtocolCredential;
  readonly trustRecordReader: TrustRecordReaderResource;
  readonly serverName?: string;
  readonly signal?: AbortSignal;
}): ClientProtocolTransport => ({
  request: async (message) => {
    if (signalAborted(input.signal)) throw abortedRequest(input.signal?.reason);
    let record;
    try {
      record = await (input.signal
        ? Effect.runPromise(input.trustRecordReader.read(), { signal: input.signal })
        : Effect.runPromise(input.trustRecordReader.read()));
    } catch (cause) {
      if (signalAborted(input.signal)) throw abortedRequest(input.signal?.reason ?? cause);
      throw new ClientProtocolError({
        status: 0,
        code: 'INSTALLATION_TRUST_UNAVAILABLE',
        message: 'installation trust record is unavailable',
        cause,
      });
    }
    return new Promise<ClientProtocolTransportResponse>((resolve, reject) => {
      if (signalAborted(input.signal)) {
        reject(abortedRequest(input.signal?.reason));
        return;
      }
      const raw = connectNet(input.socketPath);
      const socket = connectTls({
        socket: raw,
        servername: input.serverName ?? 'stendar.localhost',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
        rejectUnauthorized: false,
      });
      let settled = false;
      let phase: ExchangePhase = 'connecting';
      const onAbort = (): void => {
        fail(abortedRequest(input.signal?.reason));
      };
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        stopping?.[Symbol.dispose]();
        action();
      };
      const fail = (cause: unknown): void => {
        finish(() => {
          socket.destroy();
          raw.destroy();
          reject(cause);
        });
      };
      const stopping =
        input.signal === undefined ? undefined : addAbortListener(input.signal, onAbort);
      if (signalAborted(input.signal)) {
        onAbort();
        return;
      }
      const lost = (cause: unknown): void => {
        fail(transportFailure(phase, cause));
      };
      raw.once('connect', () => {
        if (phase === 'connecting') phase = 'handshaking';
      });
      raw.once('error', lost);
      socket.once('error', lost);
      const unsent = (
        reason: ClientProtocolTransportNotSent['reason'],
        cause: unknown,
      ): ClientProtocolError | ClientProtocolTransportNotSent =>
        cause instanceof ClientProtocolError
          ? cause
          : new ClientProtocolTransportNotSent({ reason, cause });
      const pinnedPeer = (): boolean =>
        socket.getProtocol() === 'TLSv1.3' &&
        socket.alpnProtocol === CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL &&
        fingerprintPeer(socket.getPeerCertificate(true)) === record.publicKeyFingerprint;
      socket.once('secureConnect', () => {
        let request: Buffer;
        try {
          if (!pinnedPeer()) {
            fail(
              new ClientProtocolError({
                status: 0,
                code: 'INSTALLATION_IDENTITY_MISMATCH',
                message: 'installation certificate does not match the trust record',
              }),
            );
            return;
          }
        } catch (cause) {
          fail(unsent('tls', cause));
          return;
        }
        try {
          request = encodeRequest(message, input.credential);
        } catch (cause) {
          fail(unsent('request_invalid', cause));
          return;
        }
        phase = 'sent';
        socket.write(request);
      });
      void receiveResponse(socket).then(
        (response) => finish(() => resolve(response)),
        (cause) => {
          if (phase !== 'sent' && cause instanceof Error) {
            fail(
              new ClientProtocolError({
                status: 0,
                code: 'INSTALLATION_IDENTITY_MISMATCH',
                message: 'installation TLS connection was rejected before protocol data',
                cause,
              }),
            );
            return;
          }
          fail(cause);
        },
      );
    });
  },
});
