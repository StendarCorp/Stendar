import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  daemonRunStates,
  readCustodyRecord,
  readDaemonRunRecord,
  readProcessStartTime,
} from '@stendar/client-protocol/installation';
import { z } from 'zod';

import { failureDetail, reportedFailure } from '../failure-detail.js';
import { delay } from '../bounded-io.js';
import { readComposedLiveness } from '../composed-client.js';
import {
  failed,
  passed,
  isUnparsed,
  unparsed,
  verifierSetupArguments,
  verdict,
} from '../scenario-support.js';
import type { CommandOutput } from '../product-command.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';

const statusSchema = z.union([
  z.object({
    requestId: z.string(),
    result: z.object({
      enrollment: z.enum(['initialized']),
      occupancyHeld: z.boolean(),
    }),
  }),
  z.object({
    enrollment: z.enum(['initialized']),
    occupancyHeld: z.boolean(),
  }),
]);

const doctorReportSchema = z.object({
  kind: z.literal('doctor'),
  parts: z.array(z.object({ kind: z.string(), cause: z.string() })),
});

const doctorEnvelopeSchema = z.object({ requestId: z.string(), result: doctorReportSchema });

type DoctorReport = z.infer<typeof doctorReportSchema>;

const doctorNeedsAction = 5;
const doctorRetryMilliseconds = 5_000;
const doctorStabilityDeadlineMilliseconds = 75_000;
const healthyCauses = ['trust_record_valid', 'running', 'enrolled'] as const;

const doctorReportOf = (run: {
  readonly status: number | null;
  readonly stdout: string;
}): DoctorReport | typeof unparsed => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return unparsed;
  }
  if (run.status === 0) {
    const report = doctorReportSchema.safeParse(parsed);
    return report.success ? report.data : unparsed;
  }
  const envelope = doctorEnvelopeSchema.safeParse(parsed);
  return envelope.success ? envelope.data.result : unparsed;
};

const refusedLogin = (report: DoctorReport | typeof unparsed): boolean =>
  !isUnparsed(report) && report.parts.some((part) => part.cause === 'login_refused');

const doctorVerdict = async (input: {
  readonly run: { readonly status: number | null; readonly stdout: string };
  readonly scratchRoot: string;
  readonly startupNonce: string;
  readonly signal: AbortSignal;
}): Promise<InvariantResult> => {
  const id = 'daemon-doctor-trust-match';
  if (input.run.status !== 0) return failed(id, `doctor exited ${String(input.run.status)}`);
  const report = doctorReportOf(input.run);
  if (isUnparsed(report)) return failed(id, 'doctor did not print a doctor report');
  const missing = healthyCauses.filter(
    (cause) => !report.parts.some((part) => part.cause === cause),
  );
  if (missing.length > 0) return failed(id, `doctor report lacked ${missing.join(', ')}`);
  const probed = await readComposedLiveness(input.scratchRoot, input.signal);
  return probed?.startupNonce === input.startupNonce
    ? passed(id)
    : failed(id, 'liveness after doctor did not carry the captured startup nonce');
};

const adoptedRunRecord = (context: ScenarioContext): InvariantResult => {
  const id = 'daemon-run-record-adopted';
  const recorded = readDaemonRunRecord(join(context.scratchRoot, 'state'));
  context.writeEvidence(
    '02-run-record.json',
    JSON.stringify(recorded.kind === 'present' ? recorded.record : { kind: recorded.kind }),
  );
  if (recorded.kind !== 'present' || !('pid' in recorded.record)) {
    return failed(id, `setup left a run record that was ${recorded.kind}`);
  }
  const { pid, startTimeTicks, end } = recorded.record;
  if (end.kind !== 'started') return failed(id, `the run record ended ${end.kind}`);
  if (pid !== context.daemonPid) {
    return failed(id, 'the run record named another daemon than the one the runner adopted');
  }
  return readProcessStartTime(pid) === startTimeTicks
    ? passed(id)
    : failed(id, 'the run record start time did not match the adopted daemon');
};

const createdInstallation = (status: CommandOutput): InvariantResult => {
  const id = 'daemon-setup-created-installation';
  if (status.status !== 0) return failed(id, `status exited ${String(status.status)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(status.stdout);
  } catch {
    return failed(id, 'status did not print JSON');
  }
  const read = statusSchema.safeParse(parsed);
  if (!read.success) return failed(id, `status did not match: ${read.error.message.slice(0, 300)}`);
  const enrollment = 'result' in read.data ? read.data.result.enrollment : read.data.enrollment;
  return enrollment === 'initialized'
    ? passed(id)
    : failed(id, 'the installation the runner set up did not report initialized enrollment');
};

const custodyInstallation = 'custody-installation';
const rejectionExitCode = 2;

const lastJsonLine = (stdout: string): unknown => {
  try {
    return JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    return unparsed;
  }
};

const fieldOf = (value: unknown, field: string): unknown =>
  typeof value === 'object' && value !== null
    ? Object.entries(value).find(([key]) => key === field)?.[1]
    : undefined;

const resultKind = (stdout: string): unknown => {
  const parsed = lastJsonLine(stdout);
  return fieldOf(
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed,
    'kind',
  );
};

const daemonRunState = (stdout: string): unknown => fieldOf(lastJsonLine(stdout), 'runState');

const reportedRunState = (stdout: string) => {
  const response = lastJsonLine(stdout);
  const state = fieldOf(response, 'runState') ?? fieldOf(fieldOf(response, 'result'), 'runState');
  return daemonRunStates.find((value) => value === state) ?? 'an unrecognized state';
};

const failureCodeOf = (stdout: string): unknown =>
  fieldOf(fieldOf(lastJsonLine(stdout), 'result'), 'code');

const unsetInstallation = 'unset-installation';
const setupStep = '`stendar setup`';

async function runThenStop(
  action: () => Promise<void>,
  run: (args: readonly string[]) => Promise<CommandOutput>,
) {
  const failures: unknown[] = [];
  try {
    await action();
  } catch (cause) {
    failures.push(cause);
  }
  try {
    const stopped = await run(['daemon', 'stop']);
    if (stopped.status !== 0)
      failures.push(reportedFailure(`Nested installation stop exited ${String(stopped.status)}`));
  } catch (cause) {
    failures.push(cause);
  }
  if (failures.length > 0) {
    const detail = failures.map((cause) => failureDetail(cause)).join('. ');
    throw reportedFailure(detail, { cause: new AggregateError(failures, detail) });
  }
}

const startBeforeSetupRefused = async (context: ScenarioContext): Promise<InvariantResult> => {
  const id = 'daemon-start-before-setup-refused';
  const unlockPassphrase = `verify unset unlock ${randomBytes(24).toString('base64url')}`;
  context.rememberSecret(unlockPassphrase);
  const run = (args: readonly string[], inputDescriptor?: string) =>
    context.runCliInInstallation({
      installation: unsetInstallation,
      args,
      ...(inputDescriptor === undefined ? {} : { inputDescriptor }),
    });
  let reason: string | undefined;
  try {
    await runThenStop(async () => {
      const refused = await run(
        ['daemon', 'start', '--unlock-secret-fd', '3', '--automation'],
        `${unlockPassphrase}\n`,
      );
      if (refused.status !== rejectionExitCode)
        reason = `a start before setup exited ${String(refused.status)}`;
      else if (failureCodeOf(refused.stdout) !== 'not_set_up')
        reason = 'a start before setup did not report not_set_up';
      else if (!refused.stderr.includes(setupStep))
        reason = 'a start before setup did not name stendar setup';
      const status = await run(['daemon', 'status']);
      if (daemonRunState(status.stdout) !== 'never_started')
        reason ??= 'a start before setup left a daemon run record';
      context.writeEvidence('10-start-before-setup.json', refused.stdout);
    }, run);
  } catch (cause) {
    const detail = failureDetail(cause);
    return failed(id, reason === undefined ? detail : reason + '. ' + detail);
  }
  return reason === undefined ? passed(id) : failed(id, reason);
};

const rejectedUnlockMessage = 'unlock passphrase rejected';
const rejectedUnlockBoundMilliseconds = 45_000;

const custodyEndState = async (
  context: ScenarioContext,
  results: InvariantResult[],
): Promise<void> => {
  const unlockPassphrase = `verify unlock ${randomBytes(24).toString('base64url')}`;
  const wrongUnlockPassphrase = `verify wrong unlock ${randomBytes(24).toString('base64url')}`;
  context.rememberSecret(unlockPassphrase);
  context.rememberSecret(wrongUnlockPassphrase);
  const installationRoot = join(context.scratchRoot, custodyInstallation);
  let exposed = false;
  let unreadable = false;
  const inspect = (text: string) => {
    exposed ||= text.includes(unlockPassphrase) || text.includes(wrongUnlockPassphrase);
  };
  const inspectOutput = (output: CommandOutput) => {
    inspect(output.stdout);
    inspect(output.stderr);
  };
  const inspectLogs = () => {
    for (const name of ['daemon-stderr.log', 'runtime.log']) {
      const path = join(installationRoot, 'state', name);
      try {
        const file = lstatSync(path, { throwIfNoEntry: false });
        if (!file) continue;
        if (!file.isFile()) unreadable = true;
        else inspect(readFileSync(path, 'utf8'));
      } catch {
        unreadable = true;
      }
    }
  };
  const run = async (
    args: readonly string[],
    options: { readonly input?: string; readonly inputDescriptor?: string } = {},
  ): Promise<CommandOutput> => {
    const result = await context.runCliInInstallation({
      installation: custodyInstallation,
      args,
      ...options,
      onRejectedOutput: inspectOutput,
    });
    inspectOutput(result);
    return result;
  };
  // Keep the current step's safe outcome until its checks and evidence are complete.
  let observation: string | undefined;
  const exercise = async () => {
    const setup = await run([...verifierSetupArguments, '--unlock-secret-fd', '3'], {
      input: `${context.passphrase}\n`,
      inputDescriptor: `${unlockPassphrase}\n`,
    });
    observation = `setup exited ${String(setup.status)}`;
    context.writeEvidence('06-custody-setup.json', setup.stdout);
    const custody = readCustodyRecord(join(installationRoot, 'config'));
    const recorded =
      setup.status === 0 && custody.kind === 'present' && custody.mode === 'encrypted-file';
    results.push(
      recorded
        ? passed('daemon-custody-setup-descriptor')
        : failed('daemon-custody-setup-descriptor', `${observation} with custody ${custody.kind}`),
    );
    observation = undefined;
    const stopped = await run(['daemon', 'stop']);
    const refused = await run(['daemon', 'start', '--automation']);
    observation = `a start without the unlock passphrase exited ${String(refused.status)}`;
    const afterRefusal = await run(['daemon', 'status']);
    observation += ` and left ${reportedRunState(afterRefusal.stdout)}`;
    context.writeEvidence('07-restart-refused.json', refused.stdout);
    results.push(
      stopped.status === 0 &&
        refused.status === rejectionExitCode &&
        daemonRunState(afterRefusal.stdout) === 'stopped'
        ? passed('daemon-restart-requires-unlock')
        : failed('daemon-restart-requires-unlock', observation),
    );
    observation = undefined;
    const locked = await run(['daemon', 'start', '--locked']);
    observation = `a locked start exited ${String(locked.status)}`;
    const whileLocked = await run(['daemon', 'status']);
    observation += ` and left ${reportedRunState(whileLocked.stdout)}`;
    context.writeEvidence('11-locked-start.json', locked.stdout);
    results.push(
      locked.status === 0 &&
        resultKind(locked.stdout) === 'locked' &&
        daemonRunState(whileLocked.stdout) === 'locked'
        ? passed('daemon-locked-start-without-passphrase')
        : failed('daemon-locked-start-without-passphrase', observation),
    );
    observation = undefined;
    const pipedUnlock = await run(['daemon', 'unlock'], { input: `${unlockPassphrase}\n` });
    observation = `a piped unlock exited ${String(pipedUnlock.status)}`;
    const afterPipedUnlock = await run(['daemon', 'status']);
    observation += ` and left ${reportedRunState(afterPipedUnlock.stdout)}`;
    context.writeEvidence('12-unlock-piped.json', pipedUnlock.stdout);
    const stoppedLocked = await run(['daemon', 'stop']);
    const afterLockedStop = await run(['daemon', 'status']);
    results.push(
      pipedUnlock.status === rejectionExitCode &&
        daemonRunState(afterPipedUnlock.stdout) === 'locked' &&
        stoppedLocked.status === 0 &&
        daemonRunState(afterLockedStop.stdout) === 'stopped'
        ? passed('daemon-unlock-refuses-piped-passphrase')
        : failed('daemon-unlock-refuses-piped-passphrase', observation),
    );
    observation = undefined;
    const wrongStartedAt = Date.now();
    const wrong = await run(['daemon', 'start', '--unlock-secret-fd', '3', '--automation'], {
      inputDescriptor: `${wrongUnlockPassphrase}\n`,
    });
    const wrongElapsed = Date.now() - wrongStartedAt;
    observation = `a start with a wrong unlock passphrase exited ${String(wrong.status)} after ${String(wrongElapsed)} ms`;
    const afterWrong = await run(['daemon', 'status']);
    observation += ` and left ${reportedRunState(afterWrong.stdout)}`;
    context.writeEvidence('09-restart-wrong-unlock.json', wrong.stdout);
    results.push(
      wrong.status === rejectionExitCode &&
        wrong.stderr.includes(rejectedUnlockMessage) &&
        wrongElapsed < rejectedUnlockBoundMilliseconds &&
        daemonRunState(afterWrong.stdout) !== 'running'
        ? passed('daemon-wrong-unlock-rejected')
        : failed('daemon-wrong-unlock-rejected', observation),
    );
    observation = undefined;
    const restarted = await run(['daemon', 'start', '--unlock-secret-fd', '3', '--automation'], {
      inputDescriptor: `${unlockPassphrase}\n`,
    });
    observation = `a start with the unlock passphrase exited ${String(restarted.status)}`;
    const again = await run(verifierSetupArguments);
    observation += `. The repeated setup exited ${String(again.status)}`;
    context.writeEvidence('08-restart.json', restarted.stdout);
    results.push(
      restarted.status === 0 &&
        resultKind(restarted.stdout) === 'started' &&
        again.status === 0 &&
        resultKind(again.stdout) === 'initialized'
        ? passed('daemon-restart-through-descriptor')
        : failed('daemon-restart-through-descriptor', observation),
    );
  };
  let interruption: Error | undefined;
  try {
    await runThenStop(exercise, (args) => {
      inspectLogs();
      return run(args);
    });
  } catch (cause) {
    interruption = reportedFailure(failureDetail(cause), { cause });
  }
  inspectLogs();
  const failures = [
    ...(unreadable ? ['The verifier could not read the final custody logs'] : []),
    ...(interruption ? [failureDetail(interruption)] : []),
  ];
  const detail = [observation, ...failures].filter(Boolean).join('. ');
  results.push(
    verdict('daemon-unlock-passphrase-unprinted', [
      ...(exposed ? ['an output carried the unlock passphrase'] : []),
      ...(failures.length
        ? ['The verifier could not inspect all custody output and final logs. ' + detail]
        : []),
    ]),
  );
  if (failures.length) throw reportedFailure(detail, { cause: interruption });
};

export const daemonAndDoctorScenario: ScenarioModule = {
  name: 'daemon-and-doctor',
  invariantIds: [
    'daemon-isolated-startup',
    'daemon-startup-nonce',
    'daemon-tls-liveness',
    'daemon-run-record-adopted',
    'daemon-setup-created-installation',
    'daemon-doctor-trust-match',
    'daemon-custody-setup-descriptor',
    'daemon-restart-requires-unlock',
    'daemon-locked-start-without-passphrase',
    'daemon-unlock-refuses-piped-passphrase',
    'daemon-wrong-unlock-rejected',
    'daemon-restart-through-descriptor',
    'daemon-unlock-passphrase-unprinted',
    'daemon-start-before-setup-refused',
  ],
  prerequisites: [],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    '01-liveness.json',
    '02-run-record.json',
    '03-status-initialized.json',
    '05-doctor.json',
    '06-custody-setup.json',
    '07-restart-refused.json',
    '08-restart.json',
    '09-restart-wrong-unlock.json',
    '10-start-before-setup.json',
    '11-locked-start.json',
    '12-unlock-piped.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const results: InvariantResult[] = [];
      const liveness = await readComposedLiveness(context.scratchRoot, context.signal);
      context.writeEvidence('01-liveness.json', JSON.stringify(liveness ?? null));
      if (!liveness) {
        return [
          failed('daemon-isolated-startup', 'composed daemon did not answer liveness'),
          failed('daemon-startup-nonce', 'startup nonce was not proved'),
          failed('daemon-tls-liveness', 'TLS liveness was missing'),
          failed('daemon-run-record-adopted', 'not reached'),
          failed('daemon-setup-created-installation', 'not reached'),
          failed('daemon-doctor-trust-match', 'not reached'),
          failed('daemon-custody-setup-descriptor', 'not reached'),
          failed('daemon-restart-requires-unlock', 'not reached'),
          failed('daemon-locked-start-without-passphrase', 'not reached'),
          failed('daemon-unlock-refuses-piped-passphrase', 'not reached'),
          failed('daemon-wrong-unlock-rejected', 'not reached'),
          failed('daemon-restart-through-descriptor', 'not reached'),
          failed('daemon-unlock-passphrase-unprinted', 'not reached'),
          failed('daemon-start-before-setup-refused', 'not reached'),
        ];
      }
      results.push(passed('daemon-isolated-startup'));
      results.push(
        liveness.startupNonce === context.startupNonce
          ? passed('daemon-startup-nonce')
          : failed('daemon-startup-nonce', 'liveness nonce did not match the captured daemon'),
      );
      results.push(passed('daemon-tls-liveness'));
      results.push(adoptedRunRecord(context));
      const after = await context.runCliResult(
        ['status', '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('03-status-initialized.json', after.stdout);
      results.push(createdInstallation(after));
      const deadline = Date.now() + doctorStabilityDeadlineMilliseconds;
      let doctorRun = await context.runCliResult(
        ['doctor', '--automation'],
        `${context.passphrase}\n`,
      );
      while (
        doctorRun.status === doctorNeedsAction &&
        refusedLogin(doctorReportOf(doctorRun)) &&
        Date.now() < deadline &&
        !context.signal.aborted
      ) {
        await delay(doctorRetryMilliseconds, context.signal);
        doctorRun = await context.runCliResult(
          ['doctor', '--automation'],
          `${context.passphrase}\n`,
        );
      }
      context.writeEvidence('05-doctor.json', doctorRun.stdout);
      results.push(
        await doctorVerdict({
          run: doctorRun,
          scratchRoot: context.scratchRoot,
          startupNonce: context.startupNonce,
          signal: context.signal,
        }),
      );
      try {
        await custodyEndState(context, results);
        results.push(await startBeforeSetupRefused(context));
      } catch (cause) {
        const detail = failureDetail(cause);
        for (const id of daemonAndDoctorScenario.invariantIds) {
          if (results.some((row) => row.id === id)) continue;
          results.push(failed(id, detail));
        }
      }
      return results;
    },
  },
};
