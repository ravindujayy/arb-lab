import fs from 'node:fs';
import path from 'node:path';
import type { FrameworkSignal } from './frameworkSignals.ts';

const STATE_PATH = process.env.FRAMEWORK_PAPER_STATE_PATH || path.resolve(process.cwd(), 'data/framework-paper-state.json');
const STARTING_CASH = 10_000;
const MAX_POSITION_NOTIONAL_FRACTION = 0.20;
const MAX_OPEN_POSITIONS = 5;
const FEE_RATE = 0.001;
const MAX_DRAWDOWN_FRACTION = 0.10;

export interface FrameworkPaperPosition {
  id: string;
  source: FrameworkSignal['source'];
  symbol: string;
  quantity: number;
  entryPrice: number;
  currentPrice: number;
  notionalUsd: number;
  stopLossPrice: number;
  openedAt: string;
  entryFeeUsd: number;
  signalId?: string;
  strategyId?: string;
  strategyVersion?: string;
  timeframe?: string;
}

export interface FrameworkPaperTrade {
  id: string;
  source: FrameworkSignal['source'];
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  price: number;
  notionalUsd: number;
  feeUsd: number;
  realizedPnlUsd: number;
  reason: 'SIGNAL' | 'STOP_LOSS';
  timestamp: string;
  signalId?: string;
  strategyId?: string;
  strategyVersion?: string;
  timeframe?: string;
}

export interface FrameworkPaperEquitySnapshot {
  date: string;
  timestamp: string;
  equityUsd: number;
  cashUsd: number;
  openPositionCount: number;
}

interface PaperState {
  startingCash: number;
  cashUsd: number;
  positions: FrameworkPaperPosition[];
  trades: FrameworkPaperTrade[];
  realizedPnlUsd: number;
  halted: boolean;
  dailyEquitySnapshots: FrameworkPaperEquitySnapshot[];
  updatedAt: string;
}

function emptyState(): PaperState {
  return {
    startingCash: STARTING_CASH,
    cashUsd: STARTING_CASH,
    positions: [],
    trades: [],
    realizedPnlUsd: 0,
    halted: false,
    dailyEquitySnapshots: [],
    updatedAt: new Date().toISOString(),
  };
}

function readState(): PaperState {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) as Partial<PaperState>;
    if (
      typeof raw.cashUsd !== 'number' ||
      !Array.isArray(raw.positions) ||
      !Array.isArray(raw.trades) ||
      typeof raw.realizedPnlUsd !== 'number'
    ) return emptyState();
    return { ...emptyState(), ...raw, dailyEquitySnapshots: Array.isArray(raw.dailyEquitySnapshots) ? raw.dailyEquitySnapshots : [] };
  } catch {
    return emptyState();
  }
}

function writeState(state: PaperState): void {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  const temp = `${STATE_PATH}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  fs.renameSync(temp, STATE_PATH);
}

async function fetchBinanceSpotPrice(symbol: string): Promise<number> {
  const response = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`Binance Spot price request failed for ${symbol}: HTTP ${response.status}`);
  const data = await response.json() as { symbol?: string; price?: string };
  const price = Number(data.price);
  if (data.symbol !== symbol || !Number.isFinite(price) || price <= 0) {
    throw new Error(`Binance Spot returned an invalid price for ${symbol}`);
  }
  return price;
}

function equity(state: PaperState): number {
  return state.cashUsd + state.positions.reduce((sum, p) => sum + p.quantity * p.currentPrice, 0);
}

function tradeId(): string {
  return `fw-paper-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export class FrameworkPaperStore {
  private state = readState();

  getState() {
    const value = equity(this.state);
    return {
      mode: 'PAPER_ONLY',
      startingCashUsd: this.state.startingCash,
      cashUsd: this.state.cashUsd,
      equityUsd: value,
      realizedPnlUsd: this.state.realizedPnlUsd,
      unrealizedPnlUsd: this.state.positions.reduce((sum, p) => sum + (p.currentPrice - p.entryPrice) * p.quantity, 0),
      halted: this.state.halted,
      openPositions: this.state.positions.map((p) => ({ ...p })),
      trades: this.state.trades.slice(0, 2_000).map((t) => ({ ...t })),
      dailyEquitySnapshots: this.state.dailyEquitySnapshots.map((point) => ({ ...point })),
      updatedAt: this.state.updatedAt,
      execution: 'SIMULATED_BINANCE_SPOT_PRICES_NO_ORDERS',
    };
  }

  async processSignal(signal: FrameworkSignal) {
    if (signal.direction === 'SHORT') {
      return { executed: false, code: 'SPOT_SHORT_UNSUPPORTED', reason: 'This paper account is Spot long-only; SHORT signals are recorded but not opened.' };
    }

    const state = this.state;
    const existing = state.positions.find((p) => p.symbol === signal.symbol);
    const price = await fetchBinanceSpotPrice(signal.symbol);

    if (signal.direction === 'FLAT') {
      if (!existing) return { executed: false, code: 'NO_OPEN_POSITION', reason: 'No open Spot position exists for this symbol.' };
      this.closePosition(existing, price, 'SIGNAL');
      writeState(state);
      return { executed: true, action: 'CLOSED', symbol: signal.symbol, price };
    }

    if (state.halted) return { executed: false, code: 'DRAWDOWN_HALT', reason: 'Paper account is halted after exceeding its drawdown limit.' };
    if (existing) return { executed: false, code: 'POSITION_EXISTS', reason: 'A position for this symbol is already open.' };
    if (state.positions.length >= MAX_OPEN_POSITIONS) return { executed: false, code: 'POSITION_LIMIT', reason: 'Maximum open position count reached.' };
    if (signal.stopLossPct <= 0 || signal.stopLossPct > 25) return { executed: false, code: 'STOP_LOSS_REQUIRED', reason: 'A valid stop-loss distance is required to size Spot risk.' };

    const accountEquity = equity(state);
    const riskBudget = accountEquity * Math.min(signal.riskFraction, 0.01);
    const stopDistance = price * signal.stopLossPct / 100;
    const riskSizedNotional = (riskBudget / stopDistance) * price;
    const maxNotional = accountEquity * MAX_POSITION_NOTIONAL_FRACTION;
    const notional = Math.min(riskSizedNotional, maxNotional, state.cashUsd / (1 + FEE_RATE));
    if (!Number.isFinite(notional) || notional < 10) return { executed: false, code: 'INSUFFICIENT_CAPITAL', reason: 'Calculated paper order is below the $10 minimum or available cash is insufficient.' };

    const quantity = notional / price;
    const fee = notional * FEE_RATE;
    const stopLossPrice = price * (1 - signal.stopLossPct / 100);
    state.cashUsd -= notional + fee;
    state.positions.push({
      id: tradeId(),
      source: signal.source,
      symbol: signal.symbol,
      quantity,
      entryPrice: price,
      currentPrice: price,
      notionalUsd: notional,
      stopLossPrice,
      openedAt: new Date().toISOString(),
      entryFeeUsd: fee,
      signalId: signal.signalId,
      strategyId: signal.strategyId,
      strategyVersion: signal.strategyVersion,
      timeframe: signal.timeframe,
    });
    state.trades.unshift({
      id: tradeId(), source: signal.source, symbol: signal.symbol, side: 'BUY',
      quantity, price, notionalUsd: notional, feeUsd: fee, realizedPnlUsd: -fee,
      reason: 'SIGNAL', timestamp: new Date().toISOString(),
      signalId: signal.signalId,
      strategyId: signal.strategyId,
      strategyVersion: signal.strategyVersion,
      timeframe: signal.timeframe,
    });
    state.trades = state.trades.slice(0, 2_000);
    writeState(state);
    return { executed: true, action: 'OPENED', symbol: signal.symbol, quantity, price, notionalUsd: notional, feeUsd: fee, stopLossPrice };
  }

  async markToMarket() {
    const state = this.state;
    const updates = await Promise.all(state.positions.map(async (position) => {
      try {
        const price = await fetchBinanceSpotPrice(position.symbol);
        position.currentPrice = price;
        if (price <= position.stopLossPrice) this.closePosition(position, price, 'STOP_LOSS');
        return { symbol: position.symbol, price, ok: true };
      } catch (error) {
        return { symbol: position.symbol, ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }));
    const currentEquity = equity(state);
    if (currentEquity <= state.startingCash * (1 - MAX_DRAWDOWN_FRACTION)) state.halted = true;
    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    const latest = state.dailyEquitySnapshots[state.dailyEquitySnapshots.length - 1];
    if (latest?.date === date) {
      latest.timestamp = now.toISOString();
      latest.equityUsd = currentEquity;
      latest.cashUsd = state.cashUsd;
      latest.openPositionCount = state.positions.length;
    } else {
      state.dailyEquitySnapshots.push({
        date, timestamp: now.toISOString(), equityUsd: currentEquity,
        cashUsd: state.cashUsd, openPositionCount: state.positions.length,
      });
      state.dailyEquitySnapshots = state.dailyEquitySnapshots.slice(-3_650);
    }
    writeState(state);
    return { ...this.getState(), marks: updates };
  }

  private closePosition(position: FrameworkPaperPosition, price: number, reason: 'SIGNAL' | 'STOP_LOSS') {
    const state = this.state;
    const index = state.positions.findIndex((p) => p.id === position.id);
    if (index < 0) return;
    const [closed] = state.positions.splice(index, 1);
    const proceeds = closed.quantity * price;
    const fee = proceeds * FEE_RATE;
    const pnl = (price - closed.entryPrice) * closed.quantity - closed.entryFeeUsd - fee;
    state.cashUsd += proceeds - fee;
    state.realizedPnlUsd += pnl;
    state.trades.unshift({
      id: tradeId(), source: closed.source, symbol: closed.symbol, side: 'SELL',
      quantity: closed.quantity, price, notionalUsd: proceeds, feeUsd: fee,
      realizedPnlUsd: pnl, reason, timestamp: new Date().toISOString(),
      signalId: closed.signalId,
      strategyId: closed.strategyId,
      strategyVersion: closed.strategyVersion,
      timeframe: closed.timeframe,
    });
    state.trades = state.trades.slice(0, 2_000);
  }
}
