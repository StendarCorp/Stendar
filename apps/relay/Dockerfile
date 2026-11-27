FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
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

FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee
ENV NODE_ENV=production STENDAR_RELAY_HOST=0.0.0.0 STENDAR_RELAY_PAGE_DIRECTORY=/relay/page
WORKDIR /relay
COPY --from=build /relay /relay
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
