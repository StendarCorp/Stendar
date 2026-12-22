import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';

export interface SocketListener {
  readonly contacts: () => number;
  readonly close: () => Promise<void>;
}

export const listenOnSocket = (
  socketPath: string,
  answer: 'silent' | 'closes',
  onContact: () => Promise<void> = async () => undefined,
): Promise<SocketListener> =>
  new Promise((resolve, reject) => {
    rmSync(socketPath, { force: true });
    const held: Socket[] = [];
    let contacts = 0;
    const server = createServer((socket) => {
      contacts += 1;
      if (answer === 'closes') socket.destroy();
      else held.push(socket);
      void onContact();
    });
    server.once('error', reject);
    server.listen(socketPath, () => {
      resolve({
        contacts: () => contacts,
        close: () =>
          new Promise((closed) => {
            for (const socket of held) socket.destroy();
            server.close(() => {
              closed();
            });
          }),
      });
    });
  });

export const leaveStaleSocket = async (socketPath: string): Promise<void> => {
  rmSync(socketPath, { force: true });
  const holder = spawn(
    process.execPath,
    [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write('up'))`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await new Promise<void>((resolve) => {
    holder.stdout.once('data', () => {
      resolve();
    });
  });
  holder.kill('SIGKILL');
  await new Promise<void>((resolve) => {
    holder.once('exit', () => {
      resolve();
    });
  });
};
