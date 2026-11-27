import type { ProtectedSecretCustodyResource } from '@stendar/control/resources';

declare const custody: ProtectedSecretCustodyResource;

custody.exportPrivateMaterial('installation-identity');
