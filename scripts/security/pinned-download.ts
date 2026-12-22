import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setGlobalProxyFromEnv } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface PinnedFile {
  readonly url: string;
  readonly sha256: string;
}

const limitNames = ['attempts', 'stallSeconds', 'totalSeconds', 'setupSeconds'] as const;

export type DownloadLimits = Readonly<Record<(typeof limitNames)[number], number>>;

const isDownloadLimits = (value: unknown): value is DownloadLimits =>
  typeof value === 'object' &&
  value !== null &&
  limitNames.every((name) => {
    const limit: unknown = Reflect.get(value, name);
    return typeof limit === 'number' && limit > 0;
  });

const readLimits = (): DownloadLimits => {
  const limits: unknown = JSON.parse(
    readFileSync(new URL('./download-limits.json', import.meta.url), 'utf8'),
  );
  if (!isDownloadLimits(limits)) {
    throw new Error(
      `scripts/security/download-limits.json must give a positive number for each of ${limitNames.join(', ')}`,
    );
  }
  return limits;
};

export const downloadLimits = readLimits();

const milliseconds = (seconds: number): number => seconds * 1000;

const passingStatus = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

const droppedConnectionCodes: ReadonlySet<unknown> = new Set([
  'EAI_AGAIN',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

class PassingFailure extends Error {}

const causeOf = (failure: unknown): unknown =>
  failure instanceof Error && failure.cause !== undefined ? causeOf(failure.cause) : failure;

const codeOf = (failure: unknown): unknown => {
  const cause = causeOf(failure);
  return cause instanceof Error && 'code' in cause ? cause.code : undefined;
};

const reasonOf = (failure: unknown): string => {
  const cause = causeOf(failure);
  return cause instanceof Error ? cause.message || String(codeOf(failure)) : String(cause);
};

const refusedTunnel = /^Proxy response \((?<status>\d{3})\)/u;

const refusalFrom = (sender: string, status: number): Error => {
  const refusal = `the ${sender} answered HTTP ${status}`;
  return passingStatus(status) ? new PassingFailure(refusal) : new Error(refusal);
};

const receive = async (
  url: string,
  stallSeconds: number,
  deadline: AbortSignal,
): Promise<Buffer> => {
  const request = new AbortController();
  let stalled = false;
  const timer = setTimeout(() => {
    stalled = true;
    request.abort();
  }, milliseconds(stallSeconds));
  try {
    const response = await fetch(url, { signal: AbortSignal.any([request.signal, deadline]) });
    if (!response.ok) throw refusalFrom('server', response.status);
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body ?? []) {
      timer.refresh();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (failure) {
    if (stalled) {
      throw new PassingFailure(`the server sent nothing for ${stallSeconds} seconds`);
    }
    const reason = reasonOf(failure);
    const status = refusedTunnel.exec(reason)?.groups?.status;
    if (status !== undefined) throw refusalFrom('proxy', Number(status));
    if (droppedConnectionCodes.has(codeOf(failure))) throw new PassingFailure(reason);
    throw failure;
  } finally {
    clearTimeout(timer);
    request.abort();
  }
};

const receiveWithRetries = async (
  url: string,
  { attempts, stallSeconds, totalSeconds }: DownloadLimits,
): Promise<Buffer> => {
  const deadline = AbortSignal.timeout(milliseconds(totalSeconds));
  let failure: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      if (attempt > 0) {
        await pause(milliseconds(2 ** (attempt - 1)), undefined, { signal: deadline });
      }
      return await receive(url, stallSeconds, deadline);
    } catch (cause) {
      if (deadline.aborted) {
        throw new Error(
          `${url} was not downloaded: it did not finish within ${totalSeconds} seconds`,
          { cause },
        );
      }
      failure = cause;
      if (!(cause instanceof PassingFailure)) break;
    }
  }
  throw new Error(`${url} was not downloaded: ${reasonOf(failure)}`, { cause: failure });
};

export const downloadPinned = async (
  { url, sha256 }: PinnedFile,
  limits: DownloadLimits = downloadLimits,
): Promise<Buffer> => {
  const received = await receiveWithRetries(url, limits);
  const digest = createHash('sha256').update(received).digest('hex');
  if (digest !== sha256) {
    throw new Error(
      `${url} was refused: its SHA-256 is ${digest}, not the pinned ${sha256}. Do not change the pin to match; ask a maintainer to check the release`,
    );
  }
  return received;
};

export const runProgram = (
  file: string,
  args: readonly string[],
  {
    timeoutSeconds = 0,
    ...options
  }: { readonly env: NodeJS.ProcessEnv; readonly cwd?: string; readonly timeoutSeconds?: number },
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { ...options, timeout: milliseconds(timeoutSeconds) },
      (failure, stdout, stderr) => {
        if (failure === null) {
          resolve(stdout);
          return;
        }
        const reason =
          failure.killed === true
            ? `it took longer than ${timeoutSeconds} seconds`
            : stderr.trim() || failure.message;
        reject(new Error(reason, { cause: failure }));
      },
    );
  });

export const savePinned = async (
  { url, sha256 }: PinnedFile,
  destination: string,
  env: NodeJS.ProcessEnv,
): Promise<void> => {
  await runProgram(process.execPath, [fileURLToPath(import.meta.url), url, sha256, destination], {
    env,
  });
};

const proxyFor = (env: NodeJS.ProcessEnv, scheme: 'http' | 'https'): string | undefined => {
  const names = [`${scheme}_proxy`, `${scheme.toUpperCase()}_PROXY`, 'all_proxy', 'ALL_PROXY'];
  const name = names.find((candidate) => env[candidate]);
  if (name === undefined) return undefined;
  const value = String(env[name]);
  const proxy = (value.includes('://') ? value : `http://${value}`).replace(
    /^socks5h:/iu,
    'socks5:',
  );
  if (!/^(?:https?|socks5):/iu.test(proxy) || !URL.canParse(proxy)) {
    throw new Error(
      `${name} names a proxy that cannot be used here. Set it to an http://, https:// or socks5:// address`,
    );
  }
  return proxy;
};

const useNetworkSettings = (env: NodeJS.ProcessEnv): void => {
  setGlobalProxyFromEnv({
    http_proxy: proxyFor(env, 'http'),
    https_proxy: proxyFor(env, 'https'),
    no_proxy: env.no_proxy || env.NO_PROXY,
  });
  setDefaultCACertificates([
    ...new Set([...getCACertificates('default'), ...getCACertificates('system')]),
    ...(env.CURL_CA_BUNDLE ? [readFileSync(env.CURL_CA_BUNDLE, 'utf8')] : []),
  ]);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, sha256, destination] = process.argv.slice(2);
  if (url === undefined || sha256 === undefined || destination === undefined) {
    throw new Error('Usage: pinned-download.ts <url> <sha256> <destination>');
  }
  try {
    useNetworkSettings(process.env);
    writeFileSync(destination, await downloadPinned({ url, sha256 }), { flag: 'wx' });
  } catch (failure) {
    process.stderr.write(`${failure instanceof Error ? failure.message : String(failure)}\n`);
    process.exitCode = 1;
  }
}
