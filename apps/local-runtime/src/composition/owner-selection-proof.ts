import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { OWNER_SELECTION_PROOF_FILE, ownerSelectionProofDigest } from '@stendar/control/identity';
import { replaceStateFileSync, requireReplaced } from '@stendar/control/resources/state-file';
import { ownerDirectoryMode, ownerFileMode } from '../adapters/owner-restricted-sqlite.js';

export interface OwnerSelectionProofs {
  readonly observeOwnership: (ownership: 'unresolved' | 'resolved') => void;
  readonly matches: (proof: string) => boolean;
  readonly consume: () => void;
}

export interface OwnerSelectionProofFiles {
  readonly exists: (proofPath: string) => boolean;
  readonly remove: (proofPath: string) => void;
}

const nodeProofFiles: OwnerSelectionProofFiles = {
  exists: existsSync,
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
    mkdirSync(input.stateDirectory, { recursive: true, mode: ownerDirectoryMode });
    requireReplaced(
      replaceStateFileSync({ path: proofPath, contents: `${proof}\n`, mode: ownerFileMode }),
    );
    outstanding = Buffer.from(ownerSelectionProofDigest(proof), 'hex');
    fileCleared = false;
  };
  return {
    observeOwnership: (ownership) => {
      if (ownership === 'resolved') {
        if (outstanding !== undefined || !fileCleared) remove();
        return;
      }
      if (outstanding === undefined || !files.exists(proofPath)) issue();
    },
    matches: (proof) => {
      const candidate = Buffer.from(ownerSelectionProofDigest(proof), 'hex');
      return outstanding !== undefined && timingSafeEqual(candidate, outstanding);
    },
    consume: remove,
  };
};
