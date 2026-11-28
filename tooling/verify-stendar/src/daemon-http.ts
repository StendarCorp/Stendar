import { z } from 'zod';

import { readBoundedResponse } from './bounded-io.js';

const maximumBodyBytes = 65_536;

export const healthSchema = z.object({
  status: z.string(),
  startupNonce: z.string(),
});

export type DaemonHealth = z.infer<typeof healthSchema>;

export type DaemonHealthRead =
  | { readonly kind: 'health'; readonly health: DaemonHealth }
  | { readonly kind: 'unanswered' }
  | { readonly kind: 'malformed' };

const healthOf = (text: string): DaemonHealthRead => {
  try {
    return { kind: 'health', health: healthSchema.parse(JSON.parse(text)) };
  } catch {
    return { kind: 'malformed' };
  }
};

export async function readDaemonHealth(
  baseUrl: string,
  signal: AbortSignal,
): Promise<DaemonHealthRead> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_000);
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  let text: string;
  try {
    const response = await fetch(`${baseUrl}/local/health`, { signal: controller.signal });
    if (!response.ok) return { kind: 'unanswered' };
    text = await readBoundedResponse(response, maximumBodyBytes);
  } catch {
    return { kind: 'unanswered' };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
  return healthOf(text);
}

export async function readUnauthenticatedStatus(
  baseUrl: string,
  signal: AbortSignal,
): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(`${baseUrl}/local/capabilities`, { signal: controller.signal });
    await readBoundedResponse(response, maximumBodyBytes);
    return response.status;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

const tokenResponseSchema = z.object({
  token: z.string(),
  tokenId: z.string(),
});

const healthCheckSchema = z.object({
  ready: z.boolean(),
  diagnostics: z.unknown().optional(),
});

export async function requestDaemonJson(input: {
  readonly baseUrl: string;
  readonly path: string;
  readonly token: string;
  readonly signal: AbortSignal;
  readonly method?: 'GET' | 'POST';
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
}): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const onAbort = () => controller.abort();
  input.signal.addEventListener('abort', onAbort, { once: true });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(input.query ?? {})) {
    if (value !== undefined && value.length > 0) search.set(key, value);
  }
  const encodedQuery = search.toString();
  const path = encodedQuery.length > 0 ? `${input.path}?${encodedQuery}` : input.path;
  const method = input.method ?? (input.body === undefined ? 'GET' : 'POST');
  try {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${input.token}`,
    };
    if (input.body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${input.baseUrl}${path}`, {
      method,
      headers,
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      signal: controller.signal,
    });
    const text = await readBoundedResponse(response, 1_048_576);
    if (!response.ok) {
      throw new Error(`daemon ${path} returned ${response.status}`);
    }
    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', onAbort);
  }
}

export async function postDaemonJson(input: {
  readonly baseUrl: string;
  readonly path: string;
  readonly token: string;
  readonly body: unknown;
  readonly signal: AbortSignal;
}): Promise<unknown> {
  return requestDaemonJson({ ...input, method: 'POST' });
}

export async function deleteDaemonPath(input: {
  readonly baseUrl: string;
  readonly path: string;
  readonly token: string;
  readonly signal: AbortSignal;
}): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const onAbort = () => controller.abort();
  input.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await fetch(`${input.baseUrl}${input.path}`, {
      method: 'DELETE',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${input.token}`,
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', onAbort);
  }
}

export function parseMintedToken(value: unknown): {
  readonly token: string;
  readonly tokenId: string;
} {
  return tokenResponseSchema.parse(value);
}

export function parseMcpHealth(value: unknown): {
  readonly ready: boolean;
  readonly diagnostics?: unknown;
} {
  return healthCheckSchema.parse(value);
}
