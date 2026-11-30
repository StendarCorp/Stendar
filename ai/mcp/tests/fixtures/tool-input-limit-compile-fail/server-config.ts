import type { MCPServerConfig } from '../../../src/index.js';

declare const config: Omit<MCPServerConfig, 'maxToolInputElements'>;

export const invalidServerConfig: MCPServerConfig = { ...config, maxToolInputElements: 0 };
