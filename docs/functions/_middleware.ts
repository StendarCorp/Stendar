interface MiddlewareContext {
  readonly env?: { readonly DOCS_PUBLIC_LAUNCH?: string } | undefined;
  readonly next: () => Promise<Response>;
}

export function onRequest(context: MiddlewareContext): Response | Promise<Response> {
  if (context.env?.DOCS_PUBLIC_LAUNCH === 'true') {
    return context.next();
  }

  return new Response(
    [
      '<!DOCTYPE html>',
      '<html lang="en"><head><meta charset="utf-8"/>',
      '<meta name="robots" content="noindex, nofollow"/>',
      '<title>Stendar docs - not public yet</title></head>',
      '<body>',
      '<h1>Stendar docs are not public yet</h1>',
      '<p>This site is gated until launch. Check back after public release.</p>',
      '</body></html>',
    ].join(''),
    {
      status: 403,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex, nofollow',
      },
    },
  );
}
