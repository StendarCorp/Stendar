import { addAbortListener } from 'node:events';

export function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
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
      if (left > 0 && signal?.aborted !== true) timer = setTimeout(rest, left);
      else finish();
    };
    rest();
    if (timer !== undefined && signal !== undefined) stopping = addAbortListener(signal, finish);
  });
}

type Limit =
  | { readonly within: number; readonly tries?: number }
  | { readonly within?: never; readonly tries: number };

export type Wait = Limit & { readonly pause: number; readonly signal?: AbortSignal | undefined };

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
