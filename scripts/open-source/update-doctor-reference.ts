import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { makeDoctorPartSources } from '../../apps/local-runtime/src/composition/doctor-part-sources.ts';
import { doctorHostRows } from '../../interfaces/cli/src/integration/doctor.ts';

const unread = (owner: string) => () => {
  throw new Error(`Reference generation must not read ${owner}`);
};

export const daemonRows = makeDoctorPartSources({
  systemInstall: false,
  readAgentCardApprovals: unread('agent card approvals'),
  clock: {
    monotonicEpoch: unread('clock'),
    monotonicNow: unread('clock'),
    wallClockNow: unread('clock'),
    withCheckpoint: unread('clock'),
    readCheckpoint: unread('clock'),
  },
  readEnrollmentState: unread('enrollment'),
  activations: [],
  readCurrentConnections: unread('connections'),
  countWaitingConnectionRequests: unread('connection requests'),
  readMessagingChannels: unread('messaging'),
  readRelayStatus: unread('relay'),
}).flatMap((source) => source.rows);

export const registeredRows = [...daemonRows, ...doctorHostRows];

export const doctorReference = registeredRows.map(({ cause, partKind, needsAction, step }) => ({
  cause,
  partKind,
  needsAction,
  step: step?.text ?? null,
  secret: step?.secret === true,
}));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(
    new URL('../../docs/src/generated/doctor-causes.json', import.meta.url),
    JSON.stringify(doctorReference, null, 2) + '\n',
  );
}
