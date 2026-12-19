FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src
COPY scripts/security/node-artifacts.json scripts/security/node-artifact.ts scripts/security/
COPY scripts/ci/install-corepack.ts scripts/ci/
RUN node scripts/ci/install-corepack.ts && corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches patches
COPY tooling/typescript-config tooling/typescript-config
COPY sdk/core sdk/core
COPY control control
COPY harness/relay-protocol harness/relay-protocol
COPY harness/relay-channel harness/relay-channel
COPY harness/paired-phone-protocol harness/paired-phone-protocol
COPY apps/relay apps/relay
COPY apps/phone-page apps/phone-page
RUN pnpm install --frozen-lockfile --filter @stendar/relay... --filter @stendar/phone-page...
RUN pnpm --filter @stendar/relay... --filter @stendar/phone-page... run build
RUN npm pkg delete devDependencies
RUN pnpm --config.hoist-workspace-packages=false --config.allow-unused-patches=true --filter @stendar/relay deploy --legacy --prod --no-optional /relay
RUN cp -R apps/phone-page/dist/page /relay/page

FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e
ENV NODE_ENV=production STENDAR_RELAY_HOST=0.0.0.0 STENDAR_RELAY_PAGE_DIRECTORY=/relay/page
WORKDIR /relay
COPY --from=build /relay /relay
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
