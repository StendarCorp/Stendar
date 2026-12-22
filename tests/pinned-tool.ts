import { inject } from 'vitest';

export type PinnedTool = { readonly path: string } | { readonly failure: string };

interface PinnedTools {
  readonly gitleaks: PinnedTool;
  readonly tla2tools: PinnedTool;
}

declare module 'vitest' {
  export interface ProvidedContext {
    readonly pinnedTools: PinnedTools | undefined;
  }
}

export const pinnedTool = (name: keyof PinnedTools): string => {
  const tool = inject('pinnedTools')?.[name];
  if (tool === undefined) {
    throw new Error(
      `${name} is ready only for the tests listed in pinnedToolTests in tests/integration/vitest.config.ts. Add this test file there.`,
    );
  }
  if ('failure' in tool) throw new Error(tool.failure);
  return tool.path;
};
