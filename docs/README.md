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

Review `public/.well-known/security.txt` with the main site's security contact file before they expire. Keep the docs URL as the canonical address here.

The production script policy allows five inline Starlight scripts for theme selection, the search shortcut and sidebar position. If the built-site test reports a changed hash, review the script in `dist` before updating `starlightScriptHashes` in `functions/_middleware.ts`. Test the new policy in report-only mode and check search, navigation and theme selection before enforcing it.

## Writing rules

- Describe what the beta does today. A feature that has not shipped gets no page.
- Check every command, flag, tool name, environment variable, and path against the build.
- Describe provenance as fact. Do not call a connector or control safe, trusted, verified, or guaranteed.
- Link to the installer in GitHub Releases. Keep versions, checksums and commands specific to one release on its release page.
- Keep the agent tool list in the MCP guide and emergency permissions in Financial controls. Link to those sections from setup and the FAQ. Preserve published section links when headings change.
- Give opposite actions separate copy buttons. Put a prerequisite or warning before the command that depends on it.

## Check a publication

Run `pnpm test:docs-contracts` and `pnpm check:advised-commands` from the repository root before publishing. Check the rendered pages and links with `pnpm exec vitest run --config tests/integration/vitest.config.ts tests/integration/docs-agent-discovery.test.ts`.

From the commit intended for publication, run `pnpm check:publication`. This read-only check builds the docs and phone page, then compares the public Markdown files, media types, agent index and hosted phone page with that build. It contacts the public sites without pairing a phone or opening an account. Differences are expected before an update. Repeat after publication and investigate every mismatch.

If the hosted page differs, direct people to the terminal for decisions. Coordinate a page change with the release owner. Older installations may then report a different page. Verify the chosen build before recommending phone approvals.
