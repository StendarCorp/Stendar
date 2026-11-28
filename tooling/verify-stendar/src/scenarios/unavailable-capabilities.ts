import { z } from 'zod';
import { posixCommand } from '@stendar/control/contracts/shell-words';

import { buyPlanInput, issueAgent } from '../financial-support.js';
import type { McpToolCallEvidence } from '../mcp-stdio-client.js';
import type { CommandOutput } from '../product-command.js';
import { failed, passed, isUnparsed, unparsed } from '../scenario-support.js';
import type { ScenarioModule } from '../types.js';
import { builtCliEntry, builtDaemonEntry, builtMcpEntry } from '../types.js';
import { exchangeProtocol, runSession, writeCredentialFile } from './mcp-stdio-slice.js';

const operationSchema = z.object({
  operationId: z.string(),
  availability: z.enum(['available', 'limited', 'unavailable']),
  restoringUnit: z.string().nullable(),
  blocker: z.unknown().nullable(),
});

const capabilitiesSchema = z.union([
  z.object({
    kind: z.literal('capabilities'),
    operations: z.array(operationSchema),
  }),
  z.object({
    requestId: z.string(),
    result: z.object({
      kind: z.literal('capabilities'),
      operations: z.array(operationSchema),
    }),
  }),
]);

type Operation = z.infer<typeof operationSchema>;

const unavailableFamilies = [
  { family: 'workflows', operationId: 'workflow.run', restoringUnit: 'M6' },
  { family: 'wallets', operationId: 'wallet.custody', restoringUnit: 'M7' },
  { family: 'pairing-relay', operationId: 'pairing.relay', restoringUnit: 'M14' },
  { family: 'access-review', operationId: 'governance.review', restoringUnit: 'M15' },
  { family: 'holds', operationId: null, restoringUnit: 'M15' },
  { family: 'evidence-export-requests', operationId: null, restoringUnit: 'M15' },
] as const;

const retiredResultSchema = z.object({
  result: z.union([
    z.object({ kind: z.literal('unavailable'), restoringUnit: z.string() }),
    z.object({ kind: z.literal('retired') }),
  ]),
});

type RetiredCommandResult = z.infer<typeof retiredResultSchema>['result'];

interface RetiredCommand {
  readonly command: readonly string[];
  readonly result: RetiredCommandResult;
}

const until = (restoringUnit: string): RetiredCommandResult => ({
  kind: 'unavailable',
  restoringUnit,
});

const retired: RetiredCommandResult = { kind: 'retired' };

const retiredCommands: readonly RetiredCommand[] = [
  { result: until('M5'), command: ['local', 'trading', 'order', 'preview'] },
  { result: until('M5'), command: ['local', 'broker', 'list'] },
  { result: until('M6'), command: ['local', 'workflow', 'list'] },
  { result: until('M7'), command: ['local', 'wallet', 'signer-key', 'list'] },
  { result: until('M11'), command: ['local', 'commerce', 'list'] },
  { result: until('M12'), command: ['local', 'financial', 'summary'] },
  { result: until('M13'), command: ['local', 'backtests', 'list'] },
  { result: until('M13'), command: ['local', 'market-data', 'list'] },
  { result: until('M14'), command: ['local', 'byo', 'list'] },
  { result: until('M14'), command: ['local', 'package', 'channel', 'list'] },
  { result: until('M15'), command: ['local', 'config', 'get'] },
  { result: retired, command: ['init'] },
  { result: retired, command: ['migrate-strategy', 'strategy.yaml'] },
  {
    result: retired,
    command: ['local', 'setup', 'secret-store', 'configure', '--mode', 'encrypted-file'],
  },
];

const envelopeResult = (stdout: string): RetiredCommandResult | typeof unparsed => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout.split('\n')[0] ?? '');
  } catch {
    return unparsed;
  }
  const parsed = retiredResultSchema.safeParse(decoded);
  return parsed.success ? parsed.data.result : unparsed;
};

const retirementPhrase = (result: RetiredCommandResult): string =>
  result.kind === 'retired' ? 'was retired' : `unavailable until ${result.restoringUnit}`;

const sameResult = (
  left: RetiredCommandResult | typeof unparsed,
  right: RetiredCommandResult,
): boolean =>
  !isUnparsed(left) &&
  left.kind === right.kind &&
  (left.kind === 'retired' ||
    (right.kind === 'unavailable' && left.restoringUnit === right.restoringUnit));

export function assessRetiredCommand(
  expected: RetiredCommand,
  output: Pick<CommandOutput, 'status' | 'stdout' | 'stderr'>,
): string[] {
  const rejected =
    output.status !== 0 &&
    sameResult(envelopeResult(output.stdout), expected.result) &&
    output.stderr.includes(retirementPhrase(expected.result));
  if (rejected) return [];
  const description =
    expected.result.kind === 'retired' ? 'the retired result' : retirementPhrase(expected.result);
  return [`${posixCommand(['stendar', ...expected.command])} expected ${description}`];
}

const agentInterfacesFamily = 'agent-interfaces';
const exchangeFamily = 'exchange-execution';
const exchangeOperationId = 'exchange.plan';
const exchangeBindingUnknownMessage =
  'no execution binding with this ID is available; connect Coinbase with stendar connections add coinbase';
const mcpExchangePlanArtifacts = {
  session: '25-mcp-exchange-plan-session.json',
  stderr: '26-mcp-exchange-plan-stderr.log',
} as const;

const familyRow = (families: readonly unknown[], family: string): object | null => {
  const row = families.find(
    (entry) =>
      typeof entry === 'object' && entry !== null && Reflect.get(entry, 'family') === family,
  );
  return typeof row === 'object' && row !== null ? row : null;
};

const familyHasStatus = (
  families: readonly unknown[],
  family: string,
  status: 'active' | 'unavailable',
  restoringUnit: string | null,
): boolean => {
  const row = familyRow(families, family);
  return (
    row !== null &&
    Reflect.get(row, 'status') === status &&
    Reflect.get(row, 'restoringUnit') === restoringUnit
  );
};

const familyUnavailableUntil = (
  families: readonly unknown[],
  family: string,
  restoringUnit: string,
): boolean => familyHasStatus(families, family, 'unavailable', restoringUnit);

const operationUnavailableUntil = (operation: Operation | undefined, restoringUnit: string) =>
  operation?.availability === 'unavailable' && operation.restoringUnit === restoringUnit;

const blockerMessage = (operation: Operation | undefined): unknown =>
  typeof operation?.blocker === 'object' && operation.blocker !== null
    ? Reflect.get(operation.blocker, 'message')
    : null;

export function assessUnavailableFamilies(
  operations: readonly Operation[],
  families: readonly unknown[] = [],
): string[] {
  const byId = new Map(operations.map((operation) => [operation.operationId, operation]));
  return unavailableFamilies.flatMap(({ family, operationId, restoringUnit }) =>
    (operationId === null || operationUnavailableUntil(byId.get(operationId), restoringUnit)) &&
    familyUnavailableUntil(families, family, restoringUnit)
      ? []
      : [`${family} expected unavailable until ${restoringUnit}`],
  );
}

export function assessAgentInterfacesActive(families: readonly unknown[]): string[] {
  return familyHasStatus(families, agentInterfacesFamily, 'active', null)
    ? []
    : [`${agentInterfacesFamily} expected active with no restoring unit`];
}

export function assessExchangeActiveWithoutBinding(
  operations: readonly Operation[],
  families: readonly unknown[] = [],
): string[] {
  const operation = operations.find((entry) => entry.operationId === exchangeOperationId);
  return operation?.availability === 'available' &&
    operation.restoringUnit === null &&
    operation.blocker === null &&
    familyHasStatus(families, exchangeFamily, 'active', null)
    ? []
    : [`${exchangeFamily} expected active with no restoring unit`];
}

const mcpBindingUnknownSchema = z.object({
  outcome: z.literal('refused'),
  result: z.object({
    kind: z.literal('blocked'),
    blocker: z.object({
      code: z.literal('EXECUTION_BINDING_UNKNOWN'),
      message: z.literal(exchangeBindingUnknownMessage),
    }),
  }),
});

export function assessMcpExchangePlanBindingUnknown(
  call: Pick<McpToolCallEvidence, 'isError' | 'structuredContent'> | undefined,
): string[] {
  return call?.isError === true && mcpBindingUnknownSchema.safeParse(call.structuredContent).success
    ? []
    : [
        `stendar_exchange_plan expected the EXECUTION_BINDING_UNKNOWN blocker naming stendar connections add coinbase, returned ${JSON.stringify(call?.structuredContent ?? null)}`,
      ];
}

export const unavailableCapabilitiesScenario: ScenarioModule = {
  name: 'unavailable-capabilities',
  invariantIds: [
    'unavailable-capability-families',
    'agent-interfaces-active',
    'exchange-active-without-binding',
    'retired-cli-unavailable-until',
    'mcp-stdio-child-starts-without-daemon',
    'mcp-exchange-plan-binding-unknown',
  ],
  prerequisites: ['daemon-and-doctor'],
  entrypoints: [builtDaemonEntry, builtCliEntry, builtMcpEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    '20-unavailable-capabilities.json',
    '21-retired-commands.json',
    '22-exchange-without-binding.json',
    '24-mcp-child-start.json',
    mcpExchangePlanArtifacts.session,
    mcpExchangePlanArtifacts.stderr,
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const capabilitiesText = await context.runCli(
        ['capabilities', '--login', '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('20-unavailable-capabilities.json', capabilitiesText);
      const capabilities = capabilitiesSchema.parse(JSON.parse(capabilitiesText));
      const operations =
        'result' in capabilities ? capabilities.result.operations : capabilities.operations;
      if (operations.length === 0) {
        throw new Error('capabilities omitted unavailable operation placeholders');
      }
      const statusText = await context.runCli(
        ['status', '--automation'],
        `${context.passphrase}\n`,
      );
      const status: unknown = JSON.parse(statusText);
      const families =
        typeof status === 'object' &&
        status !== null &&
        'result' in status &&
        typeof status.result === 'object' &&
        status.result !== null &&
        'families' in status.result &&
        Array.isArray(status.result.families)
          ? status.result.families
          : [];
      if (families.length === 0) {
        throw new Error('lifecycle status omitted capability activation families');
      }
      const familyFailures = assessUnavailableFamilies(operations, families);
      const activeFailures = assessAgentInterfacesActive(families);
      const exchangeFailures = assessExchangeActiveWithoutBinding(operations, families);
      const exchangePlan = operations.find((entry) => entry.operationId === exchangeOperationId);
      context.writeEvidence(
        '22-exchange-without-binding.json',
        JSON.stringify({
          availability: exchangePlan?.availability ?? null,
          restoringUnit: exchangePlan?.restoringUnit ?? null,
          blockerMessage: blockerMessage(exchangePlan) ?? null,
          statusRow: familyRow(families, exchangeFamily),
        }),
      );
      const retiredEvidence = await Promise.all(
        retiredCommands.map(async (expected) => {
          const output = await context.runCliResult(expected.command);
          return {
            command: posixCommand(['stendar', ...expected.command]),
            expected: expected.result,
            status: output.status,
            result: envelopeResult(output.stdout),
            failures: assessRetiredCommand(expected, output),
          };
        }),
      );
      context.writeEvidence('21-retired-commands.json', JSON.stringify(retiredEvidence));
      const retiredFailures = retiredEvidence.flatMap(({ failures }) => failures);
      const mcp = await context.runProduct(
        context.mcp.command,
        [...context.mcp.args],
        {
          STENDAR_LOCAL_RUNTIME_AGENT_TOKEN: 'agt_verify_child_start',
          STENDAR_LOCAL_RUNTIME_BASE_URL: 'http://127.0.0.1:1',
        },
        2_000,
      );
      context.writeEvidence(
        '24-mcp-child-start.json',
        JSON.stringify({
          status: mcp.status,
          stdoutEmpty: mcp.stdout.length === 0,
          started: mcp.stderr.includes('Stendar MCP stdio server starting'),
        }),
      );
      const agent = await issueAgent(context, 'Verifier unavailable MCP agent');
      writeCredentialFile(context, agent.secret);
      const planned = await runSession(
        context,
        exchangeProtocol,
        [
          {
            name: 'stendar_exchange_plan',
            arguments: buyPlanInput({ quantity: '1', limitPrice: '1' }),
          },
        ],
        mcpExchangePlanArtifacts,
      );
      const mcpExchangeFailures = assessMcpExchangePlanBindingUnknown(planned.calls[0]);
      return [
        familyFailures.length === 0
          ? passed('unavailable-capability-families')
          : failed('unavailable-capability-families', familyFailures.join('; ')),
        activeFailures.length === 0
          ? passed('agent-interfaces-active')
          : failed('agent-interfaces-active', activeFailures.join('; ')),
        exchangeFailures.length === 0
          ? passed('exchange-active-without-binding')
          : failed('exchange-active-without-binding', exchangeFailures.join('; ')),
        retiredFailures.length === 0
          ? passed('retired-cli-unavailable-until')
          : failed('retired-cli-unavailable-until', retiredFailures.join('; ')),
        mcp.stdout.length === 0 && mcp.stderr.includes('Stendar MCP stdio server starting')
          ? passed('mcp-stdio-child-starts-without-daemon')
          : failed(
              'mcp-stdio-child-starts-without-daemon',
              'the built MCP stdio child did not start cleanly',
            ),
        mcpExchangeFailures.length === 0
          ? passed('mcp-exchange-plan-binding-unknown')
          : failed('mcp-exchange-plan-binding-unknown', mcpExchangeFailures.join('; ')),
      ];
    },
  },
};
