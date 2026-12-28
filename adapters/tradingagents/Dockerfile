FROM node:22-bookworm-slim AS upstream
WORKDIR /opt
ARG TRADINGAGENTS_COMMIT=d25ed9596a620534371509bad36966af32d732e0
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && git clone https://github.com/TauricResearch/TradingAgents.git /opt/tradingagents \
    && cd /opt/tradingagents \
    && git checkout ${TRADINGAGENTS_COMMIT} \
    && npm ci \
    && npm run build

FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=8782
WORKDIR /app
COPY --from=upstream /opt/tradingagents /opt/tradingagents
COPY server.mjs ./server.mjs
EXPOSE 8782
USER node
CMD ["node", "server.mjs"]
