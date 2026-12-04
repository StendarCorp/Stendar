export const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : undefined;

export const errnoPathOf = (cause: unknown): string | undefined =>
  cause instanceof Error && 'path' in cause && typeof cause.path === 'string'
    ? cause.path
    : undefined;

export const errnoDestinationOf = (cause: unknown): string | undefined =>
  cause instanceof Error && 'dest' in cause && typeof cause.dest === 'string'
    ? cause.dest
    : undefined;
