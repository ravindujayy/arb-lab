"""Deterministic, long-only Binance Spot OHLCV backtest engine.

Signals are assumed to be known only after each candle closes and are executed
at the next candle open. This module is offline simulation only; it has no
exchange, wallet, signing, or order-routing integration.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Sequence


class BacktestError(ValueError):
    """Raised when backtest inputs or parameters are invalid."""


@dataclass(frozen=True)
class Bar:
    open_time: int
    open: float
    high: float
    low: float
    close: float
    volume: float = 0.0


def _number(value: Any, label: str, *, allow_zero: bool = False) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError) as exc:
        raise BacktestError(f"Invalid {label}") from exc
    if not math.isfinite(result) or (result < 0 if allow_zero else result <= 0):
        raise BacktestError(f"Invalid {label}")
    return result


def normalize_bars(rows: Sequence[dict[str, Any] | Bar]) -> list[Bar]:
    bars: list[Bar] = []
    for row in rows:
        try:
            if isinstance(row, Bar):
                bar = Bar(
                    open_time=int(row.open_time),
                    open=_number(row.open, "open"),
                    high=_number(row.high, "high"),
                    low=_number(row.low, "low"),
                    close=_number(row.close, "close"),
                    volume=_number(row.volume, "volume", allow_zero=True),
                )
            else:
                bar = Bar(
                    open_time=int(row["open_time"]),
                    open=_number(row["open"], "open"),
                    high=_number(row["high"], "high"),
                    low=_number(row["low"], "low"),
                    close=_number(row["close"], "close"),
                    volume=_number(row.get("volume", 0), "volume", allow_zero=True),
                )
        except (KeyError, TypeError) as exc:
            raise BacktestError("Malformed OHLCV bar") from exc
        if bar.high < max(bar.open, bar.close, bar.low) or bar.low > min(bar.open, bar.close, bar.high):
            raise BacktestError("OHLC high/low relationship invalid")
        bars.append(bar)
    if len(bars) < 3:
        raise BacktestError("At least 3 OHLCV bars are required")
    if any(bars[i].open_time >= bars[i + 1].open_time for i in range(len(bars) - 1)):
        raise BacktestError("OHLCV bars must have strictly increasing timestamps")
    return bars


def _max_drawdown(equity_curve: list[dict[str, float]]) -> float:
    peak = 0.0
    worst = 0.0
    for point in equity_curve:
        equity = point["equity"]
        peak = max(peak, equity)
        if peak > 0:
            worst = min(worst, equity / peak - 1.0)
    return abs(worst) * 100.0


def _metrics(
    initial_cash: float,
    final_equity: float,
    trades: list[dict[str, Any]],
    equity_curve: list[dict[str, float]],
    bars_count: int,
    exposure_bars: int,
    total_fees: float,
    total_slippage: float,
) -> dict[str, Any]:
    pnl = [trade["net_pnl"] for trade in trades]
    winners = [value for value in pnl if value > 0]
    losers = [value for value in pnl if value < 0]
    gross_profit = sum(winners)
    gross_loss = abs(sum(losers))
    return {
        "initial_equity": round(initial_cash, 8),
        "final_equity": round(final_equity, 8),
        "net_profit": round(final_equity - initial_cash, 8),
        "net_return_percent": round((final_equity / initial_cash - 1) * 100, 6),
        "trade_count": len(trades),
        "winning_trades": len(winners),
        "losing_trades": len(losers),
        "win_rate_percent": round(len(winners) / len(trades) * 100, 4) if trades else 0.0,
        "average_trade_net_pnl": round(sum(pnl) / len(pnl), 8) if trades else 0.0,
        "profit_factor": round(gross_profit / gross_loss, 6) if gross_loss else (None if not gross_profit else "infinite"),
        "max_drawdown_percent": round(_max_drawdown(equity_curve), 6),
        "exposure_percent": round(exposure_bars / bars_count * 100, 4) if bars_count else 0.0,
        "fees_paid": round(total_fees, 8),
        "estimated_slippage_cost": round(total_slippage, 8),
        "bars": bars_count,
    }


def fetch_binance_spot_bars(
    symbol: str,
    interval: str = "1h",
    limit: int = 1000,
    timeout_seconds: float = 15.0,
) -> list[Bar]:
    """Fetch completed historical Binance Spot candles using the public API."""
    import time
    import httpx

    symbol = symbol.upper().strip()
    allowed_intervals = {
        "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h",
        "8h", "12h", "1d", "3d", "1w", "1M",
    }
    if not symbol.isalnum() or not symbol.endswith("USDT"):
        raise BacktestError("Only alphanumeric USDT symbols are supported")
    if interval not in allowed_intervals:
        raise BacktestError("Unsupported Binance kline interval")
    if not 3 <= limit <= 1000:
        raise BacktestError("limit must be between 3 and 1000")

    base_url = "https://data-api.binance.vision"
    try:
        with httpx.Client(timeout=timeout_seconds) as client:
            info = client.get(
                f"{base_url}/api/v3/exchangeInfo",
                params={"symbol": symbol},
            )
            info.raise_for_status()
            metadata = info.json().get("symbols", [])
            if not metadata:
                raise BacktestError(f"{symbol} is not listed on Binance Spot")
            market = metadata[0]
            if (
                market.get("status") != "TRADING"
                or market.get("quoteAsset") != "USDT"
                or not market.get("isSpotTradingAllowed", False)
            ):
                raise BacktestError(f"{symbol} is not an active Binance Spot USDT pair")
            response = client.get(
                f"{base_url}/api/v3/klines",
                params={"symbol": symbol, "interval": interval, "limit": limit},
            )
            response.raise_for_status()
            rows = response.json()
    except httpx.HTTPError as exc:
        raise BacktestError(f"Binance historical data request failed: {exc}") from exc

    now_ms = int(time.time() * 1000)
    completed = []
    for row in rows:
        if len(row) < 7:
            raise BacktestError("Malformed Binance kline row")
        if int(row[6]) >= now_ms:
            continue
        completed.append({
            "open_time": int(row[0]),
            "open": row[1],
            "high": row[2],
            "low": row[3],
            "close": row[4],
            "volume": row[5],
        })
    return normalize_bars(completed)



def fetch_binance_spot_history(
    symbol: str,
    interval: str = "1h",
    *,
    start_time_ms: int = 1514764800000,
    end_time_ms: int | None = None,
    max_candles: int = 100_000,
    timeout_seconds: float = 20.0,
) -> list[Bar]:
    """Fetch paginated completed Spot candles from a UTC start timestamp.

    Binance returns at most 1,000 klines per request. This helper advances the
    startTime cursor from the last returned candle, preserving chronological
    order and stopping at the requested end or the exchange's available data.
    """
    import time
    import httpx

    symbol = symbol.upper().strip()
    allowed_intervals = {
        "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h",
        "8h", "12h", "1d", "3d", "1w", "1M",
    }
    if not symbol.isalnum() or not symbol.endswith("USDT"):
        raise BacktestError("Only alphanumeric USDT symbols are supported")
    if interval not in allowed_intervals:
        raise BacktestError("Unsupported Binance kline interval")
    if not isinstance(start_time_ms, int) or start_time_ms < 0:
        raise BacktestError("start_time_ms must be a non-negative integer")
    if end_time_ms is not None and (not isinstance(end_time_ms, int) or end_time_ms <= start_time_ms):
        raise BacktestError("end_time_ms must be greater than start_time_ms")
    if not 3 <= int(max_candles) <= 100_000:
        raise BacktestError("max_candles must be between 3 and 100000")

    base_url = "https://data-api.binance.vision"
    completed: list[dict[str, Any]] = []
    cursor = start_time_ms
    end = int(end_time_ms) if end_time_ms is not None else int(time.time() * 1000)
    try:
        with httpx.Client(timeout=timeout_seconds) as client:
            info = client.get(
                f"{base_url}/api/v3/exchangeInfo",
                params={"symbol": symbol},
            )
            info.raise_for_status()
            metadata = info.json().get("symbols", [])
            if not metadata:
                raise BacktestError(f"{symbol} is not listed on Binance Spot")
            market = metadata[0]
            if (
                market.get("status") != "TRADING"
                or market.get("quoteAsset") != "USDT"
                or not market.get("isSpotTradingAllowed", False)
            ):
                raise BacktestError(f"{symbol} is not an active Binance Spot USDT pair")

            while cursor < end and len(completed) < max_candles:
                response = client.get(
                    f"{base_url}/api/v3/klines",
                    params={
                        "symbol": symbol,
                        "interval": interval,
                        "startTime": cursor,
                        "endTime": end,
                        "limit": min(1000, max_candles - len(completed)),
                    },
                )
                response.raise_for_status()
                rows = response.json()
                if not rows:
                    break
                now_ms = int(time.time() * 1000)
                for row in rows:
                    if len(row) < 7:
                        raise BacktestError("Malformed Binance kline row")
                    open_time = int(row[0])
                    if open_time >= end or int(row[6]) >= now_ms:
                        continue
                    completed.append({
                        "open_time": open_time,
                        "open": row[1],
                        "high": row[2],
                        "low": row[3],
                        "close": row[4],
                        "volume": row[5],
                    })
                next_cursor = int(rows[-1][0]) + 1
                if next_cursor <= cursor or len(rows) < 1000:
                    break
                cursor = next_cursor
                time.sleep(0.05)
    except httpx.HTTPError as exc:
        raise BacktestError(f"Binance historical data request failed: {exc}") from exc

    if len(completed) < 210:
        raise BacktestError(
            f"Only {len(completed)} completed candles available from requested start; at least 210 required"
        )
    return normalize_bars(completed)

def run_backtest(
    rows: Sequence[dict[str, Any] | Bar],
    signals: Sequence[str],
    *,
    initial_cash: float = 10_000.0,
    fee_rate: float = 0.001,
    slippage_bps: float = 5.0,
    risk_fraction: float = 0.01,
    max_position_fraction: float = 0.20,
    stop_loss_pct: float = 0.02,
    take_profit_pct: float = 0.04,
    out_of_sample_fraction: float = 0.30,
    out_of_sample_signals: Sequence[str] | None = None,
    _include_out_of_sample: bool = True,
) -> dict[str, Any]:
    """Run an auditable long-only backtest using next-open signal execution.

    signals[i] is produced after bar i closes. Supported actions are LONG,
    FLAT, and HOLD. SHORT is rejected rather than silently treated as a Spot
    short. Stops/targets are checked intrabar; if both touch in one candle,
    the stop is assumed first (conservative ambiguity handling).
    """
    bars = normalize_bars(rows)
    if len(signals) != len(bars):
        raise BacktestError("One close-of-bar signal is required per OHLCV bar")
    actions = [str(value).upper().strip() for value in signals]
    if any(value not in {"LONG", "FLAT", "HOLD"} for value in actions):
        raise BacktestError("Signals must be LONG, FLAT, or HOLD; Spot shorts are unsupported")
    oos_actions = None
    if out_of_sample_signals is not None:
        oos_actions = [str(value).upper().strip() for value in out_of_sample_signals]
        if len(oos_actions) != len(bars) - max(
            2, min(len(bars) - 1, int(len(bars) * (1.0 - float(out_of_sample_fraction))))
        ):
            raise BacktestError("out_of_sample_signals must contain one signal per holdout bar")
        if any(value not in {"LONG", "FLAT", "HOLD"} for value in oos_actions):
            raise BacktestError("Out-of-sample signals must be LONG, FLAT, or HOLD")
    cash0 = _number(initial_cash, "initial_cash")
    fee = _number(fee_rate, "fee_rate", allow_zero=True)
    slip_bps = _number(slippage_bps, "slippage_bps", allow_zero=True)
    risk = _number(risk_fraction, "risk_fraction")
    max_notional = _number(max_position_fraction, "max_position_fraction")
    stop_pct = _number(stop_loss_pct, "stop_loss_pct")
    target_pct = _number(take_profit_pct, "take_profit_pct")
    test_fraction = _number(out_of_sample_fraction, "out_of_sample_fraction")
    if fee >= 1 or slip_bps >= 10_000 or risk > 1 or max_notional > 1 or stop_pct >= 1 or target_pct >= 10:
        raise BacktestError("One or more risk/cost parameters are outside safe bounds")
    if not 0.05 <= test_fraction <= 0.5:
        raise BacktestError("out_of_sample_fraction must be between 0.05 and 0.5")

    slip = slip_bps / 10_000.0
    cash = cash0
    position: dict[str, float] | None = None
    pending_action = "HOLD"
    trades: list[dict[str, Any]] = []
    curve: list[dict[str, float]] = []
    exposure_bars = 0
    total_fees = 0.0
    total_slippage = 0.0

    def close_position(reference_price: float, timestamp: int, reason: str) -> None:
        nonlocal cash, position, total_fees, total_slippage
        if position is None:
            return
        execution_price = reference_price * (1.0 - slip)
        gross_proceeds = position["quantity"] * execution_price
        exit_fee = gross_proceeds * fee
        cash += gross_proceeds - exit_fee
        total_fees += exit_fee
        total_slippage += position["quantity"] * max(reference_price - execution_price, 0.0)
        net_pnl = cash - position["cash_before_entry"]
        trades.append({
            "entry_time": int(position["entry_time"]),
            "exit_time": int(timestamp),
            "entry_price": round(position["entry_price"], 10),
            "exit_price": round(execution_price, 10),
            "quantity": round(position["quantity"], 10),
            "net_pnl": round(net_pnl, 8),
            "return_percent": round(net_pnl / position["cash_before_entry"] * 100, 6),
            "exit_reason": reason,
            "entry_fee": round(position["entry_fee"], 8),
            "exit_fee": round(exit_fee, 8),
        })
        position = None

    for index, bar in enumerate(bars):
        # A signal generated at the previous close is executed at this open.
        if pending_action == "FLAT" and position is not None:
            close_position(bar.open, bar.open_time, "signal_flat_next_open")
        elif pending_action == "LONG" and position is None:
            equity_at_open = cash
            risk_budget = equity_at_open * risk
            buy_reference = bar.open
            buy_price = buy_reference * (1.0 + slip)
            stop_price = buy_price * (1.0 - stop_pct)
            risk_per_unit = buy_price - stop_price
            risk_quantity = risk_budget / risk_per_unit
            cash_quantity = cash / (buy_price * (1.0 + fee))
            cap_quantity = (equity_at_open * max_notional) / buy_price
            quantity = min(risk_quantity, cash_quantity, cap_quantity)
            if quantity > 0 and math.isfinite(quantity):
                notional = quantity * buy_price
                entry_fee = notional * fee
                cash_before = cash
                cash -= notional + entry_fee
                total_fees += entry_fee
                total_slippage += quantity * (buy_price - buy_reference)
                position = {
                    "quantity": quantity,
                    "entry_price": buy_price,
                    "entry_time": float(bar.open_time),
                    "stop_price": stop_price,
                    "target_price": buy_price * (1.0 + target_pct),
                    "cash_before_entry": cash_before,
                    "entry_fee": entry_fee,
                }

        # Intrabar stop/target processing. If both are touched, stop wins.
        if position is not None:
            stop_hit = bar.low <= position["stop_price"]
            target_hit = bar.high >= position["target_price"]
            if stop_hit:
                reference = min(bar.open, position["stop_price"])
                close_position(reference, bar.open_time, "stop_loss")
            elif target_hit:
                reference = max(bar.open, position["target_price"])
                close_position(reference, bar.open_time, "take_profit")

        if position is not None:
            exposure_bars += 1
        mark = cash + (position["quantity"] * bar.close if position else 0.0)
        curve.append({"timestamp": float(bar.open_time), "equity": round(mark, 8)})
        pending_action = actions[index]

    # Liquidate any remaining position at the final completed close.
    if position is not None:
        close_position(bars[-1].close, bars[-1].open_time, "end_of_test")
        curve[-1]["equity"] = round(cash, 8)

    final_equity = cash
    split = max(2, min(len(bars) - 1, int(len(bars) * (1.0 - test_fraction))))
    # The out-of-sample partition is evaluated independently, without carrying
    # positions or capital from the in-sample segment.
    oos = run_backtest(
        bars[split:],
        oos_actions if oos_actions is not None else actions[split:],
        initial_cash=cash0,
        fee_rate=fee,
        slippage_bps=slip_bps,
        risk_fraction=risk,
        max_position_fraction=max_notional,
        stop_loss_pct=stop_pct,
        take_profit_pct=target_pct,
        out_of_sample_fraction=test_fraction,
        _include_out_of_sample=False,
    ) if _include_out_of_sample and len(bars[split:]) >= 3 else None

    # Cost-adjusted buy-and-hold and cash-only baselines over the full period.
    buy_price = bars[0].open * (1.0 + slip)
    buy_qty = cash0 / (buy_price * (1.0 + fee))
    sell_price = bars[-1].close * (1.0 - slip)
    buy_hold_final = buy_qty * sell_price * (1.0 - fee)

    return {
        "engine": "arb-lab-deterministic-spot-backtest-v1",
        "venue": "Binance Spot OHLCV",
        "execution_model": "signal_at_close_next_bar_open",
        "intrabar_ambiguity": "stop_loss_first_if_stop_and_target_both_touch",
        "shorts": "unsupported_long_only_spot",
        "cost_model": {
            "fee_rate_per_side": fee,
            "slippage_basis_points_per_side": slip_bps,
        },
        "parameters": {
            "risk_fraction": risk,
            "max_position_fraction": max_notional,
            "stop_loss_pct": stop_pct,
            "take_profit_pct": target_pct,
        },
        "metrics": _metrics(cash0, final_equity, trades, curve, len(bars), exposure_bars, total_fees, total_slippage),
        "benchmarks": {
            "buy_and_hold_final_equity": round(buy_hold_final, 8),
            "buy_and_hold_return_percent": round((buy_hold_final / cash0 - 1) * 100, 6),
            "no_trade_final_equity": cash0,
            "no_trade_return_percent": 0.0,
        },
        "in_sample": {
            "bars": split,
            "note": "Full-period metrics include all bars; this segment boundary is for reporting only.",
        },
        "out_of_sample": oos["metrics"] if oos else None,
        "trades": trades,
        "equity_curve": curve,
        "limitations": [
            "Signals must be generated without future data; this engine cannot verify strategy signal provenance.",
            "OHLCV bars cannot reveal intrabar price ordering; stop-first is used when both stop and target are touched.",
            "Fees and slippage are configurable estimates, not exchange-specific fills.",
            "No spread, market impact, latency, partial fills, liquidity constraints, or taxes are modeled.",
            "Out-of-sample signals must be generated with indicator warm-up from prior bars but with strategy position state reset at the holdout boundary.",
            "Out-of-sample evaluation is a chronological holdout, not parameter optimization or proof of future profitability.",
        ],
        "not_live_trading": True,
    }
