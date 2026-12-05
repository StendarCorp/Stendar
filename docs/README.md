# Stendar docs

The Astro and Starlight source for [Stendar's user documentation](https://docs.stendar.com) lives in `src/content/docs` and describes the beta as it ships.

The docs commands disable Astro telemetry.

## Local development

```bash
pnpm --filter @stendar/docs dev
```

## Build

```bash
pnpm --filter @stendar/docs build
```

The build writes `docs/dist`. After a content or sidebar change, build the site and preview the result locally.

```bash
pnpm --filter @stendar/docs preview
```

## Cloudflare Pages

The Pages project uses `docs/wrangler.toml` and serves the build from `docs/dist`. A maintainer deploys manually with Cloudflare's `wrangler pages deploy`, which is available separately from this repository.

Each page shows the date of its last commit, which the build reads from git. Build from a full clone. In a shallow clone, every page shows the date of the newest commit. Without git history, pages show no date.

`docs/wrangler.toml` sets `DOCS_PUBLIC_LAUNCH` to `"true"` for production. Deploy from the `docs` directory so Wrangler reads that setting. Pages previews keep the launch gate and return `403` with `X-Robots-Tag: noindex, nofollow`. Astro's local dev and preview commands serve the docs without this middleware.

## Writing rules

- Describe what the beta does today. A feature that has not shipped gets no page.
- Check every command, flag, tool name, environment variable, and path against the build.
- Describe provenance as fact. Do not call a connector or control safe, trusted, verified, or guaranteed.
