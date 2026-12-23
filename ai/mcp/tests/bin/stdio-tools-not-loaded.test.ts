import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { STENDAR_SECRET_PREFIXES } from '@stendar/core/secret-forms';
import { isolatedChildEnvironment } from '../../../../tests/isolated-home.js';

const builtStdioEntry = fileURLToPath(new URL('../../dist/bin/stdio.js', import.meta.url));
const brokenLoad = fileURLToPath(new URL('../fixtures/tools-that-cannot-load.ts', import.meta.url));
const fillingStderr = fileURLToPath(
  new URL('../../../../tests/fixtures/stderr-that-fills.ts', import.meta.url),
);

const CREDENTIAL = 'kestrel-desk';
const SECRET = `${STENDAR_SECRET_PREFIXES.mcp}${'A1b2'.repeat(12)}`;
const SENT_NOTHING =
  "Stendar's tools could not load, so this call sent nothing to Stendar. Restart this app to try again.";
const STOP_ANYWAY = `${SENT_NOTHING} To stop from a terminal, a user with emergency stop authority at global scope runs stendar emergency stop --scope global. It cancels unstarted work and denies new proposals, but work already sent to a venue may still finish: check stendar actions list.`;

const AnswerSchema = z.object({
  id: z.number(),
  result: z.looseObject({}).optional(),
  error: z.object({ message: z.string() }).optional(),
});
type Answer = z.infer<typeof AnswerSchema>;

interface Request {
  readonly method: string;
  readonly params?: unknown;
}

const list: Request = { method: 'tools/list' };
const call = (name: string, input: unknown = {}): Request => ({
  method: 'tools/call',
  params: { name, arguments: input },
});
const stop = call('stendar_emergency_stop', { scope: { kind: 'global' }, idempotencyKey: 'k' });
const readCard: Request = {
  method: 'resources/read',
  params: { uri: 'ui://stendar/approval-card' },
};

const line = (message: object) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;

interface Trouble {
  readonly environment?: NodeJS.ProcessEnv;
  readonly closedStderr?: boolean;
  readonly stderrTakesLines?: number;
}

const answersInTurn = (
  requests: readonly Request[],
  { environment = {}, closedStderr = false, stderrTakesLines }: Trouble = {},
) =>
  new Promise<{
    answers: readonly Answer[];
    stdout: string;
    stderr: string;
    status: number | null;
    home: string;
  }>((resolve) => {
    const home = mkdtempSync(join(tmpdir(), 'stendar-mcp-not-loaded-'));
    const child = spawn(
      process.execPath,
      [
        ...(stderrTakesLines === undefined ? [] : ['--import', fillingStderr]),
        '--import',
        brokenLoad,
        builtStdioEntry,
        '--credential',
        CREDENTIAL,
      ],
      {
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          HOME: home,
          TOOL_LOAD_FAILURE: `Cannot read ${home}/stendar/server.js with ${SECRET}`,
          STDERR_TAKES_LINES: String(stderrTakesLines),
          ...environment,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    onTestFinished(() => {
      child.kill('SIGKILL');
      rmSync(home, { recursive: true, force: true });
    });
    let stdout = '';
    let stderr = '';
    const answers: Answer[] = [];
    const askNext = () => {
      const request = requests[answers.length - 1];
      if (request === undefined) child.stdin.end();
      else child.stdin.write(line({ id: answers.length, ...request }));
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      const complete = stdout.split('\n').slice(0, -1);
      for (const text of complete.slice(answers.length)) {
        answers.push(AnswerSchema.parse(JSON.parse(text)));
        setImmediate(askNext);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    if (closedStderr) child.stderr.destroy();
    child.on('close', (status) => {
      resolve({ answers: answers.slice(1), stdout, stderr, status, home });
    });
    child.stdin.write(
      line({
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'not-loaded-client', version: '0.0.0' },
        },
      }) + line({ method: 'notifications/initialized' }),
    );
  });

const refusal = (text: string) => ({ content: [{ type: 'text', text }], isError: true });

describe('the built stdio server when the code that runs its tools cannot load', () => {
  it.each([
    [
      'lists its tools first',
      [list, call('stendar_capabilities'), stop],
      [SENT_NOTHING, STOP_ANYWAY],
    ],
    ['calls a tool first', [call('stendar_capabilities'), list, stop], [SENT_NOTHING, STOP_ANYWAY]],
    [
      'only calls tools',
      [stop, call('stendar_plan_propose'), stop],
      [STOP_ANYWAY, SENT_NOTHING, STOP_ANYWAY],
    ],
  ])(
    'stays up and says on every call that it sent nothing, for a client that %s',
    async (_label, requests, expected) => {
      const { answers, status } = await answersInTurn(requests);

      expect(answers).toHaveLength(requests.length);
      expect(
        answers.flatMap(({ result }) => (result?.tools === undefined ? [result] : [])),
      ).toEqual(expected.map(refusal));
      expect(status).toBe(0);
    },
    60_000,
  );

  describe.each<[string, Trouble]>([
    ['the logger throws', { environment: { LOGGER_THROWS: 'yes' } }],
    ['the cause has no text', { environment: { TOOL_LOAD_THROWS: 'no-text' } }],
    ['stderr is closed', { closedStderr: true }],
    ['stderr takes no line', { stderrTakesLines: 0 }],
    ['stderr takes the start line and no other', { stderrTakesLines: 1 }],
  ])('and %s', (_label, trouble) => {
    it.each([
      ['listing first', [list, stop, call('stendar_capabilities'), stop, readCard]],
      ['calling first', [stop, list, call('stendar_capabilities'), stop, readCard]],
      ['reading the approval card first', [readCard, stop, call('stendar_capabilities'), stop]],
    ])(
      'gives the same answers, %s',
      async (_order, requests) => {
        const { answers, status } = await answersInTurn(requests, trouble);

        expect(answers).toHaveLength(requests.length);
        expect(
          answers.flatMap(({ result }) =>
            result === undefined || result.tools !== undefined ? [] : [result],
          ),
        ).toEqual([STOP_ANYWAY, SENT_NOTHING, STOP_ANYWAY].map(refusal));
        expect(answers.flatMap(({ error }) => error ?? [])).toEqual([{ message: SENT_NOTHING }]);
        expect(status).toBe(0);
      },
      60_000,
    );
  });

  it.each([
    ['a call', stop, { result: refusal(STOP_ANYWAY) }],
    ['a read of the approval card', readCard, { error: { message: SENT_NOTHING } }],
  ])(
    'answers %s before it writes the log line, so a stderr that blocks for ever cannot hold the answer',
    async (_label, request, answer) => {
      const { answers, status } = await answersInTurn([request], {
        stderrTakesLines: 1,
        environment: { STDERR_THEN_BLOCKS: 'yes' },
      });

      expect(answers).toEqual([{ id: 1, ...answer }]);
      expect(status).toBe(1);
    },
    60_000,
  );

  it('answers a read of the approval card with the same sentence', async () => {
    const { answers } = await answersInTurn([readCard]);

    expect(answers).toEqual([{ id: 1, error: { message: SENT_NOTHING } }]);
  }, 60_000);

  it('writes the cause once to stderr without the credential name, the secret or the home folder, and never to the client', async () => {
    const { stdout, stderr, home } = await answersInTurn([list, stop, stop, readCard]);

    expect(stderr.match(/Cannot read <home>\/stendar\/server\.js/gu)).toHaveLength(1);
    expect(stdout).not.toContain('Cannot read');
    for (const hidden of [CREDENTIAL, SECRET, home]) {
      expect(stderr).not.toContain(hidden);
      expect(stdout).not.toContain(hidden);
    }
  }, 60_000);
});
