import { defineRouteMiddleware } from '@astrojs/starlight/route-data';

import { isPublishedDoc, markdownPath } from './lib/published-docs';

export const onRequest = defineRouteMiddleware(({ locals }, next) => {
  const { entry, head } = locals.starlightRoute;
  if (isPublishedDoc(entry)) {
    head.push(
      { tag: 'link', attrs: { rel: 'describedby', href: '/llms.txt' } },
      {
        tag: 'link',
        attrs: { rel: 'alternate', type: 'text/markdown', href: markdownPath(entry.id) },
      },
    );
  }
  return next();
});
