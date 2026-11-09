FROM ghcr.io/carlos-sarmiento/kalip-init:latest AS kalip-init

FROM node:slim AS build
WORKDIR /src
RUN npm install --global pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.json tsconfig.base.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile && pnpm exec tsc --build --force \
    && pnpm --filter @oripoto/memory-server build:ui \
    && pnpm --filter @oripoto/memory-server deploy --prod --legacy /out \
    && node --input-type=module -e "await import('/out/dist/index.js')"

FROM node:slim
RUN apt-get update \
    && apt-get install --no-install-recommends --yes git openssh-client ca-certificates libnss-wrapper \
    && ln -s "$(find /usr/lib -name libnss_wrapper.so -print -quit)" /usr/local/lib/libnss_wrapper.so \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=kalip-init /usr/local/bin/kalip-init /usr/local/bin/kalip-init
COPY --chmod=0755 scripts/container-entrypoint.sh /usr/local/bin/memory-entrypoint
COPY --chmod=0444 scripts/ssh_known_hosts /etc/ssh/ssh_known_hosts
COPY --from=build /out /app
COPY LICENSE.openclaw PORTING.md /app/
RUN chmod -R a+rX /app \
    && mkdir -p /var/lib/memory /var/cache/memory \
    && chmod 1777 /var/lib/memory /var/cache/memory
ENV XDG_CACHE_HOME=/var/cache/memory
EXPOSE 8080
USER 1000:1000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD node -e "fetch('http://127.0.0.1:8080/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/local/bin/memory-entrypoint"]
CMD ["serve", "--config", "/config/memory.yaml"]
