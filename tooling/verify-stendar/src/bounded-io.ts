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
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (signal === undefined) return;
    if (signal.aborted) {
      finish();
      return;
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}
