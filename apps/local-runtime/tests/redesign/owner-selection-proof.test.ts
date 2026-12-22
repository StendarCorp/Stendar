import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OWNER_SELECTION_PROOF_FILE } from '@stendar/control/identity';
import { makeOwnerSelectionProofs } from '../../src/composition/owner-selection-proof.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const stateDirectory = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owner-selection-proof-'));
  roots.push(root);
  return path.join(root, 'state');
};

const proofIn = (directory: string) =>
  readFileSync(path.join(directory, OWNER_SELECTION_PROOF_FILE), 'utf8').trim();

describe('owner selection proof', () => {
  it('writes an owner-only proof while ownership is unresolved, and writes a new one when the file is gone, so the step the CLI names recovers', () => {
    const directory = stateDirectory();
    const proofs = makeOwnerSelectionProofs({ stateDirectory: directory });

    proofs.observeOwnership('unresolved');
    const first = proofIn(directory);
    expect(statSync(path.join(directory, OWNER_SELECTION_PROOF_FILE)).mode & 0o777).toBe(0o600);
    expect(proofs.matches(first)).toBe(true);
    proofs.observeOwnership('unresolved');
    expect(proofIn(directory)).toBe(first);

    rmSync(path.join(directory, OWNER_SELECTION_PROOF_FILE));
    proofs.observeOwnership('unresolved');
    const second = proofIn(directory);
    expect(second).not.toBe(first);
    expect(proofs.matches(first)).toBe(false);
    expect(proofs.matches(second)).toBe(true);
  });

  it('stops accepting a used proof even when its file cannot be removed, never throws from cleanup, and removes the file once ownership is seen resolved', () => {
    const directory = stateDirectory();
    const removals: string[] = [];
    let failRemoval = true;
    const proofs = makeOwnerSelectionProofs({
      stateDirectory: directory,
      files: {
        exists: existsSync,
        write: (proofPath, contents) => {
          mkdirSync(path.dirname(proofPath), { recursive: true });
          writeFileSync(proofPath, contents, { mode: 0o600 });
        },
        remove: (proofPath) => {
          removals.push(proofPath);
          if (failRemoval) throw new Error('read-only file system');
          rmSync(proofPath, { force: true });
        },
      },
    });
    proofs.observeOwnership('unresolved');
    const proof = proofIn(directory);

    expect(() => proofs.consume()).not.toThrow();
    expect(proofs.matches(proof)).toBe(false);
    expect(existsSync(path.join(directory, OWNER_SELECTION_PROOF_FILE))).toBe(true);

    failRemoval = false;
    proofs.observeOwnership('resolved');
    expect(existsSync(path.join(directory, OWNER_SELECTION_PROOF_FILE))).toBe(false);
    expect(removals).toHaveLength(2);
    proofs.observeOwnership('resolved');
    expect(removals).toHaveLength(2);
  });

  it('removes a proof left by an earlier start once ownership is resolved, and accepts nothing from it', () => {
    const directory = stateDirectory();
    makeOwnerSelectionProofs({ stateDirectory: directory }).observeOwnership('unresolved');
    const stale = proofIn(directory);

    const restarted = makeOwnerSelectionProofs({ stateDirectory: directory });
    expect(restarted.matches(stale)).toBe(false);
    restarted.observeOwnership('resolved');
    expect(existsSync(path.join(directory, OWNER_SELECTION_PROOF_FILE))).toBe(false);
    writeFileSync(path.join(directory, OWNER_SELECTION_PROOF_FILE), `${stale}\n`);
    expect(restarted.matches(stale)).toBe(false);
  });

  it('reports a proof it cannot write for a report instead of failing it, accepts no proof until one is written, and writes one when it can', () => {
    const directory = stateDirectory();
    let writable = false;
    const proofs = makeOwnerSelectionProofs({
      stateDirectory: directory,
      files: {
        exists: existsSync,
        write: (proofPath, contents) => {
          if (!writable) throw new Error('read-only file system');
          mkdirSync(path.dirname(proofPath), { recursive: true });
          writeFileSync(proofPath, contents, { mode: 0o600 });
        },
        remove: (proofPath) => {
          rmSync(proofPath, { force: true });
        },
      },
    });

    expect(proofs.observeOwnershipForReport('unresolved')).toBe('proof-unwritable');
    expect(() => proofs.observeOwnership('unresolved')).toThrow('read-only file system');
    expect(proofs.matches('')).toBe(false);

    writable = true;
    expect(proofs.observeOwnershipForReport('unresolved')).toBe('kept');
    expect(proofs.matches(proofIn(directory))).toBe(true);
  });

  it('never writes a proof again once one is used, even when a read from before the selection still reports ownership unresolved', () => {
    const directory = stateDirectory();
    const proofs = makeOwnerSelectionProofs({ stateDirectory: directory });
    proofs.observeOwnership('unresolved');
    const used = proofIn(directory);

    proofs.consume();
    expect(proofs.observeOwnershipForReport('unresolved')).toBe('kept');
    proofs.observeOwnership('unresolved');

    expect(existsSync(path.join(directory, OWNER_SELECTION_PROOF_FILE))).toBe(false);
    expect(proofs.matches(used)).toBe(false);
  });
});
