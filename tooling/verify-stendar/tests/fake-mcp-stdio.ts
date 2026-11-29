import { closeSync, openSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { Schema } from 'effect';

const requestMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.Unknown),
  method: Schema.optionalKey(Schema.Unknown),
  params: Schema.optionalKey(
    Schema.Struct({ protocolVersion: Schema.optionalKey(Schema.Unknown) }),
  ),
});

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function terminalProbe(): unknown {
  try {
    closeSync(openSync('/dev/tty', 'r+'));
    return 'opened';
  } catch (error) {
    return errorCode(error) ?? 'unknown';
  }
}

function respond(id: unknown, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const message = Schema.decodeUnknownSync(requestMessage)(JSON.parse(line));
  if (message.id === undefined) return;
  if (message.method === 'initialize') {
    respond(message.id, {
      protocolVersion: message.params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-mcp-stdio', version: '1.0.0' },
    });
    return;
  }
  if (message.method === 'tools/list') {
    respond(message.id, {
      tools: [{ name: 'stendar_capabilities', inputSchema: { type: 'object' } }],
    });
    return;
  }
  if (message.method === 'tools/call') {
    const text = JSON.stringify({
      pid: process.pid,
      terminal: terminalProbe(),
      environment: Object.keys(process.env).sort(),
    });
    respond(message.id, { content: [{ type: 'text', text }] });
    return;
  }
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })}\n`,
  );
});
