import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

export interface WebRequestOptions {
  readonly maximumBytes: number;
  readonly signal: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
  readonly redirects?: number;
  readonly trustRoots?: readonly string[];
  readonly allowHttp?: boolean;
}

export type WebRequest = (url: string | URL, options: WebRequestOptions) => Promise<Response>;

export class WebResponseTooLarge extends Error {
  constructor(url: URL, maximumBytes: number) {
    super(`${url.href} answered with more than ${String(maximumBytes)} bytes`);
    this.name = 'WebResponseTooLarge';
  }
}

const redirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const bodilessStatuses: ReadonlySet<number> = new Set([204, 205]);

const answerFrom = (
  url: URL,
  { allowHttp = false, headers, signal, trustRoots }: WebRequestOptions,
): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const settings = { headers: { 'user-agent': 'node', ...headers }, signal };
    const sent =
      url.protocol === 'http:' && allowHttp
        ? httpRequest(url, settings, resolve)
        : httpsRequest(
            url,
            {
              ...settings,
              ...(trustRoots === undefined ? {} : { ca: [...trustRoots] }),
              rejectUnauthorized: true,
            },
            resolve,
          );
    sent.on('error', reject).end();
  });

const bodyOf = async (
  answer: IncomingMessage,
  url: URL,
  maximumBytes: number,
): Promise<Uint8Array<ArrayBuffer>> => {
  if (Number(answer.headers['content-length'] ?? '0') > maximumBytes) {
    answer.destroy();
    throw new WebResponseTooLarge(url, maximumBytes);
  }
  const parts: AsyncIterable<Uint8Array> = answer;
  const chunks: Uint8Array[] = [];
  let received = 0;
  for await (const chunk of parts) {
    received += chunk.byteLength;
    if (received > maximumBytes) throw new WebResponseTooLarge(url, maximumBytes);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

const exchange = async (url: URL, options: WebRequestOptions): Promise<Response> => {
  const answer = await answerFrom(url, options);
  const status = answer.statusCode ?? 0;
  if (redirectStatuses.has(status)) {
    answer.destroy();
    const redirects = options.redirects ?? 0;
    const location = answer.headers.location;
    if (redirects < 1 || location === undefined)
      throw new Error('the answer is a redirect that the request does not allow');
    const next = new URL(location, url);
    return exchange(next, {
      ...options,
      redirects: redirects - 1,
      allowHttp: false,
      headers: next.origin === url.origin ? (options.headers ?? {}) : {},
    });
  }
  const ok = status >= 200 && status < 300;
  if (!ok) answer.destroy();
  return new Response(
    ok && !bodilessStatuses.has(status) ? await bodyOf(answer, url, options.maximumBytes) : null,
    {
      status,
      headers: Object.entries(answer.headersDistinct).flatMap(([name, values]) =>
        (values ?? []).map((value): [string, string] => [name, value]),
      ),
    },
  );
};

export const webRequest: WebRequest = async (url, options) => {
  const target = new URL(url);
  options.signal.throwIfAborted();
  try {
    return await exchange(target, options);
  } catch (cause) {
    options.signal.throwIfAborted();
    if (cause instanceof WebResponseTooLarge) throw cause;
    throw new TypeError(`${target.href} could not be read`, { cause });
  }
};
