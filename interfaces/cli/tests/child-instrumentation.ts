export const harnessLoadedChannel = 'stendar:pty-harness-loaded';

export const childNodeOptionsVariable = 'STENDAR_TEST_CHILD_NODE_OPTIONS';

export const childNodeOptions = (
  env: Readonly<Record<string, string | undefined>>,
): { readonly NODE_OPTIONS?: string } => {
  const preload = env[childNodeOptionsVariable];
  return preload === undefined ? {} : { NODE_OPTIONS: preload };
};
