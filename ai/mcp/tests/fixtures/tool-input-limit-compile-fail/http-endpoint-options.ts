import type { HttpEndpointOptions } from '../../../src/transports/streamable-http.js';

declare const options: Omit<HttpEndpointOptions, 'maxToolInputElements'>;

export const invalidEndpointOptions: HttpEndpointOptions = { ...options, maxToolInputElements: 0 };
