import type { ReleaseLauncherName } from '@stendar/control/resources/packaged';

export const internalRoles = ['daemon', 'credential-writer', 'lock-holder'] as const;

export type InternalRole = (typeof internalRoles)[number];

export const internalRoleArguments = {
  daemon: '__daemon',
  'credential-writer': '__credential-writer',
  'lock-holder': '__lock-holder',
} as const satisfies Readonly<Record<InternalRole, string>>;

export type ReleaseProgramName = ReleaseLauncherName | InternalRole;
