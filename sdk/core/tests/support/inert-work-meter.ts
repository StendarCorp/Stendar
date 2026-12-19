import { writeFileSync } from 'node:fs';

const mode = process.argv[2];
const acceptedFile = process.argv[3];

const send = (message: unknown): void => {
  if (process.send === undefined) throw new Error('the inert work meter needs a message channel');
  process.send(message);
};

const disconnect = (): void => {
  if (process.disconnect === undefined)
    throw new Error('the inert work meter needs a message channel');
  process.disconnect();
};

if (mode === 'exits-at-start') process.exitCode = 3;
if (mode === 'never-ready') process.on('message', () => undefined);
if (mode === 'silent-after-ready') {
  process.on('message', () => {
    if (acceptedFile !== undefined) writeFileSync(acceptedFile, 'accepted');
  });
  send({ ready: true });
}
if (mode === 'exits-after-ready') {
  process.once('message', () => {
    process.exitCode = 4;
    disconnect();
  });
  send({ ready: true });
}
