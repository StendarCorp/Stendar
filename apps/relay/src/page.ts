import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const PAGE_CONTENT_SECURITY_POLICY =
  "default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const PAGE_HEADERS = {
  'Content-Security-Policy': PAGE_CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-cache',
} as const;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

const MISSING_FILE_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'ENAMETOOLONG']);

const errorCode = (cause: unknown): string | undefined =>
  cause instanceof Error && 'code' in cause ? String(cause.code) : undefined;

const isMissingFile = (cause: unknown): boolean => MISSING_FILE_CODES.has(errorCode(cause) ?? '');

type PageLookup =
  | { readonly kind: 'file'; readonly path: string; readonly size: number }
  | { readonly kind: 'missing' }
  | { readonly kind: 'bad-path' };

const requestUrl = (request: IncomingMessage): URL | null =>
  URL.parse(request.url ?? '/', 'http://relay.invalid');

export const requestPathname = (request: IncomingMessage): string | undefined =>
  requestUrl(request)?.pathname;

export const requestQuery = (request: IncomingMessage): string => requestUrl(request)?.search ?? '';

const lookUp = async (directory: string, request: IncomingMessage): Promise<PageLookup> => {
  const encoded = requestPathname(request);
  if (encoded === undefined) return { kind: 'bad-path' };
  let pathname: string;
  try {
    pathname = decodeURIComponent(encoded);
  } catch (cause) {
    if (cause instanceof URIError) return { kind: 'bad-path' };
    throw cause;
  }
  const segments = (pathname.endsWith('/') ? `${pathname}index.html` : pathname)
    .split('/')
    .filter((segment) => segment !== '');
  if (segments.some((segment) => segment.startsWith('.') || segment.includes('\0'))) {
    return { kind: 'missing' };
  }
  try {
    const root = await realpath(directory);
    const path = await realpath(resolve(root, ...segments));
    if (!path.startsWith(`${root}${sep}`)) return { kind: 'missing' };
    const file = await stat(path);
    return file.isFile() ? { kind: 'file', path, size: file.size } : { kind: 'missing' };
  } catch (cause) {
    if (isMissingFile(cause)) return { kind: 'missing' };
    throw cause;
  }
};

export const servePage = async (
  directory: string | undefined,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> => {
  for (const [name, value] of Object.entries(PAGE_HEADERS)) response.setHeader(name, value);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  const found =
    directory === undefined ? ({ kind: 'missing' } as const) : await lookUp(directory, request);
  if (found.kind !== 'file') {
    response.writeHead(found.kind === 'bad-path' ? 400 : 404).end();
    return;
  }
  const headers = {
    'Content-Type': CONTENT_TYPES[extname(found.path)] ?? 'application/octet-stream',
    'Content-Length': found.size,
  };
  if (request.method === 'HEAD' || found.size === 0) {
    response.writeHead(200, headers).end();
    return;
  }
  const body = createReadStream(found.path, { end: found.size - 1 });
  await once(body, 'open');
  response.writeHead(200, headers);
  const stop = (): void => {
    body.destroy();
  };
  request.socket.once('close', stop);
  if (request.socket.destroyed) stop();
  try {
    await pipeline(body, response, { end: false });
  } catch (cause) {
    if (errorCode(cause) !== 'ERR_STREAM_PREMATURE_CLOSE') throw cause;
    return;
  } finally {
    request.socket.off('close', stop);
  }
  if (body.bytesRead < found.size) response.destroy();
  else response.end();
};
