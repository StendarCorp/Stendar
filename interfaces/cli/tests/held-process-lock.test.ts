import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { HeldProcessLock } from '../src/integration/process-lock.js';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { compileDiagnostics, packageRoot, probeProgram } from './type-probe.js';

const errors = compileDiagnostics(
  `import { HeldProcessLock } from './process-lock.js';
declare const take: (lock: HeldProcessLock) => void;
declare const slot: string;`,
  {
    attempted: `const attempt = await HeldProcessLock.attempt({ path: slot, label: 'slot', holder: 'test' });
if (attempt.kind === 'held') take(attempt.lock);`,
    unexamined: `const attempt = await HeldProcessLock.attempt({ path: slot, label: 'slot', holder: 'test' });
take(attempt.lock);`,
    minted: `take(new HeldProcessLock(slot, async () => undefined));`,
    forged: `take({ path: slot, release: async () => undefined, requireFor: () => undefined });`,
  },
);

const rawTakers = compileDiagnostics(`declare const slot: string;`, {
  acquired: `import { acquireProcessLock } from './process-lock.js';
void acquireProcessLock(slot, { label: 'slot', holder: 'test' });`,
});

const sourceProgram = probeProgram({ probes: new Map(), withPackageSources: true });
const checker = sourceProgram.getTypeChecker();

const releasesAHeldLock = (node: ts.Node): boolean =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  node.expression.name.text === 'release' &&
  checker.getTypeAtLocation(node.expression.expression).getSymbol()?.getName() ===
    'HeldProcessLock';

const unhandledReleases = (sourceFile: ts.SourceFile): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node, cleaningUp: boolean): void => {
    if (cleaningUp && ts.isAwaitExpression(node) && releasesAHeldLock(node.expression)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      found.push(`${path.relative(packageRoot, sourceFile.fileName)}:${String(line + 1)}`);
    }
    ts.forEachChild(node, (child) => {
      visit(child, cleaningUp || (ts.isTryStatement(node) && child === node.finallyBlock));
    });
  };
  visit(sourceFile, false);
  return found;
};

const commandSourceFiles = sourceProgram
  .getSourceFiles()
  .filter((sourceFile) => sourceFile.fileName.startsWith(path.join(packageRoot, 'src')));
const releasesWithoutAHandler = commandSourceFiles.flatMap(unhandledReleases);

const heldLockFor = async (slot: string): Promise<HeldProcessLock> => {
  const attempt = await HeldProcessLock.attempt({ path: slot, label: 'slot', holder: 'test' });
  if (attempt.kind !== 'held') throw new Error(`the lock at ${slot} was ${attempt.kind}`);
  return attempt.lock;
};

describe('taking a process lock', () => {
  it('compiles a change that holds the lock its attempt reported as held', () => {
    expect(errors.attempted).toStrictEqual([]);
  });

  it('refuses to compile a lock read from an attempt that was not examined', () => {
    expect(codesOf(errors.unexamined)).toStrictEqual([diagnosticCodes.missingProperty]);
  });

  it('refuses to compile a lock that no attempt returned', () => {
    expect(codesOf(errors.minted)).toStrictEqual([diagnosticCodes.privateConstructor]);
    expect(codesOf(errors.forged)).toStrictEqual([diagnosticCodes.argumentNotAssignable]);
  });

  it('offers no way to take a lock that skips the four reported outcomes', () => {
    expect(codesOf(rawTakers.acquired)).toStrictEqual([diagnosticCodes.unexportedLocal]);
  });
});

describe('giving a held process lock back', () => {
  it('is never awaited bare in a cleanup block in interfaces/cli/src, so a release that fails warns instead of failing a command that finished its work', () => {
    expect(commandSourceFiles.length).toBeGreaterThan(0);
    expect(releasesWithoutAHandler).toEqual([]);
  });
});

describe('HeldProcessLock.requireFor', () => {
  it('covers only its own path, and nothing once released', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stendar-held-lock-'));
    try {
      const slot = path.join(directory, 'slot.lock');
      const lock = await heldLockFor(slot);
      expect(() => lock.requireFor(slot)).not.toThrow();
      expect(() => lock.requireFor(path.join(directory, 'other.lock'))).toThrow(
        `the lock at ${slot} does not cover`,
      );
      await lock.release();
      expect(() => lock.requireFor(slot)).toThrow(`the lock at ${slot} was released`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
