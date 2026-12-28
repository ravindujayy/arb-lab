import http from "node:http";
import { createEngine } from "/opt/tradingagents/dist/engine/index.js";

const PORT = Number(process.env.PORT || 8782);
const ADAPTER_KEY = process.env.TRADINGAGENTS_ADAPTER_API_KEY || "";
const MODEL_BASE_URL = (process.env.TRADINGAGENTS_MODEL_BASE_URL || "").replace(/\/$/, "");
const MODEL_ID = process.env.TRADINGAGENTS_MODEL_ID || "";
const MODEL_API_KEY = process.env.TRADINGAGENTS_MODEL_API_KEY || "";
const TAURIC_DATA_KEY = process.env.TRADINGAGENTS_TAURIC_API_KEY || "";
const MAX_DURATION_MS = 150_000;
const ALLOWED_TIMEFRAMES = new Set(["1m", "3m", "5m", "15m", "1h", "4h", "1d"]);

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}
function authorized(req) {
  if (!ADAPTER_KEY) return false;
  const header = req.headers.authorization || "";
  const expected = `Bearer ${ADAPTER_KEY}`;
  return header.length === expected.length && Buffer.from(header).equals(Buffer.from(expected));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
      if (raw.length > 32_000) {
        reject(new Error("Request body exceeds 32 KB."));
        req.destroy();
      }
    });
    req.on("end", () => {
      try { resolve(JSON.parse(raw || "{}")); } catch { reject(new Error("Invalid JSON body.")); }
    });
    req.on("error", reject);
  });
}
function validate(body) {
  const symbol = String(body.symbol || "").trim().toUpperCase();
  const timeframe = String(body.timeframe || "");
  const lookbackBars = Number(body.lookbackBars ?? 500);
  if (!/^[A-Z0-9]{2,15}USDT$/.test(symbol)) throw new Error("symbol must be a Binance Spot USDT symbol.");
  if (!ALLOWED_TIMEFRAMES.has(timeframe)) throw new Error("Unsupported timeframe.");
  if (!Number.isInteger(lookbackBars) || lookbackBars < 50 || lookbackBars > 2000) throw new Error("lookbackBars must be 50..2000.");
  const objective = typeof body.objective === "string" ? body.objective.slice(0, 1000) : "";
  return { symbol, timeframe, lookbackBars, objective };
}
function configStatus() {
  return {
    modelConfigured: Boolean(MODEL_BASE_URL && MODEL_ID),
    modelApiKeyConfigured: Boolean(MODEL_API_KEY),
    tauricDataKeyConfigured: Boolean(TAURIC_DATA_KEY),
    adapterAuthConfigured: Boolean(ADAPTER_KEY),
    executionAllowed: false,
    signalGenerationEnabled: false,
  };
}
async function runResearch(input) {
  if (!MODEL_BASE_URL || !MODEL_ID) {
    const error = new Error("Set TRADINGAGENTS_MODEL_BASE_URL and TRADINGAGENTS_MODEL_ID in the adapter environment.");
    error.statusCode = 503;
    throw error;
  }
  let base;
  try { base = new URL(MODEL_BASE_URL); } catch { throw new Error("TRADINGAGENTS_MODEL_BASE_URL must be a valid URL."); }
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error("Model base URL must be HTTP(S), without embedded credentials, query or fragment.");
  }
  const question = [
    `Research the Binance Spot market ${input.symbol} on timeframe ${input.timeframe}.`,
    `Requested lookback: up to ${input.lookbackBars} bars, only if reliable market data is available through your tools.`,
    input.objective ? `Additional research objective: ${input.objective}` : "",
    "This is research only, not a trading instruction. Do not output a LONG, SHORT, BUY, SELL, entry, stop-loss, take-profit, position size, or executable order recommendation.",
    "Use available market data and source-backed information. Distinguish observed facts from interpretation. Cite every material factual claim with the evidence identifiers supplied by your tools. If the requested crypto pair or timeframe is unavailable from your data providers, say so plainly and do not substitute fabricated or stale values.",
    "Return a concise research note with: data availability and as-of time; observed trend/volatility only if supported; relevant risks; limitations; and a short conclusion. Never invent prices, indicators, news, statistics, or backtest results."
  ].filter(Boolean).join("\n");

  const route = {
    provider: "openai-compatible",
    model: MODEL_ID,
    baseURL: MODEL_BASE_URL,
    ...(MODEL_API_KEY ? { apiKey: MODEL_API_KEY } : {}),
    thinking: "none",
    sampling: { thinking: {}, plain: {} },
  };
  const secrets = [MODEL_API_KEY, TAURIC_DATA_KEY].filter(Boolean);
  const engine = createEngine({
    model: route,
    version: "arb-lab-tradingagents-adapter/0.1.0",
    ...(TAURIC_DATA_KEY ? { tauricKey: TAURIC_DATA_KEY } : {}),
    secrets,
    asks: false,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("TradingAgents research timed out.")), MAX_DURATION_MS);
  const turn = engine.ask(question, { signal: controller.signal, mode: "auto" });
  const eventTypes = [];
  const drain = (async () => {
    for await (const envelope of turn.events) {
      if (eventTypes.length < 200) eventTypes.push({ type: envelope.event.type, timestamp: envelope.ts });
    }
  })();
  try {
    const outcome = await turn.outcome;
    await drain;
    const evidence = (outcome.evidence || []).map(record => ({
      id: record.id,
      tool: record.tool,
      label: record.label,
      provenance: record.provenance,
      preview: record.preview,
      localOnly: Boolean(record.local_only),
    }));
    return {
      ok: outcome.status === "completed" || outcome.status === "capped",
      provider: "TauricResearch/TradingAgents",
      upstreamVersion: "1.0.4",
      status: outcome.status,
      answer: outcome.answer || "",
      usage: outcome.usage || { inputTokens: 0, outputTokens: 0 },
      durationMs: outcome.durationMs,
      evidence,
      missingCitations: [],
      events: eventTypes,
      request: input,
      executionAllowed: false,
      signalGenerated: false,
      warnings: [
        "TradingAgents output is research text, not a validated trading signal.",
        "No signal was submitted to Arb Lab paper trading.",
        "Market data availability depends on the configured upstream providers and keys."
      ],
      ...(outcome.error ? { error: { kind: outcome.error.kind, message: outcome.error.message } } : {}),
    };
  } finally {
    clearTimeout(timeout);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/health") {
    if (!authorized(req)) return send(res, ADAPTER_KEY ? 401 : 503, { ok: false, error: "Adapter authentication is not configured or invalid." });
    return send(res, 200, { ok: true, name: "arb-lab-tradingagents-research-adapter", version: "0.1.0", upstream: "TauricResearch/TradingAgents", upstreamVersion: "1.0.4", ...configStatus() });
  }
  if (!authorized(req)) return send(res, ADAPTER_KEY ? 401 : 503, { ok: false, error: "Adapter authentication is not configured or invalid." });
  if (req.method === "POST" && url.pathname === "/v1/analyze") {
    try {
      const input = validate(await readJson(req));
      const result = await runResearch(input);
      return send(res, 200, result);
    } catch (error) {
      const status = Number(error.statusCode) || 422;
      return send(res, status, { ok: false, error: error instanceof Error ? error.message : String(error), failClosed: true, executionAllowed: false, signalGenerated: false });
    }
  }
  if (req.method === "POST" && url.pathname === "/v1/research") {
    return send(res, 501, { ok: false, code: "RESEARCH_ONLY_NO_SIGNAL", error: "TradingAgents provides agentic research, not a structured Spot signal API. Use POST /v1/analyze.", executionAllowed: false, signalGenerated: false });
  }
  if (req.method === "POST" && url.pathname === "/v1/backtest") {
    return send(res, 501, { ok: false, code: "NO_NATIVE_BACKTEST_API", error: "This TradingAgents release does not expose a deterministic Binance Spot backtest API through its engine. No backtest was run.", executionAllowed: false });
  }
  return send(res, 404, { ok: false, error: "Not found." });
});

server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`TradingAgents research adapter listening on ${PORT}\n`);
});
