export type StrykerRunMode = 'dry-run' | 'mutant';

declare module 'vitest' {
  interface ProvidedContext {
    readonly mode: StrykerRunMode;
  }
}
