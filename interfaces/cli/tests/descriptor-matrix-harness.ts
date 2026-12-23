import { createHash } from 'node:crypto';
import { fchmodSync, fstatSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimCallerDescriptors } from '@stendar/control/resources/caller-descriptors';

const [report = '', step = 'read', target = ''] = process.argv.slice(2);
const read = claimCallerDescriptors();

const open = (fd: number): boolean => {
  try {
    fstatSync(fd);
    return true;
  } catch {
    return false;
  }
};

const openDescriptors = (): readonly number[] =>
  readdirSync('/dev/fd')
    .filter((entry) => /^\d+$/u.test(entry))
    .map(Number)
    .filter(open);

const outcome = (fd: number) => {
  try {
    const bytes = read({ fd, limit: 4096 });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    bytes.fill(0);
    return { fd, accepted: sha256 };
  } catch (cause) {
    return { fd, refused: cause instanceof Error ? cause.message : String(cause), open: open(fd) };
  }
};

const ownSocket = async () => {
  const path = join(tmpdir(), `stendar-descriptor-matrix-${String(process.pid)}.sock`);
  const server = createServer((socket) => {
    socket.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });
  const before = new Set(openDescriptors());
  const socket = createConnection(path);
  await new Promise<void>((resolve) => {
    socket.once('connect', resolve);
  });
  const opened = openDescriptors().filter((fd) => !before.has(fd));
  const results = opened.map(outcome);
  socket.destroy();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  rmSync(path, { force: true });
  return results;
};

const results = async () => {
  if (step === 'own-socket') return ownSocket();
  if (step === 'node-internal')
    return openDescriptors()
      .filter((fd) => fd > 2)
      .map(outcome);
  const fd = Number(target);
  if (step === 'chmod') fchmodSync(fd, 0o400);
  return [outcome(fd)];
};

writeFileSync(report, JSON.stringify(await results()));
