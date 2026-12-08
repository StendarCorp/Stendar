export const sampledProcess = { pid: 4242, startTime: '777' };

export const sleepingStat = `${String(sampledProcess.pid)} (sampled) S 1 1 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${sampledProcess.startTime}`;

export interface SleepingProcessSample {
  readonly waitChannel: string;
  readonly switchAfter?: 'stat' | 'wchan';
}

export const timerSleepSample = {
  waitChannel: 'hrtimer_nanosleep\n',
} satisfies SleepingProcessSample;

const contextSwitchStatus = (voluntary: number): string =>
  `Name:\tsampled\nvoluntary_ctxt_switches:\t${String(voluntary)}\nnonvoluntary_ctxt_switches:\t3\n`;

export const sleepingProcessReads = ({ waitChannel, switchAfter }: SleepingProcessSample) => {
  let voluntary = 10;
  return (path: string): string => {
    if (path.endsWith('/status')) return contextSwitchStatus(voluntary);
    const file = path.slice(path.lastIndexOf('/') + 1);
    if (file === switchAfter) voluntary += 1;
    return file === 'stat' ? sleepingStat : waitChannel;
  };
};
