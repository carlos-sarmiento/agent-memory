# Agent memory service: multi-stage build.
# Base images use floating tags, never digests or version pins, so they pick up
# upstream patches automatically.

# kalip-init fetches the rendered configuration at startup when KALIP_INIT_* is
# set; without it, mount the configuration file directly.
ARG KALIP_INIT_IMAGE=ghcr.io/carlos-sarmiento/kalip-init:latest
FROM ${KALIP_INIT_IMAGE} AS kalip-init

FROM node:slim AS build
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json ./
# Node 26 no longer ships corepack; install the pnpm package.json pins.
RUN npm install --global "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")"
COPY packages ./packages
RUN pnpm install --frozen-lockfile && pnpm exec tsc --build --force \
    && pnpm --filter @oripoto/memory-server build:ui \
    && pnpm --filter @oripoto/memory-server deploy --prod --legacy /out \
    && node --input-type=module -e "await import('/out/dist/index.js')"

FROM node:slim
# git and openssh-client take and push snapshots; nss_wrapper gives an
# arbitrary runtime uid a passwd entry so SSH works.
RUN apt-get update \
    && apt-get install --no-install-recommends --yes git openssh-client ca-certificates libnss-wrapper \
    && ln -s "$(find /usr/lib -name libnss_wrapper.so -print -quit)" /usr/local/lib/libnss_wrapper.so \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=kalip-init /usr/local/bin/kalip-init /usr/local/bin/kalip-init
COPY --chmod=0755 scripts/container-entrypoint.sh /usr/local/bin/memory-entrypoint
# Host keys of the snapshot Git remote; replace the placeholder or mount your own
# file over /etc/ssh/ssh_known_hosts.
COPY --chmod=0444 scripts/ssh_known_hosts /etc/ssh/ssh_known_hosts
COPY --from=build /out /app
COPY LICENSE LICENSE.openclaw PORTING.md /app/
RUN chmod -R a+rX /app \
    && chmod a+rx /usr/local/bin/kalip-init /usr/local/bin/memory-entrypoint \
    && mkdir -p /var/lib/memory /var/cache/memory \
    && chmod 1777 /var/lib/memory /var/cache/memory
ENV XDG_CACHE_HOME=/var/cache/memory
EXPOSE 8080
# Any uid:gid works (the data and cache directories are world-writable with the
# sticky bit); 10001 is the default.
USER 10001:10001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD node -e "fetch('http://127.0.0.1:8080/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/local/bin/memory-entrypoint"]
CMD ["serve", "--config", "/config/memory.yaml"]
