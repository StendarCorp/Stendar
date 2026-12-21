import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { OWNER_SELECTION_PROOF_FILE, ownerSelectionProofDigest } from '@stendar/control/identity';
import { replaceStateFileSync, requireReplaced } from '@stendar/control/resources/state-file';
import { ownerDirectoryMode, ownerFileMode } from '../adapters/owner-restricted-sqlite.js';

export interface OwnerSelectionProofs {
  readonly observeOwnership: (ownership: 'unresolved' | 'resolved') => void;
  readonly observeOwnershipForReport: (
    ownership: 'unresolved' | 'resolved',
  ) => 'kept' | 'proof-unwritable';
  readonly matches: (proof: string) => boolean;
  readonly consume: () => void;
}

export interface OwnerSelectionProofFiles {
  readonly exists: (proofPath: string) => boolean;
  readonly write: (proofPath: string, contents: string) => void;
  readonly remove: (proofPath: string) => void;
}

const nodeProofFiles: OwnerSelectionProofFiles = {
  exists: existsSync,
  write: (proofPath, contents) => {
    mkdirSync(path.dirname(proofPath), { recursive: true, mode: ownerDirectoryMode });
    requireReplaced(replaceStateFileSync({ path: proofPath, contents, mode: ownerFileMode }));
  },
  remove: (proofPath) => rmSync(proofPath, { force: true }),
};

export const makeOwnerSelectionProofs = (input: {
  readonly stateDirectory: string;
  readonly random?: () => Uint8Array;
  readonly files?: OwnerSelectionProofFiles;
}): OwnerSelectionProofs => {
  const proofPath = path.join(input.stateDirectory, OWNER_SELECTION_PROOF_FILE);
  const random = input.random ?? (() => randomBytes(32));
  const files = input.files ?? nodeProofFiles;
  let outstanding: Buffer | undefined;
  let fileCleared = false;
  let resolved = false;
  const remove = () => {
    outstanding = undefined;
    try {
      files.remove(proofPath);
      fileCleared = true;
    } catch {
      fileCleared = false;
    }
  };
  const issue = () => {
    const proof = Buffer.from(random()).toString('base64url');
    outstanding = undefined;
    fileCleared = false;
    files.write(proofPath, `${proof}\n`);
    outstanding = Buffer.from(ownerSelectionProofDigest(proof), 'hex');
  };
  const observeOwnership = (ownership: 'unresolved' | 'resolved') => {
    if (ownership === 'resolved' || resolved) {
      resolved = true;
      if (outstanding !== undefined || !fileCleared) remove();
      return;
    }
    if (outstanding === undefined || !files.exists(proofPath)) issue();
  };
  return {
    observeOwnership,
    observeOwnershipForReport: (ownership) => {
      try {
        observeOwnership(ownership);
        return 'kept';
      } catch {
        return 'proof-unwritable';
      }
    },
    matches: (proof) => {
      const candidate = Buffer.from(ownerSelectionProofDigest(proof), 'hex');
      return outstanding !== undefined && timingSafeEqual(candidate, outstanding);
    },
    consume: () => {
      resolved = true;
      remove();
    },
  };
};
