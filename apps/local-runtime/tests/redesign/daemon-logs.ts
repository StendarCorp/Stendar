import { z } from 'zod';
import type { DisclosureDiagnostic } from '@stendar/control/contracts/domain-envelopes';
import { createRuntimeLogger, daemonLogLayer } from '../../src/composition/daemon.js';

export interface DaemonLogEntry {
  readonly level: string;
  readonly message: string;
  readonly context: Readonly<Record<string, unknown>>;
}

const WrittenLineSchema = z.object({
  level: z.string(),
  msg: z.string(),
  context: z.record(z.string(), z.unknown()),
});

export const daemonLogs = (
  entries: DaemonLogEntry[] = [],
  diagnostics: DisclosureDiagnostic[] = [],
  lines: string[] = [],
) => ({
  entries,
  diagnostics,
  lines,
  layer: daemonLogLayer(
    createRuntimeLogger((_level, payload) => {
      lines.push(payload);
      const written = WrittenLineSchema.parse(JSON.parse(payload));
      entries.push({ level: written.level, message: written.msg, context: written.context });
    }),
    (diagnostic) => {
      diagnostics.push(diagnostic);
    },
  ),
});
