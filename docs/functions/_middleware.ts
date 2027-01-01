interface MiddlewareContext {
  readonly env?: { readonly DOCS_PUBLIC_LAUNCH?: string } | undefined;
  readonly request: Request;
  readonly next: () => Promise<Response>;
}

const permissionsPolicy = 'camera=(), microphone=(), geolocation=()';
const starlightScriptHashes = [
  "'sha256-VWo5Wp4aqSj6nSgMpeAp9cKieaoIfwFUAunAVugI5gA='",
  "'sha256-f/zAUE74ucc3JYp4r4QQvkJofoQdkOIhHYK+jeZ6eko='",
  "'sha256-GkZBRnvSuhtx/cvzvukVkX2JJZW+DdPlVr7BX8Tefqo='",
  "'sha256-wX2yOADeV+NMngflD5uYi3vl50SHC4sfM1EmylVjlX4='",
  "'sha256-7eCV4jtsr4t4knb3c4FCRPeu7GGZeOUGE3XvWix0XOQ='",
];
const restrictions =
  "base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'";
const contentSecurityPolicy = [
  restrictions,
  "default-src 'self'",
  `script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com ${starlightScriptHashes.join(' ')}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "worker-src 'self' blob:",
  "connect-src 'self' https://cloudflareinsights.com",
].join('; ');

export async function onRequest(context: MiddlewareContext): Promise<Response> {
  if (context.env?.DOCS_PUBLIC_LAUNCH === 'true') {
    const asset = await context.next();
    const response = new Response(asset.body, asset);
    response.headers.set('Content-Security-Policy', contentSecurityPolicy);
    response.headers.set('Permissions-Policy', permissionsPolicy);
    response.headers.set('X-Content-Type-Options', 'nosniff');
    response.headers.set('X-Frame-Options', 'DENY');
    response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    const path = new URL(context.request.url).pathname;
    if ((asset.ok || asset.status === 304) && path === '/.well-known/security.txt') {
      response.headers.set('Content-Type', 'text/plain; charset=utf-8');
    }
    if ((asset.ok || asset.status === 304) && path.endsWith('.md')) {
      response.headers.set('Content-Type', 'text/markdown; charset=utf-8');
    }
    if (
      (asset.ok || asset.status === 304) &&
      /^\/_astro\/(?:[^/]+\.[\w-]{8}|ec\.[\w-]{5})\.(?:js|css)$/.test(path)
    ) {
      response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
    return response;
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
        'content-security-policy':
          "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        'x-content-type-options': 'nosniff',
        'permissions-policy': permissionsPolicy,
        'x-frame-options': 'DENY',
      },
    },
  );
}
