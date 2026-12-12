import type { IncomingMessage, ServerResponse } from 'node:http';

const HEALTH_TARGET = '/health';
const HEALTH_BODY = 'ok\n';
const HEALTH_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Content-Length': Buffer.byteLength(HEALTH_BODY),
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  Connection: 'close',
} as const;

const isHealthCheck = ({ url, method, headers }: IncomingMessage): boolean =>
  url === HEALTH_TARGET &&
  (method === 'GET' || method === 'HEAD') &&
  headers.upgrade === undefined &&
  headers.expect === undefined &&
  headers['content-length'] === undefined &&
  headers['transfer-encoding'] === undefined;

export const answerHealthCheck = (request: IncomingMessage, response: ServerResponse): boolean => {
  if (!isHealthCheck(request)) return false;
  response.writeHead(200, HEALTH_HEADERS);
  if (request.method === 'HEAD') response.end();
  else response.end(HEALTH_BODY);
  return true;
};
