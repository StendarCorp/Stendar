const reasons = new WeakMap<Error, { detail: string; status: number | null | undefined }>();

export function reportCause(error: Error, detail: string, status?: number | null): Error {
  reasons.set(error, { detail, status });
  return error;
}

export function reportedFailure(
  detail: string,
  options?: ErrorOptions,
  status?: number | null,
): Error {
  return reportCause(new Error(detail, options), detail, status);
}

export function failureDetail(cause: unknown, fallback = 'scenario failed'): string {
  return (cause instanceof Error ? reasons.get(cause)?.detail : undefined) ?? fallback;
}

export function failedCommandStatus(cause: unknown) {
  return cause instanceof Error ? reasons.get(cause)?.status : undefined;
}
