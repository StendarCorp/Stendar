import type { Capabilities } from '@stendar/client-protocol';

export const offersRecovery = async (
  capabilities: () => Promise<Pick<Capabilities, 'facilities'>>,
): Promise<boolean> => {
  try {
    return (await capabilities()).facilities.includes('recover');
  } catch {
    return false;
  }
};
