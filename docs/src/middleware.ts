import { defineMiddleware } from 'astro:middleware';

import { labelControls } from './lib/accessibility';

export const onRequest = defineMiddleware(async (_, next) => {
  const response = await next();
  if (!response.headers.get('content-type')?.startsWith('text/html')) return response;
  return new Response(labelControls(await response.text()), response);
});
