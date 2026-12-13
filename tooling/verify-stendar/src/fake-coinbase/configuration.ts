import { isAbsolute } from 'node:path';
import { z } from 'zod';

const absolutePath = z.string().refine(isAbsolute, { message: 'must be an absolute path' });
const identity = z.number().int().nonnegative();
const descriptor = z.number().int().min(3);
const plannedAt = z.number().int().nonnegative();

export const clockAgreementMilliseconds = 60 * 60 * 1000;

export const clockDisagreement = (input: {
  readonly plannedAt: number;
  readonly now: number;
}): string | undefined =>
  Math.abs(input.now - input.plannedAt) <= clockAgreementMilliseconds
    ? undefined
    : `this program reads the time as ${new Date(input.now).toISOString()}, but the verifier that planned it read ${new Date(input.plannedAt).toISOString()}. The verifier and every program it starts must read one clock, so whatever started this program changed its clock, for example an elevation that dropped the Node options of the run.`;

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
    plannedAt,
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
    plannedAt,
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
