import console from 'node:console';

export interface CLIOutput {
  log(...values: unknown[]): void;
  warn(...values: unknown[]): void;
  error(...values: unknown[]): void;
}

export const cliOutput: CLIOutput = console;
