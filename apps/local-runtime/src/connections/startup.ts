import { Effect } from 'effect';
import { connectorDefinitionDescriptor } from '@stendar/control/connectors';
import { makeConnectorRevisionRecording } from '@stendar/control/coordination/connector-revisions';
import {
  makeSecretEffects,
  unrecoveredSecretEffectParts,
  type SecretEffectUnrecovered,
} from '@stendar/connections/assembly';
import { BUILT_IN_CONNECTOR_DEFINITIONS } from './assembly.js';

export const recordBuiltInConnectorRevisions = (
  dependencies: Parameters<typeof makeConnectorRevisionRecording>[0],
) =>
  makeConnectorRevisionRecording(dependencies)(
    BUILT_IN_CONNECTOR_DEFINITIONS.map(connectorDefinitionDescriptor),
  );

const unrecoveredDescription = (entry: SecretEffectUnrecovered): string => {
  const record = `${entry.secretEffectId} (${entry.kind}, ${entry.state}, ${entry.reason})`;
  switch (entry.reason) {
    case 'custody_failed':
      return `${record} is retried at the next start`;
    case 'handle_referenced':
      return `${record} was left unchanged, no key was deleted, and the connections that use the key are unaffected: ${entry.connectionIds.join(', ')}`;
    case 'unreachable_state':
      return `${record} was left unchanged because no recovery step applies to that state`;
  }
};

const joinedByRecord = (
  pieces: readonly SecretEffectUnrecovered[],
): readonly SecretEffectUnrecovered[] => {
  const records = new Map<SecretEffectUnrecovered['secretEffectId'], SecretEffectUnrecovered>();
  for (const piece of pieces) {
    const known = records.get(piece.secretEffectId);
    records.set(
      piece.secretEffectId,
      known?.reason === 'handle_referenced' && piece.reason === 'handle_referenced'
        ? { ...known, connectionIds: [...known.connectionIds, ...piece.connectionIds] }
        : piece,
    );
  }
  return [...records.values()];
};

const sizeOf = (entries: readonly SecretEffectUnrecovered[]) => ({
  records: entries.length,
  connectionIds: entries.flatMap((entry) =>
    entry.reason === 'handle_referenced' ? entry.connectionIds : [],
  ).length,
});

const unrecoveredWarning = (unrecovered: readonly SecretEffectUnrecovered[]): string => {
  const [firstPart = [], ...rest] = unrecoveredSecretEffectParts(unrecovered);
  const named = joinedByRecord(firstPart);
  const total = sizeOf(unrecovered);
  const shown = sizeOf(named);
  const leftOut =
    rest.length === 0
      ? ''
      : `; this warning leaves out ${String(total.records - shown.records)} records and ${String(total.connectionIds - shown.connectionIds)} connection IDs, and stendar audit export writes them all`;
  return `connection secret effect recovery left ${String(total.records)} ${total.records === 1 ? 'record' : 'records'} unrecovered: ${named.map(unrecoveredDescription).join('; ')}${leftOut}`;
};

export const recoverConnectionSecretEffects = (
  dependencies: Parameters<typeof makeSecretEffects>[0],
) =>
  Effect.tap(makeSecretEffects(dependencies).recoverAtStartup(), ({ unrecovered }) =>
    unrecovered.length === 0 ? Effect.void : Effect.logWarning(unrecoveredWarning(unrecovered)),
  );
