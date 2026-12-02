# Stendar docs

This directory holds the Astro and Starlight source of Stendar's user documentation. The pages live in `src/content/docs` and describe the alpha as it ships.

The docs commands disable Astro telemetry.

## Local development

```bash
pnpm --filter @stendar/docs dev
```

## Build

```bash
pnpm --filter @stendar/docs build
```

Build output is written to `docs/dist`. Run the build after content or sidebar changes.

## Cloudflare Pages

- Build command: `pnpm --filter @stendar/docs build`
- Build output directory: `docs/dist`
- Wrangler config: `docs/wrangler.toml`
- Pre-launch access: `docs/functions/_middleware.ts` answers every request with `403` and `noindex` headers unless `DOCS_PUBLIC_LAUNCH=true` is set on the Pages project. A maintainer deploys with Cloudflare's `wrangler pages deploy`, which is not a dependency of this repository. This project is not Git-connected.

## Writing rules

- Describe what the alpha does today. A feature that has not shipped gets no page.
- Check every command, flag, tool name, environment variable, and path against the build.
- Describe provenance as fact. Do not call a connector or control safe, trusted, verified, or guaranteed.
