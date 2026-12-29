"""Read-only cross-exchange spot price intelligence.

Public endpoints only. No CCXT private methods, credentials, account access,
wallets, order creation, or order routing are used.
"""
from __future__ import annotations

import argparse
import json
import math
import statistics
import time
from datetime import datetime, timezone
from typing import Any

import httpx


class CrossExchangeDataError(ValueError):
    """Raised when public market data cannot be safely normalized."""


def _positive(value: Any, label: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise CrossExchangeDataError(f"Invalid {label}") from exc
    if not math.isfinite(number) or number <= 0:
        raise CrossExchangeDataError(f"Invalid {label}")
    return number


def _normalize(exchange: str, bid: Any, ask: Any, last: Any, *,
               source_timestamp_ms: int | None, observed_at_ms: int) -> dict:
    bid_value = _positive(bid, f"{exchange} bid")
    ask_value = _positive(ask, f"{exchange} ask")
    last_value = _positive(last, f"{exchange} last")
    if ask_value < bid_value:
        raise CrossExchangeDataError(f"{exchange} ask is below bid")
    midpoint = (bid_value + ask_value) / 2.0
    return {
        "exchange": exchange,
        "bid": bid_value,
        "ask": ask_value,
        "last": last_value,
        "mid": midpoint,
        "spread_bps": (ask_value - bid_value) / midpoint * 10_000.0,
        "source_timestamp_ms": source_timestamp_ms,
        "observed_at_ms": observed_at_ms,
        "source_timestamp_available": source_timestamp_ms is not None,
        "not_for_execution": True,
    }


def _fetch_json(client: httpx.Client, url: str, params: dict | None = None) -> Any:
    response = client.get(url, params=params)
    response.raise_for_status()
    return response.json()


def fetch_public_quotes(symbol: str, timeout_seconds: float = 10.0) -> list[dict]:
    """Fetch Binance, Coinbase Exchange and Kraken public Spot quotes."""
    normalized = symbol.upper().strip()
    if not normalized.isalnum() or not normalized.endswith("USDT"):
        raise CrossExchangeDataError("Only alphanumeric USDT symbols are supported")
    base = normalized[:-4]
    if base not in {"BTC", "ETH", "SOL", "XRP", "BNB", "ADA", "DOGE", "LTC"}:
        raise CrossExchangeDataError("No configured cross-exchange mapping for this asset")
    observed = int(time.time() * 1000)
    quotes = []
    failures = []
    with httpx.Client(timeout=timeout_seconds) as client:
        # Binance 24h ticker includes a close timestamp; this is a public market endpoint.
        try:
            row = _fetch_json(client, "https://api.binance.com/api/v3/ticker/24hr",
                              {"symbol": normalized})
            quotes.append(_normalize(
                "binance", row["bidPrice"], row["askPrice"], row["lastPrice"],
                source_timestamp_ms=int(row["closeTime"]), observed_at_ms=observed,
            ))
        except (httpx.HTTPError, KeyError, TypeError, ValueError, CrossExchangeDataError) as exc:
            failures.append({"exchange": "binance", "error": str(exc)})

        # Coinbase Exchange product IDs use BASE-QUOTE notation.
        product = f"{base}-USDT"
        try:
            row = _fetch_json(client, f"https://api.exchange.coinbase.com/products/{product}/ticker")
            timestamp = row.get("time")
            source_ms = None
            if timestamp:
                source_ms = int(datetime.fromisoformat(timestamp.replace("Z", "+00:00")).timestamp() * 1000)
            quotes.append(_normalize(
                "coinbase", row["bid"], row["ask"], row["price"],
                source_timestamp_ms=source_ms, observed_at_ms=observed,
            ))
        except (httpx.HTTPError, KeyError, TypeError, ValueError, CrossExchangeDataError) as exc:
            failures.append({"exchange": "coinbase", "error": str(exc)})

        # Kraken public ticker uses XBT as the BTC asset code.
        kraken_base = "XBT" if base == "BTC" else base
        pair = f"{kraken_base}USDT"
        try:
            payload = _fetch_json(client, "https://api.kraken.com/0/public/Ticker", {"pair": pair})
            if payload.get("error"):
                raise CrossExchangeDataError("; ".join(payload["error"]))
            rows = payload.get("result", {})
            if len(rows) != 1:
                raise CrossExchangeDataError("Kraken returned an ambiguous or missing pair")
            row = next(iter(rows.values()))
            quotes.append(_normalize(
                "kraken", row["b"][0], row["a"][0], row["c"][0],
                source_timestamp_ms=None, observed_at_ms=observed,
            ))
        except (httpx.HTTPError, KeyError, TypeError, ValueError, CrossExchangeDataError) as exc:
            failures.append({"exchange": "kraken", "error": str(exc)})
    return {"quotes": quotes, "failures": failures}


def analyze_cross_exchange_quotes(
    symbol: str,
    quotes: list[dict],
    failures: list[dict] | None = None,
    *,
    max_spread_bps: float = 50.0,
    max_price_deviation_bps: float = 100.0,
    max_quote_age_seconds: float = 120.0,
    now_ms: int | None = None,
) -> dict:
    if max_spread_bps <= 0 or max_price_deviation_bps <= 0 or max_quote_age_seconds <= 0:
        raise ValueError("Quality thresholds must be positive")
    evaluation_time = int(time.time() * 1000) if now_ms is None else int(now_ms)
    venues = [str(q["exchange"]) for q in quotes]
    if len(set(venues)) != len(venues):
        raise CrossExchangeDataError("Duplicate exchange quote")
    mids = [_positive(q["mid"], "mid price") for q in quotes]
    median_mid = statistics.median(mids) if mids else None
    checked = []
    for quote in quotes:
        mid = _positive(quote["mid"], "mid price")
        deviation = abs(mid / median_mid - 1.0) * 10_000.0 if median_mid else None
        reasons = []
        source_time = quote.get("source_timestamp_ms")
        age_seconds = (evaluation_time - int(source_time)) / 1000.0 if source_time is not None else None
        if age_seconds is not None and (age_seconds < 0 or age_seconds > max_quote_age_seconds):
            reasons.append("stale_quote")
        if float(quote["spread_bps"]) > max_spread_bps:
            reasons.append("wide_spread")
        if deviation is not None and deviation > max_price_deviation_bps:
            reasons.append("price_deviation")
        checked.append({
            **quote,
            "deviation_from_cross_exchange_median_bps": round(deviation, 4) if deviation is not None else None,
            "source_age_seconds": round(age_seconds, 3) if age_seconds is not None else None,
            "quality_status": "flagged" if reasons else "within_thresholds",
            "quality_reasons": reasons,
        })
    usable = [q for q in checked if q["quality_status"] == "within_thresholds"]
    return {
        "symbol": symbol.upper(),
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "quote_count": len(checked),
        "successful_exchanges": [q["exchange"] for q in checked],
        "failed_exchanges": failures or [],
        "cross_exchange_median_mid": median_mid,
        "quotes": checked,
        "status": "insufficient_venues" if len(checked) < 2 else (
            "quality_warning" if len(usable) < 2 or failures else "cross_checked"
        ),
        "thresholds": {
            "max_spread_bps": max_spread_bps,
            "max_price_deviation_bps": max_price_deviation_bps,
            "max_quote_age_seconds": max_quote_age_seconds,
        },
        "limitations": [
            "This is a point-in-time public quote comparison, not executable arbitrage.",
            "Fees, depth, latency, transfer costs, funding and market impact are not modeled.",
            "Exchange quote timestamps are not uniformly available; observed time is not proof of feed freshness.",
            "A venue outside configured USDT product mappings is omitted, never inferred.",
        ],
        "read_only_public_data": True,
        "not_a_trade_signal": True,
        "not_for_execution": True,
    }


def run_market_intelligence(symbol: str) -> dict:
    fetched = fetch_public_quotes(symbol)
    return analyze_cross_exchange_quotes(symbol, fetched["quotes"], fetched["failures"])


def main() -> None:
    parser = argparse.ArgumentParser(description="Read-only cross-exchange market-data quality check")
    parser.add_argument("--symbol", default="BTCUSDT")
    parser.add_argument("--output")
    args = parser.parse_args()
    report = run_market_intelligence(args.symbol)
    rendered = json.dumps(report, indent=2, sort_keys=True)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as handle:
            handle.write(rendered + "\n")
    else:
        print(rendered)


if __name__ == "__main__":
    main()
