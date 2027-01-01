import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'outcome-policy(classify-lost-answers)';

function lintFiles(files: string[]) {
  const result = spawnSync('corepack', ['pnpm', 'lint', ...files], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

function lintFixture(source: string, root = 'interfaces/cli/src/integration') {
  return lintWorkspaceFixture({ parent: root, files: { 'command.ts': source } });
}

describe('integration: lost answers classified only by the shared classifier', () => {
  it.each([
    [
      'a timeout code check in a command',
      'interfaces/cli/src/integration',
      "export const lost = (error: { code: string }) => error.code === 'REQUEST_TIMEOUT';",
    ],
    [
      'a socket reset check in a command',
      'interfaces/cli/src/integration',
      "export const lost = (code: string) => 'ECONNRESET' !== code;",
    ],
    [
      'a lost-answer switch case in an MCP tool',
      'ai/mcp/src',
      "export const lost = (code: string) => { switch (code) { case 'MALFORMED_RESPONSE': return true; default: return false; } };",
    ],
    [
      'a socket code set in an MCP tool',
      'ai/mcp/src',
      "const lossCodes = new Set(['EPIPE']); export const lost = (code: string) => lossCodes.has(code);",
    ],
    [
      'a membership test against a socket code',
      'interfaces/cli/src/integration',
      "export const lost = (codes: readonly string[]) => codes.includes('ETIMEDOUT');",
    ],
    [
      'a TLS code prefix check',
      'interfaces/cli/src/integration',
      "export const lost = (code: string) => code.startsWith('ERR_SSL_');",
    ],
    [
      'an HTTP status threshold',
      'interfaces/cli/src/integration',
      'export const refused = (error: { status: number }) => error.status >= 400;',
    ],
    [
      'an HTTP status switch in an MCP tool',
      'ai/mcp/src',
      'export const lost = (response: { statusCode: number }) => { switch (response.statusCode) { case 504: return true; default: return false; } };',
    ],
    [
      'a socket code held in a constant',
      'interfaces/cli/src/integration',
      "const reset = 'ECONNRESET'; export const lost = (code: string) => code === reset;",
    ],
    [
      'a socket code in a template literal',
      'interfaces/cli/src/integration',
      'export const lost = (code: string) => code === `EPIPE`;',
    ],
    [
      'a socket code lookup object',
      'interfaces/cli/src/integration',
      'export const lost = (code: string) => code in { ECONNRESET: true };',
    ],
    [
      'an optional-chained HTTP status',
      'interfaces/cli/src/integration',
      'export const lost = (error: { response?: { status: number } }) => error.response?.status === 503;',
    ],
    [
      'a destructured HTTP status',
      'ai/mcp/src',
      'export const lost = ({ status }: { status: number }) => status === 504;',
    ],
  ])('rejects %s', (_name, root, source) => {
    const result = lintFixture(source, root);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('names the shared classifier and refuses suppression as the fix', () => {
    const result = lintFixture(
      "export const lost = (error: { code: string }) => error.code === 'REQUEST_TIMEOUT';",
    );
    expect(result.output).toContain('classifyClientProtocolFailure');
    expect(result.output).toContain('beginChange');
    expect(result.output).toContain('a suppression comment is not the fix');
  });

  it('accepts lost-answer codes in the CLI classifier module', () => {
    const result = lintFiles(['interfaces/cli/src/integration/outcome-unknown.ts']);
    expect(result.status, result.output).toBe(0);
  });

  it('accepts reporting a lost-answer code, filesystem codes and process exit status in a command', () => {
    const result = lintFixture(`
      export const report = () => ({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' });
      export const missing = (code: string) => code === 'ENOENT';
      export const exited = (run: { status: number | null }) => run.status === null;
      export const succeeded = (run: { status: number | null }) => run.status === 0;
      export const exitKind = (child: { status: number }) => {
        switch (child.status) {
          case 0:
            return 'ok';
          default:
            return 'failed';
        }
      };
    `);
    expect(result.status, result.output).toBe(0);
  });

  it('leaves transport codes to packages outside the CLI and MCP', () => {
    const result = lintFixture(
      "export const lost = (code: string) => code === 'ECONNRESET';",
      'control/src',
    );
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: operation invokes settle through one state-change type', () => {
  const invokeRule = 'outcome-policy(invoke-through-state-change)';

  it.each([
    [
      'a raw invoke in a command',
      'interfaces/cli/src/integration',
      'export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => client.invoke({});',
    ],
    [
      'a raw invoke in an MCP tool',
      'ai/mcp/src',
      'export const run = async (client: { invoke: (input: unknown) => Promise<unknown> }) => await client.invoke({});',
    ],
    [
      'a raw invoke that keeps the reply',
      'interfaces/cli/src/integration',
      'export const run = (connection: { reply: (input: unknown) => Promise<unknown> }) => connection.reply({});',
    ],
    [
      'a computed invoke',
      'interfaces/cli/src/integration',
      "export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => client['invoke']({});",
    ],
    [
      'an invoke forwarded with call',
      'interfaces/cli/src/integration',
      'export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => client.invoke.call(client, {});',
    ],
    [
      'an invoke taken out by destructuring',
      'interfaces/cli/src/integration',
      'export const run = ({ invoke }: { invoke: (input: unknown) => Promise<unknown> }) => invoke({});',
    ],
    [
      'an invoke inside a local function named settleStateChange',
      'interfaces/cli/src/integration',
      'const settleStateChange = (attempt: () => Promise<unknown>) => attempt(); export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => settleStateChange(() => client.invoke({}));',
    ],
    [
      'an invoke in the settlement rather than the attempt',
      'interfaces/cli/src/integration',
      "import { settleStateChange } from '@stendar/client-protocol'; export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => settleStateChange(async () => 1, { unknownOf: () => { void client.invoke({}); return undefined; }, requestId: () => undefined });",
    ],
  ])('rejects %s', (_name, root, source) => {
    const result = lintFixture(source, root);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(invokeRule);
  });

  it('names changeState and refuses suppression as the fix', () => {
    const result = lintFixture(
      'export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => client.invoke({});',
    );
    expect(result.output).toContain('changeState');
    expect(result.output).toContain('matchStateChange');
    expect(result.output).toContain('a suppression comment is not the fix');
  });

  it('accepts an invoke inside the shared settleStateChange attempt, even when renamed', () => {
    const result = lintFixture(`
      import { settleStateChange as settle, readSettlement } from '@stendar/client-protocol';
      export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) =>
        settle(async () => {
          const answer = await client.invoke({});
          return answer;
        }, readSettlement);
    `);
    expect(result.status, result.output).toBe(0);
  });

  it('accepts an invoke inside the MCP server sendChange and settleRead attempts', () => {
    const result = lintFixture(
      `
      import { sendChange, settleRead } from '../lost-answer.js';
      type Client = { invoke: (input: unknown) => Promise<unknown> };
      export const change = (client: Client) => sendChange(() => client.invoke({}), 'request-01');
      export const read = (client: Client) => settleRead(() => client.invoke({}));
    `,
      'ai/mcp/src',
    );
    expect(result.status, result.output).toBe(0);
  });

  it('rejects an invoke inside a sendChange from a module other than the MCP server settler', () => {
    const result = lintFixture(
      "import { sendChange } from './lost-answer.js'; export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => sendChange(() => client.invoke({}), 'request-01');",
      'ai/mcp/src',
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(invokeRule);
  });

  it('rejects an invoke inside a local function named sendChange in an MCP tool', () => {
    const result = lintFixture(
      'const sendChange = (attempt: () => Promise<unknown>) => attempt(); export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => sendChange(() => client.invoke({}));',
      'ai/mcp/src',
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(invokeRule);
  });

  it('accepts a command name that happens to be invoke', () => {
    const result = lintFixture(
      "const commands = { invoke: 'invoke' }; export const name = (): string => commands.invoke;",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('leaves invokes to packages outside the CLI and MCP', () => {
    const result = lintFixture(
      'export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => client.invoke({});',
      'control/src',
    );
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: lost-answer advice never makes a rerun conditional', () => {
  const rerunRule = 'outcome-policy(no-conditional-rerun-advice)';

  it.each([
    [
      'a string that reruns a command on a condition',
      'interfaces/cli/src/integration',
      "export const advice = 'Run the command again only if the change does not show.';",
    ],
    [
      'a card text that has the human answer again after a check',
      'ai/mcp/src',
      "export const advice = 'Stendar could not confirm your answer. Check the action before you answer again.';",
    ],
    [
      'a tool text that calls the tool again on a condition',
      'ai/mcp/src',
      "export const advice = 'Call the tool again if the check finds nothing.';",
    ],
    [
      'a template literal that retries a tool unless it took effect',
      'ai/mcp/src',
      'export const advice = (tool: string) => `Try ${tool} again unless the record shows it.`;',
    ],
    [
      'a sentence after a check that repeats the change once it is missing',
      'interfaces/cli/src/integration',
      "export const advice = 'Check with: stendar requests list. Invoke the same change again once it is missing.';",
    ],
    [
      'a rerun on a condition',
      'interfaces/cli/src/integration',
      "export const advice = 'Rerun the command if the request does not show.';",
    ],
    [
      'a second run unless the change shows',
      'ai/mcp/src',
      "export const advice = 'Run the tool a second time unless the action shows.';",
    ],
    [
      'a conditional rerun in a clause after a refused one',
      'interfaces/cli/src/integration',
      "export const advice = 'Do not run it now; run it again if the list is empty.';",
    ],
  ])('rejects %s', (_name, root, source) => {
    const result = lintFixture(source, root);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rerunRule);
  });

  it('names LostAnswerAdvice and refuses suppression as the fix', () => {
    const result = lintFixture(
      "export const advice = 'Run the command again only if the change does not show.';",
    );
    expect(result.output).toContain('LostAnswerAdvice');
    expect(result.output).toContain('a suppression comment is not the fix');
  });

  it('accepts advice that refuses a rerun on a condition', () => {
    const result = lintFixture(
      "export const advice = 'Do not run the command again while this one may still complete.';",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a retry flag in script source', () => {
    const result = lintFixture(
      "export const script = 'if (outcome.retry) enable(); return { retry: true };';",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('leaves advice to packages outside the CLI and MCP', () => {
    const result = lintFixture(
      "export const advice = 'Run the command again only if the change does not show.';",
      'control/src',
    );
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: only a change the CLI began sending is classified as uncertain', () => {
  const sendRule = 'outcome-policy(uncertain-only-after-send)';

  it.each([
    [
      'an uncertain classification of a failure',
      "import { classifyClientProtocolFailure } from '@stendar/client-protocol'; export const lost = (cause: unknown) => classifyClientProtocolFailure(cause) === 'uncertain';",
    ],
    [
      'an aliased classifier in a switch',
      "import { classifyClientProtocolFailure as classify } from '@stendar/client-protocol'; export const lost = (cause: unknown) => { switch (classify(cause)) { case 'uncertain': return true; default: return false; } };",
    ],
    [
      'a negated classification stored first',
      "import { classifyClientProtocolFailure } from '@stendar/client-protocol'; export const lost = (cause: unknown) => { const kind = classifyClientProtocolFailure(cause); return kind !== 'not-sent' && kind !== 'refused'; };",
    ],
    [
      'a namespace import of the classifier',
      "import * as protocol from '@stendar/client-protocol'; export const lost = (cause: unknown) => protocol.classifyClientProtocolFailure(cause) === 'uncertain';",
    ],
    [
      'a re-export of the classifier',
      "export { classifyClientProtocolFailure } from '@stendar/client-protocol';",
    ],
    [
      'a change begun outside beginChange',
      "import { beginStateChange } from '@stendar/control/resources/termination'; export const sent = beginStateChange({ abandoned: () => undefined });",
    ],
    [
      'a new InvocationOutcomeUnknown',
      "import { InvocationOutcomeUnknown } from '../outcome-unknown.js'; export const lost = (cause: unknown) => new InvocationOutcomeUnknown({ answer: cause, operationId: 'x', idempotencyKey: undefined, recoverable: false });",
    ],
    [
      'an aliased InvocationOutcomeUnknown',
      "import { InvocationOutcomeUnknown as Lost } from '../outcome-unknown.js'; export const lost = (cause: unknown) => new Lost({ answer: cause, operationId: 'x', idempotencyKey: undefined, recoverable: false });",
    ],
    [
      'an InvocationOutcomeUnknown read from a namespace',
      "import * as outcomes from '../outcome-unknown.js'; export const lost = (cause: unknown) => new outcomes.InvocationOutcomeUnknown({ answer: cause, operationId: 'x', idempotencyKey: undefined, recoverable: false });",
    ],
    [
      'a subclass of InvocationOutcomeUnknown',
      "import { InvocationOutcomeUnknown } from '../outcome-unknown.js'; export class Lost extends InvocationOutcomeUnknown {}",
    ],
    [
      'a class expression that extends InvocationOutcomeUnknown',
      "import { InvocationOutcomeUnknown } from '../outcome-unknown.js'; export const Lost = class extends InvocationOutcomeUnknown {};",
    ],
    [
      'a local alias of InvocationOutcomeUnknown',
      "import { InvocationOutcomeUnknown } from '../outcome-unknown.js'; const Lost = InvocationOutcomeUnknown; export const lost = (cause: unknown) => new Lost({ answer: cause, operationId: 'x', idempotencyKey: undefined, recoverable: false });",
    ],
    [
      'an InvocationOutcomeUnknown built by Reflect.construct',
      "import { InvocationOutcomeUnknown } from '../outcome-unknown.js'; export const lost = (cause: unknown) => Reflect.construct(InvocationOutcomeUnknown, [{ answer: cause, operationId: 'x', idempotencyKey: undefined, recoverable: false }]);",
    ],
    [
      'the outcome-unknown code test',
      "import { isOutcomeUnknownProtocolCode } from '@stendar/client-protocol'; export const lost = (code: string) => isOutcomeUnknownProtocolCode(code);",
    ],
    [
      'the outcome-unknown code list',
      "import { OUTCOME_UNKNOWN_PROTOCOL_CODES } from '@stendar/client-protocol'; export const lost = (code: string) => OUTCOME_UNKNOWN_PROTOCOL_CODES.some((known) => known === code);",
    ],
    ['a re-export of the whole client protocol', "export * from '@stendar/client-protocol';"],
    [
      'a re-export of InvocationOutcomeUnknown under another name',
      "export { InvocationOutcomeUnknown as Lost } from '../outcome-unknown.js';",
    ],
    [
      'InvocationOutcomeUnknown destructured from a namespace import',
      "import * as outcomes from '../outcome-unknown.js'; const { InvocationOutcomeUnknown: Lost } = outcomes; export const lost = (cause: unknown) => new Lost({ answer: cause, operationId: 'x', idempotencyKey: undefined, recoverable: false });",
    ],
    [
      'InvocationOutcomeUnknown read as a computed member',
      "import * as outcomes from '../outcome-unknown.js'; export const lost = (cause: unknown) => new outcomes['InvocationOutcomeUnknown']({ answer: cause, operationId: 'x', idempotencyKey: undefined, recoverable: false });",
    ],
    [
      'a dynamic import whose module is not a fixed string',
      'export const load = (name: string) => import(name);',
    ],
    [
      'a namespace read of the outcome-unknown module through Reflect.get',
      "import * as outcomes from '../outcome-unknown.js'; export const Lost = Reflect.get(outcomes, 'InvocationOutcomeUnknown');",
    ],
    [
      'a dynamic import of the whole outcome-unknown module',
      "export const outcomes = () => import('../outcome-unknown.js');",
    ],
    ['a re-export of the whole outcome-unknown module', "export * from '../outcome-unknown.js';"],
    [
      'a new error built from the constructor of a caught failure',
      "import { lostAnswerOf } from '../outcome-unknown.js'; export const copy = (cause: unknown) => { const lost = lostAnswerOf(cause); return lost === undefined ? undefined : new lost.constructor(); };",
    ],
    [
      'a constructor of a caught failure kept in a local',
      "import { lostAnswerOf } from './outcome-unknown.js'; export const copy = (cause: unknown) => { const lost = lostAnswerOf(cause); if (lost === undefined) return undefined; const Copy = lost.constructor; return Reflect.construct(Copy, []); };",
    ],
    [
      'a constructor of a caught failure taken by destructuring',
      "import { lostAnswerOf } from './outcome-unknown.js'; export const copy = (cause: unknown) => { const lost = lostAnswerOf(cause); if (lost === undefined) return undefined; const { constructor: Made } = lost; return Reflect.construct(Made, []); };",
    ],
    [
      'a constructor of a caught failure read through Reflect.get',
      "import { lostAnswerOf } from './outcome-unknown.js'; export const copy = (cause: unknown) => { const lost = lostAnswerOf(cause); if (lost === undefined) return undefined; return Reflect.construct(Reflect.get(lost, 'constructor'), []); };",
    ],
    [
      'a dynamic import of the client protocol',
      "export const protocol = () => import('@stendar/client-protocol');",
    ],
  ])('rejects %s in a command', (_name, source) => {
    const result = lintFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(sendRule);
  });

  it('names beginChange, lostAnswerOf and the refused and unsent checks, and refuses suppression as the fix', () => {
    const result = lintFixture(
      "import { classifyClientProtocolFailure } from '@stendar/client-protocol'; export const lost = (cause: unknown) => classifyClientProtocolFailure(cause) === 'uncertain';",
    );
    expect(result.output).toContain('beginChange');
    expect(result.output).toContain('lostAnswerOf');
    expect(result.output).toContain('daemonRefusal or notSentByClient');
    expect(result.output).toContain('a suppression comment is not the fix');
  });

  it('accepts an instanceof test and a type annotation that name InvocationOutcomeUnknown', () => {
    const result = lintFixture(
      "import { InvocationOutcomeUnknown } from '../outcome-unknown.js'; export const lost = (cause: unknown): InvocationOutcomeUnknown | undefined => (cause instanceof InvocationOutcomeUnknown ? cause : undefined);",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a type-only re-export of InvocationOutcomeUnknown', () => {
    const result = lintFixture(
      "export type { InvocationOutcomeUnknown as Lost } from '../outcome-unknown.js';",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a refused check through the module that begins a change', () => {
    const result = lintFixture(
      "import { daemonRefusal } from '../outcome-unknown.js'; export const refused = (cause: unknown) => daemonRefusal(cause);",
    );
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: only a change the MCP server began sending is classified as uncertain', () => {
  const sendRule = 'outcome-policy(uncertain-only-after-send)';

  it.each([
    [
      'the client classifier',
      "import { classifyClientProtocolFailure } from '@stendar/client-protocol'; export const lost = (cause: unknown) => classifyClientProtocolFailure(cause) === 'uncertain';",
    ],
    [
      'the outcome-unknown code list',
      "import { OUTCOME_UNKNOWN_PROTOCOL_CODES } from '@stendar/client-protocol'; export const codes = OUTCOME_UNKNOWN_PROTOCOL_CODES;",
    ],
    [
      'the raw state-change settler with its own uncertain rule',
      "import { settleStateChange } from '@stendar/client-protocol'; export const run = (client: { invoke: (input: unknown) => Promise<unknown> }) => settleStateChange(() => client.invoke({}), { unknownOf: (cause) => cause, requestId: () => undefined });",
    ],
    [
      'the raw state-change settler under another name',
      "import { settleStateChange as settle } from '@stendar/client-protocol'; export { settle };",
    ],
    [
      'the whole client protocol module',
      "import * as protocol from '@stendar/client-protocol'; export const settle = protocol.settleStateChange;",
    ],
  ])('rejects %s in an MCP tool', (_name, source) => {
    const result = lintFixture(source, 'ai/mcp/src');
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(sendRule);
  });

  it('names sendChange and settleRead and refuses suppression as the fix', () => {
    const result = lintFixture(
      "import { settleStateChange } from '@stendar/client-protocol'; export const settle = settleStateChange;",
      'ai/mcp/src',
    );
    expect(result.output).toContain('sendChange');
    expect(result.output).toContain('settleRead');
    expect(result.output).toContain('a suppression comment is not the fix');
  });

  it('accepts the MCP server settlers from the module that begins a change', () => {
    const result = lintFixture(
      "import { retryableProtocolCode, sendChange, settleRead } from '../lost-answer.js'; export const settlers = [retryableProtocolCode, sendChange, settleRead];",
      'ai/mcp/src',
    );
    expect(result.status, result.output).toBe(0);
  });

  it('leaves the raw settler to CLI code, which classifies through its own module', () => {
    const result = lintFixture(
      "import { settleStateChange } from '@stendar/client-protocol'; export const settle = settleStateChange;",
    );
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: only the database code states what a failed transaction stored', () => {
  const claimRule = 'outcome-policy(stored-only-from-the-transaction)';

  it.each([
    [
      'the helper in control',
      'control/src',
      "import { statingWhatIsStored } from '@stendar/control/resources'; export const claim = statingWhatIsStored('nothing');",
    ],
    [
      'the helper under another name in the local runtime',
      'apps/local-runtime/src',
      "import { statingWhatIsStored as claim } from '@stendar/control/resources'; export { claim };",
    ],
    [
      'the helper passed on by another module',
      'control/src',
      "export { statingWhatIsStored as claim } from '@stendar/control/resources';",
    ],
    [
      'the helper read from the whole module',
      'apps/local-runtime/src',
      "import * as resources from '@stendar/control/resources'; export const claim = resources.statingWhatIsStored('nothing');",
    ],
    [
      'the whole module by its path in control',
      'control/src/coordination',
      "import * as resources from '../../resources/index.js'; export const claim = resources.statingWhatIsStored('nothing');",
    ],
    ['the whole module passed on', 'control/src', "export * from '@stendar/control/resources';"],
    [
      'the whole module imported while running',
      'control/src',
      "export const resources = async () => import('@stendar/control/resources');",
    ],
    [
      'the helper read from a module that is only known while running',
      'control/src',
      "export const claim = async (url: string) => (await import(url)).statingWhatIsStored('nothing');",
    ],
    [
      'the helper taken out of a module that is only known while running',
      'apps/local-runtime/src',
      'export const claim = async (url: string) => { const { statingWhatIsStored: say } = await import(url); return say; };',
    ],
  ])('rejects %s', (_name, root, source) => {
    const result = lintFixture(source, root);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(claimRule);
  });

  it('accepts an error that states nothing, and a reader of the statement', () => {
    const result = lintFixture(
      "import { nothingIsStored, StorageTransactionError } from '@stendar/control/resources'; export const nothing = nothingIsStored(new StorageTransactionError({ kind: 'operation-failed' }));",
      'control/src',
    );
    expect(result.status, result.output).toBe(0);
  });

  it('leaves the statement to the modules that own the transaction', () => {
    const result = lintFiles([
      'apps/local-runtime/src/adapters/sqlite-product-database.ts',
      'control/src/resources/index.ts',
    ]);
    expect(result.status, result.output).toBe(0);
  });
});
