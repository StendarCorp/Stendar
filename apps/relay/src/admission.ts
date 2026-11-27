import { createHash, timingSafeEqual } from 'node:crypto';

import type { Logger } from '@stendar/core';

import { RelayConfigError, type RelayAdmission } from './config.js';

export interface AdmissionCheck {
  readonly admit: (admission: string) => Promise<boolean>;
}

const secretDigest = (secret: string): Buffer => createHash('sha256').update(secret).digest();

export const admissionOf = (
  admission: RelayAdmission,
  check: AdmissionCheck | undefined,
  logger: Logger,
): ((value: string | undefined) => Promise<boolean>) => {
  switch (admission.kind) {
    case 'open': {
      return () => Promise.resolve(true);
    }
    case 'shared-secret': {
      const expected = secretDigest(admission.secret);
      return (value) =>
        Promise.resolve(value !== undefined && timingSafeEqual(secretDigest(value), expected));
    }
    case 'token': {
      if (check === undefined) {
        throw new RelayConfigError(
          'STENDAR_RELAY_ADMISSION is token, but this relay has no admission check. Use open or shared-secret.',
        );
      }
      return async (value) => {
        if (value === undefined) return false;
        try {
          return await check.admit(value);
        } catch {
          logger.error('relay admission check failed');
          return false;
        }
      };
    }
  }
};
