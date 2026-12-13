import manifest from '../package.json' with { type: 'json' };

export const supportedNodeRange: string = manifest.engines.node;
