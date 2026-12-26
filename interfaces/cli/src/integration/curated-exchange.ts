import type { Command } from 'commander';
import { actionProposeContract } from '@stendar/control/actions/operations';
import { EXECUTION_POSTURES } from '@stendar/control/contracts';
import {
  WORST_PRICE_SET_BY,
  exchangePriceBoundSourceText,
  type ExchangePlanBlockerControl,
  type ExchangeReadinessEntry,
} from '@stendar/feature-exchange';
import { exchangePlanContract } from '@stendar/feature-exchange/assembly';
import { Effect } from 'effect';
import {
  changeState,
  contractExitCode,
  contractResponse,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedRuntime,
  durableIdentity,
  durationMilliseconds,
  output,
  record,
  type RecordValue,
  secretFd,
  succeededOrReported,
  text,
} from './curated-support.js';

const [planInputShape] = exchangePlanContract.input.options;
const sides = planInputShape.shape.side.options;
const timesInForce = planInputShape.shape.timeInForce.options;
const postures = EXECUTION_POSTURES.filter((posture) => posture !== 'local_simulation');

type Sizing = { readonly quantity: string } | { readonly quoteNotional: string };

type OrderShape =
  | { readonly orderType: 'limit'; readonly limitPrice: string }
  | { readonly orderType: 'market'; readonly worstPrice?: string };

type PlanFlags = (typeof exchangePlanContract.input)['_zod']['input'];

type PlanInput = ReturnType<typeof exchangePlanContract.input.parse>;

type PlanOutput = ReturnType<typeof exchangePlanContract.output.parse>;

type ProposeInput = ReturnType<typeof actionProposeContract.input.parse>;

export type ExchangeCommand =
  | { readonly kind: 'exchange-plan'; readonly input: PlanInput }
  | { readonly kind: 'exchange-propose'; readonly input: ProposeInput };

export interface ExchangeRuntime extends CuratedRuntime {
  readonly afterOutput: (text: string) => void;
}

export const isExchangeCommand = (command: { readonly kind: string }): command is ExchangeCommand =>
  command.kind === 'exchange-plan' || command.kind === 'exchange-propose';

const alternatives = (values: readonly string[]): string =>
  values.length <= 2
    ? values.join(' or ')
    : `${values.slice(0, -1).join(', ')}, or ${values.at(-1) ?? ''}`;

const oneOf = <const T extends readonly string[]>(
  values: T,
  value: unknown,
  message: string,
): T[number] => {
  const found = values.find((entry) => entry === value);
  if (found === undefined) throw new Error(message);
  return found;
};

const sizingFrom = (source: RecordValue): Sizing => {
  const quantity = text(source.quantity);
  const quoteNotional = text(source.quoteNotional);
  if (quantity !== undefined && quoteNotional === undefined) return { quantity };
  if (quoteNotional !== undefined && quantity === undefined) return { quoteNotional };
  throw new Error('Choose exactly one of --quantity or --quote-notional.');
};

const orderShapeFrom = (source: RecordValue): OrderShape => {
  const limitPrice = text(source.limitPrice);
  const worstPrice = text(source.worstPrice);
  switch (source.orderType) {
    case 'limit':
      if (limitPrice === undefined || worstPrice !== undefined) {
        throw new Error('A limit order takes --limit-price and no --worst-price.');
      }
      return { orderType: 'limit', limitPrice };
    case 'market':
      if (limitPrice !== undefined) {
        throw new Error(
          'A market order takes no --limit-price. Give --worst-price, or leave it out and Stendar sets it from the live price.',
        );
      }
      return worstPrice === undefined
        ? { orderType: 'market' }
        : { orderType: 'market', worstPrice };
    default:
      throw new Error('--order-type must be market or limit.');
  }
};

type PlanInputKey = PlanFlags extends infer Branch
  ? Branch extends unknown
    ? keyof Branch
    : never
  : never;

const planInputFlags = {
  bindingId: '--binding',
  accountId: '--account',
  side: '--side',
  baseAsset: '--base',
  quoteAsset: '--quote',
  quantity: '--quantity',
  quoteNotional: '--quote-notional',
  orderType: '--order-type',
  limitPrice: '--limit-price',
  worstPrice: '--worst-price',
  timeInForce: '--time-in-force',
  executionPosture: '--posture',
  validityMilliseconds: '--validity',
} as const satisfies Record<Exclude<PlanInputKey, 'completion'>, `--${string}`>;

const decimalFlags: ReadonlySet<string> = new Set([
  planInputFlags.quantity,
  planInputFlags.quoteNotional,
  planInputFlags.limitPrice,
  planInputFlags.worstPrice,
]);

const flagOf = (key: PropertyKey): string | undefined =>
  Object.entries(planInputFlags).find(([field]) => field === key)?.[1];

const targetedBranch = (input: PlanFlags) =>
  exchangePlanContract.input.options.find(
    (branch) =>
      branch.shape.orderType.value === input.orderType &&
      'quantity' in branch.shape === 'quantity' in input,
  );

const invalidPlanFlags = (input: PlanFlags): string[] => {
  const issues = targetedBranch(input)?.safeParse(input).error?.issues ?? [];
  return [
    ...new Set(
      issues.flatMap((issue) => {
        const flag = flagOf(issue.path[0] ?? '');
        return flag === undefined ? [] : [flag];
      }),
    ),
  ];
};

const checkedPlanInput = (input: PlanFlags): PlanInput => {
  const parsed = exchangePlanContract.input.safeParse(input);
  if (parsed.success) return parsed.data;
  const flags = invalidPlanFlags(input);
  if (flags.length === 0) throw new Error('The plan options are not valid for an exchange plan.');
  const decimalHint = flags.some((flag) => decimalFlags.has(flag))
    ? ' Sizes and prices must be positive decimals such as 0.5.'
    : '';
  throw new Error(`Check ${flags.join(', ')}: not valid for an exchange plan.${decimalHint}`);
};

const proposeInputNames = {
  planId: 'the plan ID',
  planDigest: '--digest',
  explanation: '--explanation',
} as const;

const checkedProposeInput = (input: Readonly<Record<string, string>>): ProposeInput => {
  const parsed = actionProposeContract.input.safeParse(input);
  if (parsed.success) return parsed.data;
  const { issues } = parsed.error;
  const names = [
    ...new Set(
      issues.flatMap((issue) => {
        const name = Object.entries(proposeInputNames).find(
          ([field]) => field === issue.path[0],
        )?.[1];
        return name === undefined ? [] : [name];
      }),
    ),
  ];
  const subject = names.length === 0 ? 'the proposal options' : names.join(', ');
  const planHint = names.some((name) => name !== proposeInputNames.explanation)
    ? ' Use the plan ID and digest that stendar exchange plan printed.'
    : '';
  throw new Error(`Check ${subject}: not valid for an exchange proposal.${planHint}`);
};

const validityFrom = (value: unknown): { readonly validityMilliseconds?: number } => {
  if (value === undefined) return {};
  const milliseconds = typeof value === 'string' ? durationMilliseconds(value) : undefined;
  if (milliseconds === undefined) {
    throw new Error('--validity must be a duration such as 15m, 2h, or 1d.');
  }
  return { validityMilliseconds: milliseconds };
};

const planInputFrom = (options: unknown): PlanInput => {
  const source = record(options) ?? {};
  const executionPosture = oneOf(
    postures,
    source.posture,
    `--posture is required: ${alternatives(postures)}.`,
  );
  const bindingId = text(source.binding);
  const accountId = text(source.account);
  const baseAsset = text(source.base);
  const quoteAsset = text(source.quote);
  if (
    bindingId === undefined ||
    accountId === undefined ||
    source.side === undefined ||
    baseAsset === undefined ||
    quoteAsset === undefined ||
    source.orderType === undefined ||
    source.timeInForce === undefined
  ) {
    throw new Error(
      '--binding, --account, --side, --base, --quote, --order-type, and --time-in-force are required.',
    );
  }
  const side = oneOf(sides, source.side, `--side must be ${alternatives(sides)}.`);
  const timeInForce = oneOf(
    timesInForce,
    source.timeInForce,
    `--time-in-force must be ${alternatives(timesInForce)}.`,
  );
  return checkedPlanInput({
    bindingId,
    accountId,
    side,
    baseAsset,
    quoteAsset,
    ...sizingFrom(source),
    ...orderShapeFrom(source),
    timeInForce,
    executionPosture,
    ...validityFrom(source.validity),
  });
};

export const registerExchangeCommands = (
  program: Command,
  bind: CuratedBinder<ExchangeCommand>,
): void => {
  const exchange = program.command('exchange').description('Plan and propose exchange orders');
  bind(
    exchange
      .command('plan')
      .option('--binding <id>')
      .option('--account <id>')
      .option(`--side <${sides.join('|')}>`)
      .option('--base <asset>')
      .option('--quote <asset>')
      .option('--quantity <n>')
      .option('--quote-notional <n>')
      .option('--order-type <market|limit>')
      .option('--limit-price <n>')
      .option('--worst-price <n>')
      .option(`--time-in-force <${timesInForce.join('|')}>`)
      .option(`--posture <${postures.join('|')}>`)
      .option('--validity <duration>')
      .option('--secret-fd <fd>'),
    (options) => ({
      command: { kind: 'exchange-plan', input: planInputFrom(options) },
      secretFd: secretFd(options),
    }),
  );
  bind(
    exchange
      .command('propose <planId>')
      .option('--digest <digest>')
      .option('--explanation <text>')
      .option('--secret-fd <fd>'),
    (planId, options) => {
      const source = record(options) ?? {};
      const id = text(planId);
      if (id === undefined) throw new Error('A plan ID is required.');
      const planDigest = text(source.digest);
      if (planDigest === undefined) throw new Error('--digest is required.');
      const explanation = text(source.explanation);
      const input = checkedProposeInput({
        ...durableIdentity('exchange-propose'),
        planId: id,
        planDigest,
        ...(explanation === undefined ? {} : { explanation }),
      });
      return {
        command: { kind: 'exchange-propose', input },
        secretFd: secretFd(options),
      };
    },
  );
};

const referenceText = (control: ExchangePlanBlockerControl): string => {
  switch (control.kind) {
    case 'requested_execution_posture':
    case 'standing_authorization':
    case 'policy_rule':
    case 'default_decision':
      return control.kind;
    case 'limit_records':
      return 'limit_records: an amount held or used under a limit cannot be read, so this order would wait; stendar doctor names the record';
    case 'capability_control':
      return `capability_control ${control.bindingId} ${control.field}`;
    case 'provider_permission':
      return `provider_permission ${control.permission}`;
    case 'valuation_rule':
      return `valuation_rule ${control.asset}`;
  }
};

const readinessLines = (readiness: readonly ExchangeReadinessEntry[] | undefined): string[] =>
  readiness === undefined || readiness.length === 0
    ? []
    : [
        'Readiness:',
        ...readiness.map((entry) => `  ${entry.result} ${referenceText(entry.control)}`),
      ];

const priceBoundSourceLines = (
  preview: Extract<PlanOutput, { readonly kind: 'planned' }>['preview'],
  quoteAsset: string,
): string[] => {
  const source = exchangePriceBoundSourceText({
    side: preview.side,
    quoteAsset,
    source: preview,
  });
  return source === null ? [] : [`${WORST_PRICE_SET_BY}: ${source}`];
};

const plannedLines = (
  planned: Extract<PlanOutput, { readonly kind: 'planned' }>,
  quoteAsset: string,
): string[] => {
  const { preview } = planned;
  const estimates = preview.providerEstimates;
  return [
    `Plan: ${planned.planId}`,
    `Digest: ${planned.planDigest}`,
    `Quantity: ${preview.quantity}`,
    `Price bound: ${preview.priceBound}`,
    ...priceBoundSourceLines(preview, quoteAsset),
    `Fee asset: ${preview.feeAsset}`,
    `Fee rate: ${preview.feeRate ?? 'none'}`,
    `Fee bound: ${preview.feeBound}`,
    `Worst-case notional: ${preview.worstCaseNotional}`,
    `Valid until: ${planned.validUntil}`,
    `Posture: ${preview.executionPosture}`,
    ...readinessLines(planned.readiness),
    ...preview.warnings.map(
      (warning) =>
        `USDC is valued at one US dollar for this plan. Turn this off with: ${warning.turnOffCommand}`,
    ),
    ...(estimates === null || estimates.estimatedAveragePrice === null
      ? []
      : [`Provider preview: estimated average price ${estimates.estimatedAveragePrice}`]),
    ...(estimates === null || estimates.estimatedFee === null
      ? []
      : [`Provider preview: estimated fee ${estimates.estimatedFee}`]),
  ];
};

const presentationLines = (result: PlanOutput, quoteAsset: string): string[] => {
  switch (result.kind) {
    case 'planned':
      return plannedLines(result, quoteAsset);
    case 'blocked':
      return [
        `Blocked: ${result.blocker.code}: ${result.blocker.message}`,
        ...(result.blocker.control === undefined
          ? []
          : [`Control: ${referenceText(result.blocker.control)}`]),
        ...readinessLines(result.readiness),
      ];
    case 'clock_uncertain':
      return [];
  }
};

const plan = (
  input: PlanInput,
  runtime: ExchangeRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const response = yield* changeState(
      connection,
      succeededOrReported,
      exchangePlanContract.operationId,
      input,
    );
    const answer = contractResponse<PlanOutput>(runtime, response, exchangePlanContract);
    if (answer.kind === 'reported') return answer.exitCode;
    output(runtime, answer.output);
    for (const line of presentationLines(answer.output, input.quoteAsset)) {
      runtime.afterOutput(`${line}\n`);
    }
    return contractExitCode(exchangePlanContract, answer.output);
  });

const propose = (
  command: Extract<ExchangeCommand, { readonly kind: 'exchange-propose' }>,
  runtime: ExchangeRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const { idempotencyKey, callerRequestId } = command.input;
    const response = yield* changeState(
      connection,
      succeededOrReported,
      actionProposeContract.operationId,
      command.input,
      {
        idempotencyKey,
        callerRequestId,
      },
    );
    const answer = contractResponse(runtime, response, actionProposeContract);
    if (answer.kind === 'reported') return answer.exitCode;
    output(runtime, answer.output);
    if (answer.output.kind === 'accepted') {
      runtime.afterOutput(`Action ${answer.output.action.id}: ${answer.output.action.state}\n`);
    }
    return contractExitCode(actionProposeContract, answer.output);
  });

export const runExchangeCommand = (
  command: ExchangeCommand,
  runtime: ExchangeRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  command.kind === 'exchange-plan'
    ? plan(command.input, runtime, connection)
    : propose(command, runtime, connection);
