import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { phaseChildren } from './product-command.js';
import { reportedFailure } from './failure-detail.js';
import { writeEvidenceFile } from './evidence-file.js';

import { Client, ReadBuffer, serializeMessage, type Transport } from '@modelcontextprotocol/client';

export type McpProtocolRevision = '2026-07-28' | '2025-06-18';

export interface McpToolCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface McpToolCallEvidence extends McpToolCall {
  readonly isError: boolean;
  readonly structuredContent: unknown;
  readonly text: string;
  readonly textBytes: number;
}

export interface McpElicitationReply {
  readonly action: 'accept' | 'decline' | 'cancel';
  readonly content?: Readonly<Record<string, string>>;
}

export type McpAppDecision = 'approve' | 'reject';

export interface McpAppCardEvidence {
  readonly card: Readonly<Record<string, unknown>>;
  readonly tokenInModelContent: boolean;
  readonly resource: { readonly mimeType: unknown; readonly bytes: number };
  readonly answer: { readonly isError: boolean; readonly structuredContent: unknown };
}

export interface McpStdioEvidence {
  readonly protocolVersion: string | undefined;
  readonly serverVersion: ReturnType<Client['getServerVersion']>;
  readonly instructions: string | null;
  readonly tools: readonly {
    readonly name: string;
    readonly description: string | null;
    readonly inputSchema: unknown;
    readonly annotations: unknown;
    readonly ui: unknown;
  }[];
  readonly cacheHints: { readonly ttlMs: unknown; readonly cacheScope: unknown };
  readonly capabilities: {
    readonly isError: boolean;
    readonly structuredContent: unknown;
    readonly text: string;
    readonly textBytes: number;
  };
  readonly calls: readonly McpToolCallEvidence[];
  readonly elicitations: readonly unknown[];
  readonly appCards: readonly McpAppCardEvidence[];
}

const APP_CARD_META_KEY = 'stendar/approval-card';
const APP_CARD_ANSWER_TOOL = 'stendar_approval_card_answer';
const APP_CARD_URI = 'ui://stendar/approval-card';

const uiExtension = () => ({
  'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
});

const clientOptions = (protocol: McpProtocolRevision, elicits: boolean, apps: boolean) => ({
  ...(protocol === '2026-07-28'
    ? { versionNegotiation: { mode: { pin: protocol } } }
    : { supportedProtocolVersions: [protocol] }),
  capabilities: {
    ...(elicits ? { elicitation: { form: {} } } : {}),
    ...(apps ? { extensions: uiExtension() } : {}),
  },
});

const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;

const appCardOf = (meta: unknown) => {
  const card = recordOf(recordOf(meta)?.[APP_CARD_META_KEY]);
  if (card === undefined) return undefined;
  const { token, ...shown } = card;
  return { token, shown };
};

const answerAppCard = async (
  client: Client,
  shownTo: { readonly meta: unknown; readonly modelContent: string },
  decision: McpAppDecision,
): Promise<McpAppCardEvidence | undefined> => {
  const card = appCardOf(shownTo.meta);
  if (card === undefined) return undefined;
  const read = await client.readResource({ uri: APP_CARD_URI });
  const resource = recordOf(read.contents[0]);
  const html = resource?.text;
  const answered = await client.callTool({
    name: APP_CARD_ANSWER_TOOL,
    arguments: {
      card: card.token,
      actionId: card.shown.actionId,
      planDigest: card.shown.planDigest,
      materialDigest: card.shown.materialDigest,
      decision,
    },
  });
  return {
    card: card.shown,
    tokenInModelContent:
      typeof card.token === 'string' && shownTo.modelContent.includes(card.token),
    resource: {
      mimeType: resource?.mimeType ?? null,
      bytes: typeof html === 'string' ? Buffer.byteLength(html, 'utf8') : 0,
    },
    answer: {
      isError: answered.isError === true,
      structuredContent: answered.structuredContent ?? null,
    },
  };
};

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .flatMap((block: unknown) =>
          typeof block === 'object' &&
          block !== null &&
          'type' in block &&
          block.type === 'text' &&
          'text' in block &&
          typeof block.text === 'string'
            ? [block.text]
            : [],
        )
        .join('')
    : '';

const closeGraceMs = 2_000;

const exitedWithin = (exited: Promise<void>, ms: number): Promise<boolean> =>
  Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), ms).unref();
    }),
  ]);

function detachedStdioTransport(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly onStderr: (chunk: Buffer) => void;
  readonly signal: AbortSignal;
}): Transport & { pids: () => readonly (number | undefined)[] } {
  const readBuffer = new ReadBuffer();
  let child: ChildProcessWithoutNullStreams | undefined;
  let closing: Promise<void> | undefined;
  const close = async () => {
    const running = child;

    readBuffer.clear();
    if (!running) return;
    const exited = new Promise<void>((resolve) => {
      running.once('close', () => resolve());
    });
    running.stdin.end();
    if (await exitedWithin(exited, closeGraceMs)) return;
    running.kill('SIGTERM');
    if (await exitedWithin(exited, closeGraceMs)) return;
    running.kill('SIGKILL');
    await exited;
  };
  const transport: Transport & { pids: () => readonly (number | undefined)[] } = {
    pids: () => [child?.pid],
    start: () =>
      new Promise<void>((resolve, reject) => {
        input.signal.throwIfAborted();
        if (closing) throw new Error('MCP stdio transport already closed');
        const started = spawn(input.command, [...input.args], {
          cwd: input.cwd,
          env: input.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        });
        child = started;
        started.once('error', (error) => {
          reject(error);
          transport.onerror?.(error);
        });
        started.once('spawn', () => resolve());
        started.once('close', () => {
          if (child === started) child = undefined;
          transport.onclose?.();
        });
        started.stdin.on('error', (error) => transport.onerror?.(error));
        started.stderr.on('data', input.onStderr);
        started.stdout.on('data', (chunk: Buffer) => {
          try {
            readBuffer.append(chunk);
            for (
              let message = readBuffer.readMessage();
              message !== null;
              message = readBuffer.readMessage()
            ) {
              transport.onmessage?.(message);
            }
          } catch (error) {
            transport.onerror?.(
              error instanceof Error ? error : new Error('MCP stdio message was unreadable'),
            );
          }
        });
      }),
    send: (message) =>
      new Promise<void>((resolve, reject) => {
        if (!child || closing) {
          reject(new Error('MCP stdio child is not running'));
          return;
        }
        child.stdin.write(serializeMessage(message), (error) =>
          error ? reject(error) : resolve(),
        );
      }),
    close: () => (closing ??= close()),
  };
  return transport;
}

interface McpStdioLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly protocol: McpProtocolRevision;
  readonly stderrPath: string;
  readonly signal: AbortSignal;
}

interface ConnectedClient {
  readonly client: Client;
  readonly elicitations: readonly unknown[];
  readonly close: () => Promise<void>;
}

async function connectedClient(
  input: McpStdioLaunch,
  handlers: { readonly elicitationReply?: McpElicitationReply; readonly apps: boolean },
): Promise<ConnectedClient> {
  const env = Object.fromEntries(
    Object.entries(input.env).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]],
    ),
  );
  const stderrChunks: Buffer[] = [];
  const phase = phaseChildren.getStore();
  const signal = phase ? AbortSignal.any([input.signal, phase.signal]) : input.signal;
  signal.throwIfAborted();
  const transport = detachedStdioTransport({
    signal,
    command: input.command,
    args: input.args,
    env,
    cwd: input.cwd,
    onStderr: (chunk) => {
      stderrChunks.push(chunk);
    },
  });
  const { elicitationReply } = handlers;
  const elicitations: unknown[] = [];
  const client = new Client(
    { name: 'verify-stendar', version: '1.0.0' },
    clientOptions(input.protocol, elicitationReply !== undefined, handlers.apps),
  );
  if (elicitationReply !== undefined) {
    client.setRequestHandler('elicitation/create', (request) => {
      elicitations.push(request.params);
      return elicitationReply.content === undefined
        ? { action: elicitationReply.action }
        : { action: elicitationReply.action, content: { ...elicitationReply.content } };
    });
  }
  const writeStderr = AsyncLocalStorage.bind(writeEvidenceFile);
  const disconnect = async () => {
    stopping[Symbol.dispose]();
    try {
      await client.close();
    } finally {
      await transport.close();
    }
    try {
      writeStderr(input.stderrPath, Buffer.concat(stderrChunks));
      return undefined;
    } catch (cause) {
      return { evidenceError: reportedFailure('The verifier could not write evidence', { cause }) };
    }
  };
  let closing: ReturnType<typeof disconnect> | undefined;
  const settle = () => (closing ??= disconnect());
  const close = async () => {
    const failure = await settle();
    if (failure) throw failure.evidenceError;
  };
  phase?.children.add({ close: settle, pids: transport.pids });
  const stopping = addAbortListener(signal, () => {
    void close().catch(() => undefined);
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await close();
    throw error;
  }
  return { client, elicitations, close };
}

const answeredCall = async (client: Client, call: McpToolCall) => {
  const answered = await client.callTool({ name: call.name, arguments: { ...call.arguments } });
  const text = textOf(answered.content);
  const evidence: McpToolCallEvidence = {
    ...call,
    isError: answered.isError === true,
    structuredContent: answered.structuredContent ?? null,
    text,
    textBytes: Buffer.byteLength(text, 'utf8'),
  };
  return { answered, evidence };
};

export interface McpStdioSession {
  callTool(call: McpToolCall): Promise<McpToolCallEvidence>;
  close(): Promise<void>;
}

export async function openMcpStdioSession(input: McpStdioLaunch): Promise<McpStdioSession> {
  const { client, close } = await connectedClient(input, { apps: false });
  return {
    callTool: async (call) => (await answeredCall(client, call)).evidence,
    close,
  };
}

export async function driveMcpStdio(
  input: McpStdioLaunch & {
    readonly calls?: readonly McpToolCall[];
    readonly elicitationReply?: McpElicitationReply;
    readonly appDecision?: McpAppDecision;
    readonly outputPath: string;
  },
): Promise<McpStdioEvidence> {
  const { elicitationReply, appDecision } = input;
  const { client, elicitations, close } = await connectedClient(input, {
    ...(elicitationReply === undefined ? {} : { elicitationReply }),
    apps: appDecision !== undefined,
  });
  try {
    const listed: Awaited<ReturnType<Client['listTools']>> & {
      readonly ttlMs?: unknown;
      readonly cacheScope?: unknown;
    } = await client.listTools();
    const called = await client.callTool({ name: 'stendar_capabilities', arguments: {} });
    const text = textOf(called.content);
    const calls: McpToolCallEvidence[] = [];
    const appCards: McpAppCardEvidence[] = [];
    for (const call of input.calls ?? []) {
      const { answered, evidence: callEvidence } = await answeredCall(client, call);
      calls.push(callEvidence);
      const appCard =
        appDecision === undefined
          ? undefined
          : await answerAppCard(
              client,
              {
                meta: answered._meta,
                modelContent: `${callEvidence.text}${JSON.stringify(answered.structuredContent ?? null)}`,
              },
              appDecision,
            );
      if (appCard !== undefined) appCards.push(appCard);
    }
    const evidence: McpStdioEvidence = {
      protocolVersion: client.getNegotiatedProtocolVersion(),
      serverVersion: client.getServerVersion(),
      instructions: client.getInstructions() ?? null,
      tools: listed.tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? null,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
        ui: recordOf(tool._meta)?.ui ?? null,
      })),
      cacheHints: { ttlMs: listed.ttlMs ?? null, cacheScope: listed.cacheScope ?? null },
      capabilities: {
        isError: called.isError === true,
        structuredContent: called.structuredContent ?? null,
        text,
        textBytes: Buffer.byteLength(text, 'utf8'),
      },
      calls,
      elicitations,
      appCards,
    };
    writeEvidenceFile(input.outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
    return evidence;
  } finally {
    await close();
  }
}
