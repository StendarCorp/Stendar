import { addAbortListener } from 'node:events';

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  const end = performance.now() + milliseconds;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopping: Disposable | undefined;
    const finish = () => {
      clearTimeout(timer);
      stopping?.[Symbol.dispose]();
      resolve();
    };
    const rest = () => {
      const left = end - performance.now();
      if (signal?.aborted !== true && (timer === undefined || left > 0))
        timer = setTimeout(rest, Math.max(left, 0));
      else finish();
    };
    rest();
    if (timer !== undefined && signal !== undefined) stopping = addAbortListener(signal, finish);
  });
}

type Limit =
  | { readonly within: number; readonly tries?: number }
  | { readonly within?: never; readonly tries: number };

type Wait = Limit & { readonly pause: number; readonly signal?: AbortSignal | undefined };

export async function lookUntil<Seen>(
  look: () => Seen | Promise<Seen>,
  found: (seen: Seen) => boolean,
  { within = Infinity, tries = Infinity, pause, signal }: Wait,
): Promise<Seen> {
  const end = performance.now() + within;
  for (let made = 1; ; made += 1) {
    const last = made >= tries || performance.now() >= end;
    const seen = await look();
    if (last || found(seen)) return seen;
    await delay(Math.min(pause, end - performance.now()), signal);
    if (signal?.aborted === true) return seen;
  }
}

export async function lookAfter<Seen>(
  milliseconds: number,
  look: () => Seen | Promise<Seen>,
  signal?: AbortSignal,
): Promise<Seen> {
  await delay(milliseconds, signal);
  return look();
}

export type Ended<Value> =
  | { readonly kind: 'value'; readonly value: Value }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'stopped' };

export async function within<Value>(
  work: Promise<Value>,
  milliseconds: number,
  signal?: AbortSignal,
): Promise<Ended<Value>> {
  const settled = new AbortController();
  const ending = signal === undefined ? settled.signal : AbortSignal.any([settled.signal, signal]);
  try {
    return await Promise.race([
      work.then((value) => ({ kind: 'value' as const, value })),
      delay(milliseconds, ending).then(() => ({
        kind: signal?.aborted === true ? ('stopped' as const) : ('timeout' as const),
      })),
    ]);
  } finally {
    settled.abort();
  }
}
