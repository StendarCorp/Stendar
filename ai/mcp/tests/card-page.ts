import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { z } from 'zod';

import { APP_CARD_HTML } from '../src/approval-card-app.js';

class PageNode {
  className = '';
  textContent = '';
  type = '';
  disabled = false;
  children: PageNode[] = [];
  private readonly clicks: ((event: { readonly detail: number }) => void)[] = [];
  readonly tag: string;

  constructor(tag: string) {
    this.tag = tag;
  }

  append(...nodes: PageNode[]) {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: PageNode[]) {
    this.children = [...nodes];
  }

  addEventListener(_type: string, listener: (event: { readonly detail: number }) => void) {
    this.clicks.push(listener);
  }

  click(clicksInARow = 1) {
    if (this.disabled) return;
    for (const listener of this.clicks) listener({ detail: clicksInARow });
  }

  text(): string {
    return [this.textContent, ...this.children.map((child) => child.text())].join(' ').trim();
  }

  find(predicate: (node: PageNode) => boolean): PageNode[] {
    return [
      ...(predicate(this) ? [this] : []),
      ...this.children.flatMap((child) => child.find(predicate)),
    ];
  }
}

type PageEvent = { readonly source: unknown; readonly data: unknown };

const PageMessageSchema = z.looseObject({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown(),
});

const ToolCallParamsSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()),
});

interface PageToolCall {
  readonly id: string | number | undefined;
  readonly params: z.infer<typeof ToolCallParamsSchema>;
}

export interface CardPageHost {
  readonly toolResult: unknown;
  readonly answersInitialize?: boolean;
  readonly called: (call: PageToolCall, deliver: (message: unknown) => void) => void;
}

export const toolResultNotice = (params: unknown) => ({
  jsonrpc: '2.0',
  method: 'ui/notifications/tool-result',
  params,
});

const pageScript = (html: string) => {
  const tags = html.toLowerCase();
  const opened = tags.indexOf('<script>');
  const closed = tags.indexOf('</script', opened);
  if (opened === -1 || closed === -1) throw new Error('expected the card page script');
  return html.slice(opened + '<script>'.length, closed);
};

export const openCardPage = (host: CardPageHost) => {
  const script = pageScript(APP_CARD_HTML);
  const root = new PageNode('main');
  const listeners: ((event: PageEvent) => void)[] = [];
  const posted: string[] = [];
  const messages: unknown[] = [];
  const calls: PageToolCall[] = [];
  const initializeIds: unknown[] = [];
  const deliverFrom = (source: unknown, data: unknown) => {
    for (const listener of listeners) listener({ source, data });
  };
  const deliver = (data: unknown) => deliverFrom(parent, data);
  const parent = {
    postMessage: (raw: unknown) => {
      const message = PageMessageSchema.parse(raw);
      posted.push(message.method ?? 'response');
      messages.push(raw);
      if (message.method === 'ui/initialize') {
        initializeIds.push(message.id);
        if (host.answersInitialize === false) return;
        deliver({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2026-01-26' } });
      }
      if (message.method === 'ui/notifications/initialized') {
        deliver(toolResultNotice(host.toolResult));
      }
      if (message.method === 'tools/call') {
        const call = { id: message.id, params: ToolCallParamsSchema.parse(message.params) };
        calls.push(call);
        host.called(call, deliver);
      }
    },
  };
  const window = {
    parent,
    addEventListener: (_type: string, listener: (event: PageEvent) => void) => {
      listeners.push(listener);
    },
  };
  const document = {
    getElementById: () => root,
    querySelector: () => root,
    createElement: (tag: string) => new PageNode(tag),
    documentElement: { scrollWidth: 320, scrollHeight: 480 },
  };
  runInNewContext(script, { window, document, crypto: webcrypto });
  const button = (answer: string) => {
    const [found] = root.find((node) => node.tag === 'button' && node.className === answer);
    if (found === undefined) throw new Error(`expected a ${answer} button`);
    return found;
  };
  const statusText = () =>
    root
      .find((node) => node.className.startsWith('status'))
      .map((node) => node.textContent)
      .join(' ');
  return { root, posted, messages, calls, initializeIds, deliver, deliverFrom, button, statusText };
};
