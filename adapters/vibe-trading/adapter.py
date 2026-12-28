"""Arb Lab's fail-closed, research-only bridge to Vibe-Trading.

This service intentionally exposes no generic LONG/SHORT signal endpoint and
never calls Vibe-Trading live-trading or paper-account mutation routes.
"""
from __future__ import annotations

import asyncio
import hmac
import os
from pathlib import Path
from typing import Any, Literal

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field

APP_VERSION = "0.1.0"
UPSTREAM = os.getenv("VIBE_TRADING_BASE_URL", "").rstrip("/")
UPSTREAM_KEY = os.getenv("VIBE_TRADING_API_KEY", "")
ADAPTER_KEY = os.getenv("VIBE_ADAPTER_API_KEY", "")
ALLOWED_RUNS_ROOT = os.getenv("VIBE_ALLOWED_RUNS_ROOT", "").strip()
ALLOWED_ACTIONS = {"walk_forward", "cost_sensitivity", "factor_audit", "replay"}

app = FastAPI(title="Arb Lab Vibe-Trading Research Adapter", version=APP_VERSION)


class BacktestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    symbol: str = Field(min_length=2, max_length=20)
    timeframe: str = Field(min_length=1, max_length=8)
    startTime: str
    endTime: str
    strategy: str = Field(min_length=1, max_length=4000)
    initialCapitalUsd: float = Field(gt=0, le=1_000_000)
    nativeAction: Literal["walk_forward", "cost_sensitivity", "factor_audit", "replay"]
    nativeRequest: dict[str, Any]


async def require_adapter_key(authorization: str | None = Header(default=None)) -> None:
    if not ADAPTER_KEY:
        raise HTTPException(503, "VIBE_ADAPTER_API_KEY is not configured; adapter is disabled.")
    expected = f"Bearer {ADAPTER_KEY}"
    if not authorization or not hmac.compare_digest(authorization, expected):
        raise HTTPException(401, "Invalid adapter credential")


def upstream_headers() -> dict[str, str]:
    if not UPSTREAM or not UPSTREAM_KEY:
        raise HTTPException(503, "Vibe-Trading upstream URL/API key is not configured.")
    return {"Authorization": f"Bearer {UPSTREAM_KEY}", "Accept": "application/json"}


def validate_native_request(action: str, payload: dict[str, Any]) -> None:
    if action not in ALLOWED_ACTIONS:
        raise HTTPException(422, "Unsupported Vibe-Trading research action.")
    # These actions reference files inside the Vibe-Trading container. Only
    # permit paths under an explicitly configured read-only run directory.
    run_dir = payload.get("run_dir")
    if run_dir is not None:
        if not ALLOWED_RUNS_ROOT:
            raise HTTPException(503, "VIBE_ALLOWED_RUNS_ROOT must be set for file-backed research actions.")
        root = Path(ALLOWED_RUNS_ROOT).resolve()
        candidate = Path(str(run_dir)).resolve()
        if candidate == root or root not in candidate.parents:
            raise HTTPException(422, "nativeRequest.run_dir must be inside VIBE_ALLOWED_RUNS_ROOT.")
    if action in {"walk_forward", "cost_sensitivity", "replay"} and not run_dir:
        raise HTTPException(422, "This Vibe-Trading action requires nativeRequest.run_dir.")


@app.get("/health")
async def health(_: None = Depends(require_adapter_key)):
    headers = upstream_headers()
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.get(f"{UPSTREAM}/api/research-lab/catalog", headers=headers)
            response.raise_for_status()
            catalog = response.json()
    except httpx.HTTPError as exc:
        raise HTTPException(503, f"Vibe-Trading upstream health check failed: {type(exc).__name__}") from exc
    return {
        "ok": True,
        "name": "arb-lab-vibe-trading-research-adapter",
        "version": APP_VERSION,
        "upstream": "HKUDS/Vibe-Trading",
        "upstreamResearchCatalogAvailable": isinstance(catalog, dict),
        "executionAllowed": False,
    }


@app.post("/v1/research", dependencies=[Depends(require_adapter_key)])
async def research_not_supported(payload: dict[str, Any]):
    # Vibe-Trading's verified API has research jobs and reports, not a generic
    # symbol/timeframe -> LONG/SHORT signal endpoint. Do not invent signals.
    raise HTTPException(
        501,
        detail={
            "code": "NO_GENERIC_SIGNAL_API",
            "message": "Vibe-Trading does not expose a generic structured Spot signal endpoint. Use native research/backtest jobs.",
            "receivedSymbol": str(payload.get("symbol", ""))[:20],
            "executionAllowed": False,
        },
    )


@app.post("/v1/backtest", dependencies=[Depends(require_adapter_key)])
async def backtest(request: BacktestRequest):
    validate_native_request(request.nativeAction, request.nativeRequest)
    headers = {**upstream_headers(), "Content-Type": "application/json"}
    timeout = httpx.Timeout(connect=10.0, read=30.0, write=30.0, pool=10.0)
    async with httpx.AsyncClient(timeout=timeout) as client:
        try:
            submitted = await client.post(
                f"{UPSTREAM}/api/research-lab/jobs",
                headers=headers,
                json={"action": request.nativeAction, "request": request.nativeRequest},
            )
            submitted.raise_for_status()
            job = submitted.json()
            job_id = str(job.get("id") or "")
            if not job_id:
                raise HTTPException(502, "Vibe-Trading did not return a research job ID.")

            deadline = asyncio.get_running_loop().time() + 210
            state: dict[str, Any] = {}
            while asyncio.get_running_loop().time() < deadline:
                response = await client.get(
                    f"{UPSTREAM}/api/research-lab/jobs/{job_id}", headers=headers
                )
                response.raise_for_status()
                state = response.json()
                status = str(state.get("status", "")).lower()
                if status in {"completed", "failed", "cancelled"}:
                    break
                await asyncio.sleep(2)
            else:
                raise HTTPException(504, "Vibe-Trading research job exceeded the 3.5-minute adapter wait limit.")

            if str(state.get("status", "")).lower() != "completed":
                raise HTTPException(
                    422,
                    detail={
                        "code": "UPSTREAM_RESEARCH_NOT_COMPLETED",
                        "jobId": job_id,
                        "status": state.get("status"),
                        "error": state.get("error"),
                    },
                )

            report_digest = state.get("report_sha256")
            report: Any = state.get("result")
            if report_digest:
                report_response = await client.get(
                    f"{UPSTREAM}/api/research-lab/jobs/{job_id}/report",
                    params={"format": "json", "report_sha256": str(report_digest)},
                    headers=headers,
                )
                report_response.raise_for_status()
                report = report_response.json()

            return {
                "ok": True,
                "provider": "HKUDS/Vibe-Trading",
                "upstreamJobId": job_id,
                "upstreamAction": request.nativeAction,
                "status": state.get("status"),
                "reportSha256": report_digest,
                "result": report,
                "provenance": {
                    "upstreamJob": job_id,
                    "reportSha256": report_digest,
                    "action": request.nativeAction,
                },
                "warnings": [
                    "This is the upstream Vibe-Trading research report, not a Binance Spot execution result.",
                    "No Arb Lab signal was generated or submitted.",
                ],
                "executionAllowed": False,
            }
        except httpx.HTTPStatusError as exc:
            detail = exc.response.text[:1000]
            raise HTTPException(
                exc.response.status_code,
                f"Vibe-Trading API rejected the research request: {detail}",
            ) from exc
        except httpx.HTTPError as exc:
            raise HTTPException(503, f"Vibe-Trading API request failed: {type(exc).__name__}") from exc
