import { Effect } from 'effect';
import { connectorDefinitionDescriptor } from '@stendar/control/connectors';
import { makeConnectorRevisionRecording } from '@stendar/control/coordination/connector-revisions';
import { makeSecretEffects } from '@stendar/connections/assembly';
import { BUILT_IN_CONNECTOR_DEFINITIONS } from './assembly.js';

export const recordBuiltInConnectorRevisions = (
  dependencies: Parameters<typeof makeConnectorRevisionRecording>[0],
) =>
  makeConnectorRevisionRecording(dependencies)(
    BUILT_IN_CONNECTOR_DEFINITIONS.map(connectorDefinitionDescriptor),
  );

export const recoverConnectionSecretEffects = (
  dependencies: Parameters<typeof makeSecretEffects>[0],
) =>
  Effect.tap(makeSecretEffects(dependencies).recoverAtStartup(), (report) =>
    report.failed > 0
      ? Effect.logWarning(
          `connection secret effect recovery left ${String(report.failed)} failed, retried at the next start`,
        )
      : Effect.void,
  );
