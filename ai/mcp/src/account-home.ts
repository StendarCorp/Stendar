import { userInfo } from 'node:os';

export const ownAccountHome = (): string => userInfo().homedir;
