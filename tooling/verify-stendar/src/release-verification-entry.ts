import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { builtVerificationDaemonEntry, type ProductLaunch } from './types.js';

const venueManifestSchema = z.object({
  dependencies: z.record(z.string(), z.string()),
});

export type VerificationEntryLaunch =
  | { readonly kind: 'ready'; readonly launch: ProductLaunch }
  | { readonly kind: 'refused'; readonly detail: string };

const venueDirectory = dirname(dirname(builtVerificationDaemonEntry));

const venueEntry = relative(venueDirectory, builtVerificationDaemonEntry);

const releaseNode = (releaseRoot: string): string => join(releaseRoot, 'node', 'bin', 'node');

const releaseCli = (releaseRoot: string): string => join(releaseRoot, 'lib', 'cli');

function causeMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function releaseDaemonLaunch(releaseRoot: string): ProductLaunch {
  return {
    command: releaseNode(releaseRoot),
    args: [createRequire(join(releaseCli(releaseRoot), 'package.json')).resolve('local-runtime')],
  };
}

export function stageReleaseVerificationEntry(input: {
  readonly workspaceRoot: string;
  readonly releaseRoot: string;
  readonly stagingRoot: string;
}): VerificationEntryLaunch {
  let packages: string;
  try {
    packages = dirname(
      realpathSync(join(releaseCli(input.releaseRoot), 'node_modules', 'local-runtime')),
    );
  } catch (cause) {
    return {
      kind: 'refused',
      detail: `${input.releaseRoot} has no local-runtime package beside its CLI (${causeMessage(cause)})`,
    };
  }
  const venueRoot = join(input.workspaceRoot, venueDirectory);
  if (!existsSync(join(venueRoot, venueEntry))) {
    return {
      kind: 'refused',
      detail: `${join(venueRoot, venueEntry)} is not built; run corepack pnpm --filter @stendar/verification-venue build`,
    };
  }
  const manifest = venueManifestSchema.parse(
    JSON.parse(readFileSync(join(venueRoot, 'package.json'), 'utf8')),
  );
  const staged = join(input.stagingRoot, 'verification-venue');
  rmSync(staged, { recursive: true, force: true });
  mkdirSync(join(staged, 'node_modules'), { recursive: true, mode: 0o700 });
  cpSync(join(venueRoot, 'package.json'), join(staged, 'package.json'));
  cpSync(join(venueRoot, 'dist'), join(staged, 'dist'), { recursive: true });
  for (const name of Object.keys(manifest.dependencies)) {
    let target: string;
    try {
      target = realpathSync(join(packages, name));
    } catch (cause) {
      return {
        kind: 'refused',
        detail: `the release ships no ${name} beside local-runtime, which the verification entry needs (${causeMessage(cause)})`,
      };
    }
    const link = join(staged, 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
    symlinkSync(target, link, 'dir');
  }
  return {
    kind: 'ready',
    launch: { command: releaseNode(input.releaseRoot), args: [join(staged, venueEntry)] },
  };
}
