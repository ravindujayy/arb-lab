from __future__ import annotations

import asyncio
import hmac
import os
import time
from typing import Any

import httpx
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field, field_validator

APP_VERSION = "0.1.0"
UPSTREAM_COMMIT = "c549c7950da112286e76725d49f6a25de8fa99bd"
MAX_DURATION_SECONDS = 150
ALLOWED_TIMEFRAMES = {"1m", "3m", "5m", "15m", "1h", "4h", "1d"}

app = FastAPI(title="Arb Lab AutoHedge Research Adapter", version=APP_VERSION)


class AnalyzeRequest(BaseModel):
    symbol: str = Field(min_length=6, max_length=20)
    timeframe: str
    lookbackBars: int = Field(default=500, ge=50, le=2000)
    objective: str = Field(default="Assess market structure, uncertainty and material risks.", max_length=1000)
    marketContext: str = Field(default="", max_length=12000)

    @field_validator("symbol")
    @classmethod
    def validate_symbol(cls, value: str) -> str:
        value = value.strip().upper()
        if not value.endswith("USDT") or not value[:-4].isalnum():
            raise ValueError("symbol must be a Binance Spot USDT symbol such as BTCUSDT")
        return value

    @field_validator("timeframe")
    @classmethod
    def validate_timeframe(cls, value: str) -> str:
        if value not in ALLOWED_TIMEFRAMES:
            raise ValueError("unsupported timeframe")
        return value


def config_status() -> dict[str, Any]:
    return {
        "modelConfigured": bool(os.getenv("AUTOHEDGE_MODEL_BASE_URL") and os.getenv("AUTOHEDGE_MODEL_ID")),
        "modelApiKeyConfigured": bool(os.getenv("AUTOHEDGE_MODEL_API_KEY")),
        "adapterAuthConfigured": bool(os.getenv("AUTOHEDGE_ADAPTER_API_KEY")),
        "exaConfigured": bool(os.getenv("AUTOHEDGE_EXA_API_KEY")),
        "executionAllowed": False,
        "walletAccess": False,
        "signingEnabled": False,
        "signalGenerationEnabled": False,
    }


def authorize(header: str | None) -> None:
    expected_key = os.getenv("AUTOHEDGE_ADAPTER_API_KEY", "")
    if not expected_key:
        raise HTTPException(status_code=503, detail="Adapter authentication is not configured.")
    expected = f"Bearer {expected_key}"
    if not header or not hmac.compare_digest(header, expected):
        raise HTTPException(status_code=401, detail="Invalid adapter credentials.")


def model_url() -> str:
    raw = os.getenv("AUTOHEDGE_MODEL_BASE_URL", "").rstrip("/")
    if not raw:
        raise HTTPException(status_code=503, detail="AUTOHEDGE_MODEL_BASE_URL is not configured.")
    from urllib.parse import urlparse
    parsed = urlparse(raw)
    if parsed.scheme not in {"https", "http"} or not parsed.netloc or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise HTTPException(status_code=503, detail="Model base URL must be a valid HTTP(S) URL without embedded credentials or query parameters.")
    if parsed.scheme != "https" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise HTTPException(status_code=503, detail="Non-local model endpoints must use HTTPS.")
    return raw + "/chat/completions"


async def ask_specialist(client: httpx.AsyncClient, model: str, api_key: str, role: str, system_prompt: str, user_prompt: str) -> dict[str, Any]:
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    response = await client.post(
        model_url(),
        headers=headers,
        json={
            "model": model,
            "temperature": 0.1,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        },
    )
    response.raise_for_status()
    payload = response.json()
    choices = payload.get("choices") or []
    content = choices[0].get("message", {}).get("content") if choices else None
    if not isinstance(content, str) or not content.strip():
        raise ValueError(f"{role} specialist returned no text content.")
    usage = payload.get("usage") or {}
    return {
        "role": role,
        "analysis": content.strip(),
        "usage": {
            "promptTokens": usage.get("prompt_tokens", 0),
            "completionTokens": usage.get("completion_tokens", 0),
            "totalTokens": usage.get("total_tokens", 0),
        },
        "model": payload.get("model", model),
    }


@app.get("/health")
async def health(authorization: str | None = Header(default=None)):
    authorize(authorization)
    return {
        "ok": True,
        "name": "arb-lab-autohedge-research-adapter",
        "version": APP_VERSION,
        "upstream": "The-Swarm-Corporation/AutoHedge",
        "upstreamCommit": UPSTREAM_COMMIT,
        "mode": "RESEARCH_ONLY_COMPATIBILITY_WRAPPER",
        **config_status(),
    }


@app.post("/v1/analyze")
async def analyze(request: AnalyzeRequest, authorization: str | None = Header(default=None)):
    authorize(authorization)
    model = os.getenv("AUTOHEDGE_MODEL_ID", "")
    if not model or not os.getenv("AUTOHEDGE_MODEL_BASE_URL"):
        raise HTTPException(status_code=503, detail="Configure AUTOHEDGE_MODEL_BASE_URL and AUTOHEDGE_MODEL_ID.")
    api_key = os.getenv("AUTOHEDGE_MODEL_API_KEY", "")
    base_prompt = (
        f"Asset: {request.symbol}\nTimeframe: {request.timeframe}\n"
        f"Requested historical lookback: up to {request.lookbackBars} bars.\n"
        f"Additional objective: {request.objective}\n"
        f"User-supplied market context: {request.marketContext or 'None supplied.'}\n\n"
        "No live market-data feed is connected by this adapter. Do not claim current prices, "
        "indicators, news, volume, support/resistance levels, or statistical probabilities unless "
        "they are explicitly present in the supplied context. Clearly distinguish facts, assumptions "
        "and unknowns. Do not invent numerical measurements or claim a backtest was run."
    )
    specialists = [
        ("thesis", "You are the AutoHedge-derived market thesis research specialist. Produce a balanced, evidence-conscious market overview. State what is unknown. This is analysis only.", "Identify possible market structure interpretations, relevant drivers and uncertainties. Do not recommend a trade or provide entry/exit levels."),
        ("quant", "You are the AutoHedge-derived quantitative research specialist. Never fabricate data or calculations. This is analysis only.", "Assess what quantitative measures would be relevant, evaluate only measurements explicitly provided in context, and explain what data is missing. Do not invent scores, probabilities or price levels."),
        ("risk", "You are the AutoHedge-derived risk research specialist. You are not an execution agent. Never provide position sizing, order parameters or trade instructions.", "Identify market, liquidity, volatility, data-quality and model risks based only on supplied context. Give qualitative risk considerations and missing information."),
    ]
    user_prompt = base_prompt + "\n\nYour specialist task: "
    started = time.monotonic()
    timeout = httpx.Timeout(45.0, connect=10.0)
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            tasks = [
                ask_specialist(client, model, api_key, role, system_prompt, user_prompt + task)
                for role, system_prompt, task in specialists
            ]
            results = await asyncio.wait_for(asyncio.gather(*tasks), timeout=MAX_DURATION_SECONDS)
        total_usage = {
            key: sum(int(result["usage"].get(key, 0) or 0) for result in results)
            for key in ("promptTokens", "completionTokens", "totalTokens")
        }
        return {
            "ok": True,
            "provider": "The-Swarm-Corporation/AutoHedge (research-only compatibility wrapper)",
            "upstreamCommit": UPSTREAM_COMMIT,
            "status": "completed",
            "durationMs": round((time.monotonic() - started) * 1000),
            "request": request.model_dump(),
            "specialists": results,
            "usage": total_usage,
            "marketDataConnected": False,
            "executionAllowed": False,
            "walletAccess": False,
            "signingEnabled": False,
            "signalGenerated": False,
            "paperExecution": False,
            "warnings": [
                "This wrapper reuses AutoHedge's thesis, quant and risk specialist roles but does not import or run the upstream autonomous director/execution-agent chain.",
                "No live market-data feed is connected; the model must not invent current market facts.",
                "No wallet, signing, exchange order, execution-agent or paper-ledger access is available.",
                "Research prose is not a validated trading signal."
            ],
        }
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="Research exceeded the adapter time limit; no signal or order was generated.")
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=502, detail=f"Research provider failed: {str(exc)[:500]}; no signal or order was generated.")


@app.post("/v1/research")
async def research(authorization: str | None = Header(default=None)):
    authorize(authorization)
    raise HTTPException(status_code=501, detail="AutoHedge research reports are exposed through POST /v1/analyze. No generic structured signal API is enabled.")


@app.post("/v1/backtest")
async def backtest(authorization: str | None = Header(default=None)):
    authorize(authorization)
    raise HTTPException(status_code=501, detail="This research-only wrapper does not implement a deterministic Binance Spot backtest. No backtest was run.")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=int(os.getenv("PORT", "8783")))
