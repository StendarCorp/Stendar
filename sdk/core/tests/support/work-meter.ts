import { type ChildProcess, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedChildEnvironment } from '../../../../tests/isolated-home.ts';
import type { MeterKind, WorkMeasures } from './work-measures.ts';
import type { WorkResponse } from './work-meter-process.ts';

export interface SanitizerWorkMeter {
  readonly measure: (text: string, budget?: Partial<WorkMeasures>) => Promise<WorkMeasures>;
  readonly close: () => void;
}

const UNOPTIMIZED = ['--no-turbofan', '--no-maglev'];

const nextMessage = async (meter: ChildProcess): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const settle = (settled: () => void): void => {
      meter.off('message', onMessage);
      meter.off('error', onError);
      meter.off('exit', onExit);
      settled();
    };
    const onMessage = (message: unknown): void => {
      settle(() => {
        resolve(message);
      });
    };
    const onError = (error: Error): void => {
      settle(() => {
        reject(error);
      });
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      settle(() => {
        reject(new Error(`the work meter stopped (exit code ${code}, signal ${signal})`));
      });
    };
    meter.on('message', onMessage);
    meter.on('error', onError);
    meter.on('exit', onExit);
  });

const startMeter = async (kind: MeterKind): Promise<ChildProcess> => {
  const meter = fork(fileURLToPath(new URL('work-meter-process.ts', import.meta.url)), [kind], {
    env: { ...isolatedChildEnvironment() },
    execArgv: kind === 'source' ? UNOPTIMIZED : [],
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await nextMessage(meter);
  return meter;
};

export const openSanitizerWorkMeter = async (kind: MeterKind): Promise<SanitizerWorkMeter> => {
  let meter = await startMeter(kind);
  let busy = false;
  const measure = async (
    text: string,
    budget: Partial<WorkMeasures> = {},
  ): Promise<WorkMeasures> => {
    if (busy) {
      meter.kill();
      meter = await startMeter(kind);
    }
    const current = meter;
    busy = true;
    try {
      const answer = nextMessage(current);
      current.send({ text, budget });
      const response = (await answer) as WorkResponse;
      if ('failure' in response) throw new Error(response.failure);
      return response.measures;
    } finally {
      if (current === meter) busy = false;
    }
  };
  const close = (): void => {
    meter.disconnect();
  };
  return { measure, close };
};
