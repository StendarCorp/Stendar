import { fstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openControllingTerminal } from '../src/integration/secret-input.js';

type Opening = 'fails' | 'opens a file' | 'opens a terminal';

const terminalDevice = vi.hoisted(() => ({
  openings: [] as Opening[],
  opened: [] as number[],
  directory: '',
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      const [path] = args;
      if (path !== '/dev/tty') return actual.openSync(...args);
      const opening = terminalDevice.openings.shift();
      if (opening === undefined || opening === 'fails') {
        throw new Error('ENXIO: no such device or address');
      }
      const fd =
        opening === 'opens a terminal'
          ? actual.openSync('/dev/ptmx', actual.constants.O_RDWR | actual.constants.O_NOCTTY)
          : actual.openSync(join(terminalDevice.directory, 'not-a-terminal'), 'w+');
      terminalDevice.opened.push(fd);
      return fd;
    },
  };
});

terminalDevice.directory = mkdtempSync(join(tmpdir(), 'stendar-controlling-terminal-'));

const stillOpen = (fd: number): boolean => {
  try {
    fstatSync(fd);
    return true;
  } catch {
    return false;
  }
};

afterEach(() => {
  terminalDevice.openings.length = 0;
  terminalDevice.opened.length = 0;
});

afterAll(() => {
  rmSync(terminalDevice.directory, { recursive: true, force: true });
});

describe('opening the controlling terminal', () => {
  it.each([
    ['the read end cannot be opened', ['fails'], 0],
    ['the write end cannot be opened', ['opens a file', 'fails'], 1],
    ['the read end is not a terminal', ['opens a file', 'opens a file'], 2],
    ['the write end is not a terminal', ['opens a terminal', 'opens a file'], 2],
  ] as const)(
    'reports no controlling terminal and closes every descriptor it opened when %s',
    async (_failure, openings, opened) => {
      terminalDevice.openings.push(...openings);

      const terminal = openControllingTerminal();
      await new Promise((resolve) => {
        setImmediate(resolve);
      });

      expect({
        terminal,
        opened: terminalDevice.opened.length,
        leftOpen: terminalDevice.opened.filter(stillOpen),
      }).toEqual({
        terminal: undefined,
        opened,
        leftOpen: [],
      });
    },
  );

  it('opens both ends as terminal streams and destroys both when it is released', () => {
    terminalDevice.openings.push('opens a terminal', 'opens a terminal');

    const terminal = openControllingTerminal();
    const opened = { input: terminal?.input.destroyed, output: terminal?.output.destroyed };
    terminal?.release();

    expect({
      opened,
      released: { input: terminal?.input.destroyed, output: terminal?.output.destroyed },
    }).toEqual({
      opened: { input: false, output: false },
      released: { input: true, output: true },
    });
  });
});
