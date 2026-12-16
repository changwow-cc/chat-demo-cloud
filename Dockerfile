FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node-base

FROM node-base AS base
WORKDIR /opt/chat
RUN npm install --global pnpm@10.34.10 --no-audit --no-fund
COPY package.json pnpm-lock.yaml ./

FROM base AS dependencies
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM base AS build
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig*.json rspack.config.ts LICENSE ./
COPY src ./src
COPY cloud ./cloud
RUN pnpm build:cloud

FROM build AS frontend
RUN pnpm build

FROM node-base AS runtime
WORKDIR /opt/chat
ENV NODE_ENV=production HOST=0.0.0.0 DATA_DIR=/data
RUN mkdir /data && chown node:node /data
COPY --from=dependencies /opt/chat/node_modules ./node_modules
COPY package.json LICENSE ./
COPY --from=build /opt/chat/build/cloud/*.js ./build/cloud/
COPY --from=build /opt/chat/build/src/services/api ./build/src/services/api
USER node

FROM runtime AS gateway
COPY --from=build /opt/chat/build/cloud/gateway ./build/cloud/gateway
CMD ["node", "build/cloud/gateway/main.js"]

FROM runtime AS app
COPY --from=build /opt/chat/build/cloud/app ./build/cloud/app
COPY --from=build /opt/chat/build/src/services/chat ./build/src/services/chat
COPY --from=frontend /opt/chat/dist ./dist
CMD ["node", "build/cloud/app/main.js"]
