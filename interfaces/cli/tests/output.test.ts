import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliOutput } from '../src/output.js';

const captureOutput = () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  return { stdout, stderr };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CLI user output', () => {
  it('preserves variadic formatting and trailing newlines on stdout for log and stderr for warnings and errors', () => {
    const { stdout, stderr } = captureOutput();

    cliOutput.log('result %s %d %j', 'ready', 2, { ok: true });
    cliOutput.log('details', { count: 2 });
    cliOutput.log();
    cliOutput.warn('warning %s', 'retry');
    cliOutput.error('Error: literal %s\n    at command\n');

    expect(stdout.join('')).toBe('result ready 2 {"ok":true}\ndetails { count: 2 }\n\n');
    expect(stderr.join('')).toBe('warning retry\nError: literal %s\n    at command\n\n');
  });
});
