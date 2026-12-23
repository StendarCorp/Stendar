import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { useNetworkSettings } from './network-settings.ts';

const exitCodes = { passing: 1, final: 20 } as const;

export const isFinal = (code: unknown): boolean => code === exitCodes.final;

const settingsAdvice =
  '. If this computer needs a proxy or its own certificates, set https_proxy or CURL_CA_BUNDLE, because .curlrc is not read here';

const endWith = (ending: keyof typeof exitCodes, reason: string): never => {
  writeSync(2, `${reason}\n`);
  process.exit(exitCodes[ending]);
};

const endWithStatus = (sender: 'server' | 'proxy', status: number): never =>
  endWith(
    status === 408 || status === 429 || status >= 500 ? 'passing' : 'final',
    `the ${sender} answered HTTP ${status}`,
  );

const reasonOf = (failure: unknown): string => {
  if (!(failure instanceof Error)) return String(failure);
  if (failure.cause !== undefined) return reasonOf(failure.cause);
  return failure.message || ('code' in failure ? String(failure.code) : failure.name);
};

const refusedTunnel = /^Proxy response \((?<status>\d{3})\)/u;

const receive = async (url: string, stallSeconds: number): Promise<Buffer> => {
  let answered = false;
  const endPassing = (reason: string): never =>
    endWith('passing', answered ? reason : reason + settingsAdvice);
  const stall = setTimeout(
    () => endPassing(`the server sent nothing for ${stallSeconds} seconds`),
    stallSeconds * 1000,
  );
  try {
    const response = await fetch(url);
    answered = true;
    if (!response.ok) endWithStatus('server', response.status);
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body ?? []) {
      stall.refresh();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (failure) {
    const reason = reasonOf(failure);
    const status = refusedTunnel.exec(reason)?.groups?.status;
    return status === undefined ? endPassing(reason) : endWithStatus('proxy', Number(status));
  } finally {
    clearTimeout(stall);
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, stallSeconds, secondsLeft] = process.argv.slice(2);
  setTimeout(() => process.exit(exitCodes.passing), Number(secondsLeft) * 1000).unref();
  try {
    useNetworkSettings();
  } catch (failure) {
    endWith('final', reasonOf(failure));
  }
  process.stdout.write(await receive(String(url), Number(stallSeconds)), () => process.exit());
}
