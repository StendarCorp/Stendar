import { z } from 'zod';

import { delay } from '../bounded-io.js';
import { composedClient } from '../composed-client.js';
import { failed, passed } from '../scenario-support.js';
import type { CommandOutput } from '../product-command.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtDaemonEntry } from '../types.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const operationReferenceSchema = z
  .object({
    revision: z.literal('operation-reference.v1'),
    kind: z.literal('operation-reference'),
    operationId: z.string().min(1),
    contractVersion: z.number().int().positive(),
    inputDigest: digest,
    outputDigest: digest,
    contractDigest: digest,
  })
  .strict();
const describedSchema = z.object({
  result: z.object({
    kind: z.literal('operation-described'),
    contract: operationReferenceSchema,
  }),
});
const invocationSchema = z.object({
  result: z.object({
    kind: z.literal('normalized-result'),
    output: z.unknown(),
  }),
});
const issueSchema = z.object({
  kind: z.literal('credential-issued'),
  credentialId: z.string().min(1),
});
const auditReadSchema = z.object({
  accepted: z.literal(true),
  records: z.array(
    z.object({
      eventType: z.string(),
      subjectCredentialIds: z.array(z.string()),
    }),
  ),
});
const enrollmentStateSchema = z.object({ payload: z.object({ kind: z.string() }) });
const statusSchema = z.union([
  z.object({ result: z.object({ enrollment: z.literal('initialized') }) }),
  z.object({ enrollment: z.literal('initialized') }),
]);

export function credentialEnrollmentResult(enrollment: unknown): InvariantResult {
  const enrollmentState = enrollmentStateSchema.parse(enrollment).payload.kind;
  return enrollmentState === 'initialized'
    ? passed('credential-enrollment')
    : failed('credential-enrollment', `identity.enrollment.begin reported ${enrollmentState}`);
}

export function parseDescribedOperation(value: unknown): z.infer<typeof operationReferenceSchema> {
  return describedSchema.parse(value).result.contract;
}

export function parseInvocationOutput(value: unknown): unknown {
  return invocationSchema.parse(value).result.output;
}

export function assessCredentialAuditRecords(
  records: readonly {
    readonly eventType: string;
    readonly subjectCredentialIds: readonly string[];
  }[],
  credentialId: string,
): string[] {
  const failures: string[] = [];
  if (!records.some((record) => record.eventType === 'identity.human.enrolled')) {
    failures.push('enrollment record missing');
  }
  if (
    !records.some(
      (record) =>
        (record.eventType === 'authority.control-change.decide' ||
          record.eventType === 'authority.issuance-secret.revealed') &&
        record.subjectCredentialIds.includes(credentialId),
    )
  ) {
    failures.push('credential issuance record missing');
  }
  if (
    !records.some(
      (record) =>
        record.eventType === 'identity.credential.revoked' &&
        record.subjectCredentialIds.includes(credentialId),
    )
  ) {
    failures.push('credential revocation record missing');
  }
  return failures;
}

export function scopedCredentialAuditFailures(
  records: readonly {
    readonly eventType: string;
    readonly subjectCredentialIds: readonly string[];
  }[],
  credentialId: string,
): string[] {
  if (records.length === 0) return ['credential audit read returned no records'];
  if (!records.some((record) => record.subjectCredentialIds.includes(credentialId))) {
    return ['credential audit read returned no own records'];
  }
  if (!records.every((record) => record.subjectCredentialIds.includes(credentialId))) {
    return ['credential audit read returned a foreign record'];
  }
  return [];
}

const describe = async (
  context: ScenarioContext,
  operationId: string,
  secret: string,
): Promise<z.infer<typeof operationReferenceSchema>> => {
  const result = await context.runCliResult(['describe', operationId], `${secret}\n`);
  if (result.status !== 0) throw new Error(`describe ${operationId} failed`);
  return parseDescribedOperation(JSON.parse(result.stdout));
};

const invoke = async (
  context: ScenarioContext,
  operation: z.infer<typeof operationReferenceSchema>,
  input: unknown,
  secret: string,
) =>
  context.runCliResult(
    [
      'invoke',
      operation.operationId,
      '--input',
      JSON.stringify(input),
      '--contract-version',
      String(operation.contractVersion),
      '--input-digest',
      operation.inputDigest,
      '--output-digest',
      operation.outputDigest,
      '--contract-digest',
      operation.contractDigest,
    ],
    `${secret}\n`,
  );

const waitForInitializedStatus = async (context: ScenarioContext) => {
  const deadline = Date.now() + 75_000;
  let last = await context.runCliResult(['status', '--automation'], `${context.passphrase}\n`);
  while (last.status !== 0 && Date.now() < deadline) {
    await delay(1_000, context.signal);
    last = await context.runCliResult(['status', '--automation'], `${context.passphrase}\n`);
  }
  return last;
};

const unauthenticated = (result: {
  readonly status: number | null;
  readonly stdout: string;
}): boolean => result.status !== 0 && result.stdout.includes('"code":"AUTHENTICATION_REJECTED"');

const commandEvidence = (result: CommandOutput): string =>
  JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr });

export const revocationPersistenceFailures = (input: {
  readonly revoked: boolean;
  readonly statusInitialized: boolean;
  readonly postRestartUnauthenticated: boolean;
  readonly auditVerified: boolean;
  readonly auditRecordFailures: readonly string[];
}): string[] => {
  const failures = [...input.auditRecordFailures];
  if (!input.revoked) failures.push('credential revocation missing');
  if (!input.statusInitialized) failures.push('restart status was not initialized');
  if (!input.postRestartUnauthenticated) {
    failures.push('post-restart credential invocation was authenticated');
  }
  if (!input.auditVerified) failures.push('audit verification failed');
  return failures;
};

export const credentialRevocationScenario: ScenarioModule = {
  name: 'credential-revocation',
  invariantIds: [
    'credential-enrollment',
    'credential-issuance',
    'credential-scoped-read',
    'credential-revocation',
    'credential-restart-persistence',
  ],
  prerequisites: ['daemon-and-doctor'],
  entrypoints: [builtDaemonEntry, builtCliEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    '19-credential-enrollment.json',
    '20-credential-issue.json',
    '21-credential-self-read.json',
    '22-credential-audit-read.json',
    '23-credential-revoke.json',
    '24-credential-revoked-invoke.json',
    '25-credential-restart-status.json',
    '26-credential-restart-invoke.json',
    '27-credential-restart-audit-read.json',
    '28-credential-restart-audit-verify.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const enrollment = await composedClient(context.scratchRoot, context.signal).ceremony({
        method: 'identity.enrollment.begin',
        payload: {},
      });
      context.writeEvidence('19-credential-enrollment.json', JSON.stringify(enrollment));
      const enrollmentResult = credentialEnrollmentResult(enrollment);
      if (enrollmentResult.status !== 'passed') return [enrollmentResult];
      const results: InvariantResult[] = [enrollmentResult];
      const issued = await context.runCliWithOutputDescriptor(
        [
          'credential',
          'issue',
          '--kind',
          'agent',
          '--name',
          'Verifier audit reader',
          '--scope',
          'audit:read',
          '--expires-in',
          '90d',
          '--output-fd',
          '3',
          '--automation',
        ],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('20-credential-issue.json', commandEvidence(issued));
      const issue = issueSchema.parse(JSON.parse(issued.stdout));
      const secret = issued.descriptor.trim();
      context.rememberSecret(secret);
      results.push(
        issued.status === 0 && secret.length > 0
          ? passed('credential-issuance')
          : failed('credential-issuance', 'credential issue did not reveal through descriptor 3'),
      );
      const selfOperation = await describe(context, 'identity.self.read', secret);
      const self = await invoke(context, selfOperation, {}, secret);
      context.writeEvidence('21-credential-self-read.json', commandEvidence(self));
      const selfOutput = self.status === 0 ? parseInvocationOutput(JSON.parse(self.stdout)) : null;
      const auditOperation = await describe(context, 'audit.read', secret);
      const audit = await invoke(context, auditOperation, { limit: 50 }, secret);
      context.writeEvidence('22-credential-audit-read.json', commandEvidence(audit));
      const scopedRecords =
        audit.status === 0
          ? auditReadSchema.parse(parseInvocationOutput(JSON.parse(audit.stdout)))
          : null;
      const scoped =
        typeof selfOutput === 'object' &&
        selfOutput !== null &&
        'kind' in selfOutput &&
        selfOutput.kind === 'self';
      const scopedAuditFailures =
        scopedRecords === null
          ? ['credential audit read failed']
          : scopedCredentialAuditFailures(scopedRecords.records, issue.credentialId);
      results.push(
        scoped && scopedAuditFailures.length === 0
          ? passed('credential-scoped-read')
          : failed(
              'credential-scoped-read',
              scopedAuditFailures.join(', ') || 'identity self read failed',
            ),
      );
      const revoked = await context.runCliResult(
        ['credential', 'revoke', issue.credentialId, '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('23-credential-revoke.json', commandEvidence(revoked));
      const rejected = await invoke(context, selfOperation, {}, secret);
      context.writeEvidence('24-credential-revoked-invoke.json', commandEvidence(rejected));
      results.push(
        revoked.status === 0 && unauthenticated(rejected)
          ? passed('credential-revocation')
          : failed('credential-revocation', 'revoked credential did not fail as unauthenticated'),
      );
      await context.restartDaemon();
      const status = await waitForInitializedStatus(context);
      context.writeEvidence('25-credential-restart-status.json', commandEvidence(status));
      const postRestart = await invoke(context, selfOperation, {}, secret);
      context.writeEvidence('26-credential-restart-invoke.json', commandEvidence(postRestart));
      const auditRead = await context.runCliResult(
        ['audit', 'read', '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('27-credential-restart-audit-read.json', commandEvidence(auditRead));
      const auditVerify = await context.runCliResult(
        ['audit', 'verify', '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence(
        '28-credential-restart-audit-verify.json',
        commandEvidence(auditVerify),
      );
      const persistedStatus =
        status.status === 0 ? statusSchema.parse(JSON.parse(status.stdout)) : undefined;
      const humanAudit =
        auditRead.status === 0 ? auditReadSchema.parse(JSON.parse(auditRead.stdout)) : undefined;
      const recordFailures =
        humanAudit === undefined
          ? ['audit read failed']
          : assessCredentialAuditRecords(humanAudit.records, issue.credentialId);
      const persistenceFailures = revocationPersistenceFailures({
        revoked: revoked.status === 0,
        statusInitialized: persistedStatus !== undefined,
        postRestartUnauthenticated: unauthenticated(postRestart),
        auditVerified: auditVerify.status === 0,
        auditRecordFailures: recordFailures,
      });
      results.push(
        persistenceFailures.length === 0
          ? passed('credential-restart-persistence')
          : failed('credential-restart-persistence', persistenceFailures.join(', ')),
      );
      return results;
    },
  },
};
