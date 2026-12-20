import { setTimeout as delay } from 'node:timers/promises';
import { pairPhone } from '../../redesign/paired-phone-harness.js';

export const pairLatePhone = async (link: string) => {
  await delay(1_250);
  return pairPhone(link);
};
