import { isAbsolute } from 'node:path';
import { z } from 'zod';

const absolutePath = z.string().refine(isAbsolute, { message: 'must be an absolute path' });
const identity = z.number().int().nonnegative();
const descriptor = z.number().int().min(3);

export const FakeCoinbaseFrontConfigurationSchema = z
  .object({
    bindAddress: z.string().min(1),
    port: z.number().int().nonnegative(),
    certificatePath: absolutePath,
    privateKeyPath: absolutePath,
    stateDirectory: absolutePath,
    exchangeConfigurationPath: absolutePath,
    uid: identity,
    gid: identity,
  })
  .strict();

export const NamespaceDaemonPlanSchema = z
  .object({
    hostsFile: absolutePath,
    loopbackHosts: z.array(z.string().min(1)).min(1),
    loopbackAddress: z.string().min(1),
    uid: identity,
    gid: identity,
    unlockPassphraseFile: absolutePath,
    unlockDescriptor: descriptor,
    admission: z.object({ socketPath: absolutePath, descriptor }).strict().nullable(),
    pidFile: absolutePath,
    stdoutLog: absolutePath,
    stderrLog: absolutePath,
    command: absolutePath,
    args: z.array(z.string()),
    environment: z.record(z.string(), z.string()),
  })
  .strict();

export const readConfigurationFile = <Output>(input: {
  readonly schema: z.ZodType<Output>;
  readonly text: string;
  readonly path: string;
}): Output => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.text);
  } catch (cause) {
    throw new Error(`${input.path} does not hold JSON`, { cause });
  }
  const read = input.schema.safeParse(parsed);
  if (!read.success) {
    throw new Error(`${input.path} does not match its schema: ${read.error.message}`);
  }
  return read.data;
};
