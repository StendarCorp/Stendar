import type { ConfiguredProtectedSecretCustody } from '../../../../src/adapters/configured-protected-secret-custody.js';

declare const configured: ConfiguredProtectedSecretCustody;

configured.store.get('protected-secret-custody:installation-identity');

configured.custody.exportPrivateMaterial('installation-identity');
