export const failureCode = (cause: unknown): string =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : cause instanceof Error
      ? cause.message
      : String(cause);

export const notRegularFile = (fullPath: string): Error =>
  new Error(`${fullPath} is not a regular file or a symbolic link`);

export const unreadableTrackedFile = (file: string, cause: unknown): string => {
  const reason = failureCode(cause);
  const step =
    reason === 'ENOENT'
      ? 'Restore it, or remove it from the index with git rm.'
      : 'Make it a readable regular file, then run the check again.';
  return `${file}: this tracked file could not be read (${reason}), so it was not checked. ${step}`;
};
