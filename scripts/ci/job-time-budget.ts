import { pathToFileURL } from 'node:url';

export const startVariable = 'STENDAR_JOB_STARTED_AT';
export const budgetShare = 0.8;

export interface JobTimeVerdict {
  readonly withinBudget: boolean;
  readonly message: string;
}

export const jobTimeVerdict = ({
  startedAtSeconds,
  nowSeconds,
  limitMinutes,
}: {
  readonly startedAtSeconds: number;
  readonly nowSeconds: number;
  readonly limitMinutes: number;
}): JobTimeVerdict => {
  const usedMinutes = (nowSeconds - startedAtSeconds) / 60;
  const budgetMinutes = limitMinutes * budgetShare;
  const used = `${usedMinutes.toFixed(1)} of its ${String(limitMinutes)}-minute limit`;
  return usedMinutes > budgetMinutes
    ? {
        withinBudget: false,
        message: `::error::This job used ${used}, more than ${String(budgetShare * 100)}%. Split or shorten it before GitHub cancels it at the limit.`,
      }
    : { withinBudget: true, message: `This job used ${used}.` };
};

const wholeNumber = (value: string | undefined, label: string): number => {
  if (!/^[1-9][0-9]*$/u.test(String(value))) {
    throw new TypeError(`${label} must be a positive whole number, got ${String(value)}`);
  }
  return Number(value);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const verdict = jobTimeVerdict({
    startedAtSeconds: wholeNumber(process.env[startVariable], startVariable),
    nowSeconds: Math.floor(Date.now() / 1000),
    limitMinutes: wholeNumber(process.argv[2], 'the timeout-minutes argument'),
  });
  process.stdout.write(`${verdict.message}\n`);
  if (!verdict.withinBudget) process.exitCode = 1;
}
