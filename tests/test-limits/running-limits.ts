export interface RunningLimit {
  readonly limitMilliseconds?: number;
  readonly deadline: number;
}

export class RunningLimits {
  readonly #unlimitedWorkMilliseconds: number;
  #running: Required<RunningLimit>[] = [];
  #expired = 0;

  constructor(unlimitedWorkMilliseconds: number) {
    this.#unlimitedWorkMilliseconds = unlimitedWorkMilliseconds;
  }

  begin(limitMilliseconds: number, now: number): void {
    this.#expire(now);
    this.#running.push({ limitMilliseconds, deadline: now + limitMilliseconds });
    this.#running.sort((left, right) => left.deadline - right.deadline);
  }

  end(now: number): void {
    this.#expire(now);
    if (this.#expired > 0) this.#expired -= 1;
    else this.#running.shift();
  }

  current(now: number): RunningLimit {
    this.#expire(now);
    const last = this.#running.at(-1);
    const unlimitedWork = { deadline: now + this.#unlimitedWorkMilliseconds };
    if (last === undefined) return unlimitedWork;
    return this.#expired > 0 && last.deadline < unlimitedWork.deadline ? unlimitedWork : last;
  }

  #expire(now: number): void {
    const running = this.#running.filter(({ deadline }) => deadline > now);
    this.#expired += this.#running.length - running.length;
    this.#running = running;
  }
}
