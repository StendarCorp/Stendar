import { addAbortListener } from 'node:events';

export async function readBoundedResponse(
  response: Response,
  maximumBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < maximumBytes) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel();
      throw new Error('response exceeded the byte limit');
    }
    chunks.push(step.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      stopping?.[Symbol.dispose]();
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const stopping = signal === undefined ? undefined : addAbortListener(signal, finish);
  });
}
