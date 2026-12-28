import * as z from 'zod/mini';

const ReplyHeadSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.string(),
  method: z.optional(z.undefined()),
});

const ToolResultSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal('ui/notifications/tool-result'),
  params: z.unknown(),
});

export type HostRequest = (
  method: string,
  params: Readonly<Record<string, unknown>>,
  replied: (reply: unknown) => void,
) => void;

export interface Host {
  readonly request: HostRequest;
  readonly notify: (method: string, params: Readonly<Record<string, unknown>>) => void;
}

const freshId = (): string =>
  [...crypto.getRandomValues(new Uint32Array(4))].map((word) => word.toString(36)).join('-');

export const connectHost = (showToolResult: (result: unknown) => void): Host => {
  const waiting = new Map<string, (reply: unknown) => void>();
  const post = (message: Readonly<Record<string, unknown>>) =>
    window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  window.addEventListener('message', ({ source, data }: MessageEvent<unknown>) => {
    if (source !== window.parent) return;
    const reply = ReplyHeadSchema.safeParse(data);
    if (reply.success) {
      const replied = waiting.get(reply.data.id);
      waiting.delete(reply.data.id);
      replied?.(data);
      return;
    }
    const notice = ToolResultSchema.safeParse(data);
    if (notice.success) showToolResult(notice.data.params);
  });
  return {
    request: (method, params, replied) => {
      const id = freshId();
      waiting.set(id, replied);
      post({ id, method, params });
    },
    notify: (method, params) => post({ method, params }),
  };
};
