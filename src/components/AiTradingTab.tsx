import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Play,
  RefreshCw,
  Square,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { AiPlatformState, IndicatorSnapshot, MarketInterval } from '../aiTypes';
import {
  closeAiPaperPosition,
  fetchIndicators,
  openAiPaperOrder,
  toggleAiPaperEngine,
  triggerAiPaperTick,
} from '../services/aiClient';
import {
  fmtRelativeTime,
  fmtUsdPlain,
  fmtUsdSigned,
  KpiCard,
  PageHeader,
  Panel,
  StatusBadge,
} from './ui';

const INTERVALS: MarketInterval[] = ['1m', '5m', '15m', '1h', '4h', '1d'];

interface AiTradingTabProps {
  aiState: AiPlatformState | null;
  onUpdateAiState: (state: AiPlatformState) => void;
  focusSymbol: string;
  focusInterval: MarketInterval;
  onChangeSymbol: (s: string) => void;
  onChangeInterval: (i: MarketInterval) => void;
}

export function AiTradingTab({
  aiState,
  onUpdateAiState,
  focusSymbol,
  focusInterval,
  onChangeSymbol,
  onChangeInterval,
}: AiTradingTabProps) {
  const [snapshot, setSnapshot] = useState<IndicatorSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const [orderSide, setOrderSide] = useState<'LONG' | 'SHORT'>('LONG');
  const [orderNotional, setOrderNotional] = useState('500');
  const [orderSlPct, setOrderSlPct] = useState('2');
  const [orderTpPct, setOrderTpPct] = useState('4');
  const [orderBusy, setOrderBusy] = useState(false);

  const [showEma, setShowEma] = useState(true);
  const [showBands, setShowBands] = useState(false);
  const [showSuperTrend, setShowSuperTrend] = useState(true);

  const loadMarket = useCallback(
    async (force = false) => {
      setLoading(true);
      setError(null);
      try {
        const data = await fetchIndicators(focusSymbol, focusInterval, 240, force);
        setSnapshot(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [focusSymbol, focusInterval]
  );

  useEffect(() => {
    void loadMarket(false);
    const id = window.setInterval(() => {
      void loadMarket(false);
    }, 30_000);
    return () => window.clearInterval(id);
  }, [loadMarket]);

  const handleToggleAuto = async () => {
    if (!aiState) return;
    setActionMsg(null);
    setError(null);
    try {
      const res = await toggleAiPaperEngine(!aiState.engine.autoEnabled);
      onUpdateAiState(res.state);
      setActionMsg(res.state.engine.lastTickStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleManualTick = async () => {
    setActionMsg(null);
    setError(null);
    try {
      const res = await triggerAiPaperTick();
      onUpdateAiState(res.state);
      setActionMsg(res.actions.length > 0 ? res.actions.join(' · ') : res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePlaceOrder = async () => {
    setOrderBusy(true);
    setActionMsg(null);
    setError(null);
    try {
      const res = await openAiPaperOrder({
        symbol: focusSymbol,
        interval: focusInterval,
        side: orderSide,
        marketType: orderSide === 'SHORT' ? 'perp' : 'spot',
        notionalUsd: Number(orderNotional) || 250,
        stopLossPct: Number(orderSlPct) || 2,
        takeProfitPct: Number(orderTpPct) || 4,
      });
      onUpdateAiState(res.state);
      setActionMsg(
        `Opened simulated ${res.position.side} ${res.position.symbol} ($${res.position.notionalUsd.toFixed(0)}) at $${res.position.entryPrice.toFixed(2)}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOrderBusy(false);
    }
  };

  const handleClosePosition = async (id: string) => {
    setActionMsg(null);
    setError(null);
    try {
      const res = await closeAiPaperPosition(id);
      onUpdateAiState(res.state);
      setActionMsg(
        `Closed simulated ${res.trade.side} ${res.trade.symbol}: ${fmtUsdSigned(res.trade.netPnlUsd, 2)}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const symbols = aiState?.symbols ?? ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
  const latest = snapshot?.latest ?? null;
  const chartData = (snapshot?.series ?? []).slice(-120).map((pt) => ({
    timeLabel:
      focusInterval === '1d'
        ? new Date(pt.time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
        : new Date(pt.time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
    close: Number(pt.close.toFixed(2)),
    ema20: pt.ema20 !== null ? Number(pt.ema20.toFixed(2)) : null,
    ema50: pt.ema50 !== null ? Number(pt.ema50.toFixed(2)) : null,
    bbUpper: pt.bbUpper !== null ? Number(pt.bbUpper.toFixed(2)) : null,
    bbLower: pt.bbLower !== null ? Number(pt.bbLower.toFixed(2)) : null,
    supertrend: pt.supertrend !== null ? Number(pt.supertrend.toFixed(2)) : null,
  }));

  const activePaperStrategies =
    aiState?.strategies.filter((s) => s.status === 'PAPER TRADING') ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="AI Algorithmic Trading"
        subtitle="Live exchange OHLCV data, deterministic technical indicators, and independent paper execution for LONG/SHORT strategies."
        actions={
          <>
            <select
              value={focusSymbol}
              onChange={(e) => onChangeSymbol(e.target.value)}
              className="bg-[#0f1729] border border-slate-700/80 rounded-lg px-3 py-2 text-xs font-medium text-slate-100"
              aria-label="Select market symbol"
            >
              {symbols.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <div className="inline-flex rounded-lg border border-slate-700/80 bg-[#0f1729] p-0.5">
              {INTERVALS.map((iv) => (
                <button
                  key={iv}
                  type="button"
                  onClick={() => onChangeInterval(iv)}
                  className={`px-2.5 py-1.5 rounded text-xs font-medium transition-colors ${
                    focusInterval === iv
                      ? 'bg-[#182540] text-[#afddff]'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {iv}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => void loadMarket(true)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#141f35] hover:bg-[#1c2b48] border border-slate-700/80 text-xs font-medium text-slate-200 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </>
        }
      />

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {actionMsg && (
        <div className="rounded-xl border border-blue-500/30 bg-blue-500/10 px-4 py-3 text-xs text-blue-200">
          {actionMsg}
        </div>
      )}

      {snapshot?.validation.warnings && snapshot.validation.warnings.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200 space-y-1">
          {snapshot.validation.warnings.map((w, idx) => (
            <p key={idx}>• {w}</p>
          ))}
        </div>
      )}

      {/* Top KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard
          label={`${focusSymbol} Price (${snapshot?.source ?? '—'})`}
          value={latest ? fmtUsdPlain(latest.close, latest.close < 10 ? 4 : 2) : '—'}
          meta={
            snapshot
              ? `Updated ${fmtRelativeTime(snapshot.fetchedAt)} · ${snapshot.validation.closedCandles} closed bars`
              : 'Loading live market feed…'
          }
          tone="info"
        />
        <KpiCard
          label="Market Regime"
          value={snapshot ? snapshot.regime.replace(/_/g, ' ') : '—'}
          meta={
            latest?.adx14 !== null && latest?.adx14 !== undefined
              ? `ADX(14) ${latest.adx14.toFixed(1)} · SuperTrend ${latest.supertrendDir === 1 ? 'Bullish' : 'Bearish'}`
              : 'Calculated from live candles'
          }
          tone={
            snapshot?.regime === 'STRONG_UPTREND'
              ? 'positive'
              : snapshot?.regime === 'STRONG_DOWNTREND'
                ? 'negative'
                : snapshot?.regime === 'HIGH_VOLATILITY'
                  ? 'warning'
                  : snapshot?.regime === 'LOW_VOLATILITY' || snapshot?.regime === 'TRANSITION'
                    ? 'info'
                    : 'neutral'
          }
        />
        <KpiCard
          label="AI Paper Equity"
          value={aiState ? fmtUsdPlain(aiState.summary.totalEquityUsd, 2) : '—'}
          meta={
            aiState
              ? `Realized ${fmtUsdSigned(aiState.summary.realizedPnlUsd, 2)} · Unrealized ${fmtUsdSigned(aiState.summary.unrealizedPnlUsd, 2)}`
              : 'Simulated AI account'
          }
          tone={
            !aiState
              ? 'neutral'
              : aiState.summary.totalReturnPct > 0
                ? 'positive'
                : aiState.summary.totalReturnPct < 0
                  ? 'negative'
                  : 'neutral'
          }
        />
        <KpiCard
          label="Auto AI Paper Engine"
          value={aiState?.engine.autoEnabled ? 'RUNNING' : 'STOPPED'}
          meta={`${activePaperStrategies.length} active strategy · ${aiState?.positions.length ?? 0} open pos.`}
          tone={aiState?.engine.autoEnabled ? 'positive' : 'neutral'}
        />
      </div>

      {/* Main Chart + Order Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Panel className="lg:col-span-2 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                {focusSymbol} · {focusInterval} Live Price & Overlays
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {snapshot?.summary ?? 'Waiting for OHLCV data from exchange API…'}
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showEma}
                  onChange={(e) => setShowEma(e.target.checked)}
                />
                EMA 20/50
              </label>
              <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showSuperTrend}
                  onChange={(e) => setShowSuperTrend(e.target.checked)}
                />
                SuperTrend
              </label>
              <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showBands}
                  onChange={(e) => setShowBands(e.target.checked)}
                />
                Bollinger
              </label>
            </div>
          </div>

          <div className="h-[320px] w-full">
            {chartData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={chartData}>
                  <CartesianGrid stroke="#1e293b" strokeDasharray="3 3" vertical={false} />
                  <XAxis
                    dataKey="timeLabel"
                    stroke="#64748b"
                    fontSize={11}
                    tickLine={false}
                    minTickGap={28}
                  />
                  <YAxis
                    stroke="#64748b"
                    fontSize={11}
                    tickLine={false}
                    domain={['auto', 'auto']}
                    width={72}
                    tickFormatter={(v) => `$${Number(v).toLocaleString()}`}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#0c1323',
                      border: '1px solid #334155',
                      borderRadius: '8px',
                      fontSize: '12px',
                    }}
                  />
                  <Line
                    type="monotone"
                    dataKey="close"
                    name="Close"
                    stroke="#60a5fa"
                    strokeWidth={2}
                    dot={false}
                  />
                  {showEma && (
                    <Line
                      type="monotone"
                      dataKey="ema20"
                      name="EMA 20"
                      stroke="#34d399"
                      strokeWidth={1.3}
                      dot={false}
                    />
                  )}
                  {showEma && (
                    <Line
                      type="monotone"
                      dataKey="ema50"
                      name="EMA 50"
                      stroke="#f59e0b"
                      strokeWidth={1.3}
                      dot={false}
                    />
                  )}
                  {showSuperTrend && (
                    <Line
                      type="monotone"
                      dataKey="supertrend"
                      name="SuperTrend"
                      stroke="#a78bfa"
                      strokeDasharray="4 2"
                      strokeWidth={1.3}
                      dot={false}
                    />
                  )}
                  {showBands && (
                    <Line
                      type="monotone"
                      dataKey="bbUpper"
                      name="BB Upper"
                      stroke="#64748b"
                      strokeWidth={1}
                      dot={false}
                    />
                  )}
                  {showBands && (
                    <Line
                      type="monotone"
                      dataKey="bbLower"
                      name="BB Lower"
                      stroke="#64748b"
                      strokeWidth={1}
                      dot={false}
                    />
                  )}
                </LineChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex items-center justify-center text-xs text-slate-500">
                No chart candles loaded yet.
              </div>
            )}
          </div>
        </Panel>

        {/* Manual Paper Order + Engine Controls */}
        <Panel className="p-5 space-y-4 flex flex-col justify-between">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Paper Order Ticket</h2>
              <StatusBadge label="SIMULATED" tone="info" />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setOrderSide('LONG')}
                className={`py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 border transition-colors ${
                  orderSide === 'LONG'
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                    : 'bg-[#141f35] text-slate-400 border-slate-700/80'
                }`}
              >
                <TrendingUp className="w-3.5 h-3.5" />
                LONG
              </button>
              <button
                type="button"
                onClick={() => setOrderSide('SHORT')}
                className={`py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 border transition-colors ${
                  orderSide === 'SHORT'
                    ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                    : 'bg-[#141f35] text-slate-400 border-slate-700/80'
                }`}
              >
                <TrendingDown className="w-3.5 h-3.5" />
                SHORT
              </button>
            </div>

            <div className="space-y-2.5 text-xs">
              <label className="block">
                <span className="text-slate-400">Position Size (USD)</span>
                <input
                  type="number"
                  min={10}
                  step={50}
                  value={orderNotional}
                  onChange={(e) => setOrderNotional(e.target.value)}
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="text-slate-400">Stop Loss %</span>
                  <input
                    type="number"
                    min={0.2}
                    step={0.2}
                    value={orderSlPct}
                    onChange={(e) => setOrderSlPct(e.target.value)}
                    className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                  />
                </label>
                <label className="block">
                  <span className="text-slate-400">Take Profit %</span>
                  <input
                    type="number"
                    min={0.3}
                    step={0.2}
                    value={orderTpPct}
                    onChange={(e) => setOrderTpPct(e.target.value)}
                    className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                  />
                </label>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handlePlaceOrder()}
              disabled={orderBusy || Boolean(aiState?.risk.aiPaused)}
              className="w-full py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white transition-colors disabled:opacity-50"
            >
              {orderBusy
                ? 'Filling at live quote…'
                : `Open Paper ${orderSide} ${focusSymbol}`}
            </button>
          </div>

          <div className="border-t border-slate-800/80 pt-4 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400 flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5" />
                Auto Strategy Runner
              </span>
              <span className="text-slate-300 font-mono">
                {aiState?.engine.cyclesCompleted ?? 0} cycles
              </span>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              {aiState?.engine.lastTickStatus ?? 'Loading engine status…'}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => void handleToggleAuto()}
                className={`py-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 border ${
                  aiState?.engine.autoEnabled
                    ? 'bg-rose-500/15 border-rose-500/35 text-rose-200 hover:bg-rose-500/25'
                    : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-200 hover:bg-emerald-500/25'
                }`}
              >
                {aiState?.engine.autoEnabled ? (
                  <>
                    <Square className="w-3 h-3" /> Stop
                  </>
                ) : (
                  <>
                    <Play className="w-3 h-3" /> Start
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleManualTick()}
                className="py-2 rounded-lg bg-[#141f35] hover:bg-[#1c2b48] border border-slate-700/80 text-xs font-medium text-slate-200"
              >
                Run Tick Now
              </button>
            </div>
          </div>
        </Panel>
      </div>

      {/* Live Calculated Indicator Strip */}
      <Panel className="p-5">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-semibold text-slate-100">
            Live Technical Indicators ({focusSymbol} · {focusInterval})
          </h2>
          <span className="text-[11px] text-slate-500">
            Calculated deterministically from exchange OHLCV bars
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 text-xs">
          {[
            { label: 'RSI (14)', val: latest?.rsi14?.toFixed(1) ?? '—' },
            { label: 'MACD Hist', val: latest?.macdHist?.toFixed(2) ?? '—' },
            { label: 'ADX (14)', val: latest?.adx14?.toFixed(1) ?? '—' },
            { label: 'ATR (14)', val: latest?.atr14 !== null && latest?.atr14 !== undefined ? fmtUsdPlain(latest.atr14, 2) : '—' },
            { label: 'EMA 20', val: latest?.ema20 !== null && latest?.ema20 !== undefined ? fmtUsdPlain(latest.ema20, 2) : '—' },
            { label: 'EMA 50', val: latest?.ema50 !== null && latest?.ema50 !== undefined ? fmtUsdPlain(latest.ema50, 2) : '—' },
            { label: 'EMA 200', val: latest?.ema200 !== null && latest?.ema200 !== undefined ? fmtUsdPlain(latest.ema200, 2) : '—' },
            { label: 'Vol Ratio', val: latest?.volumeRatio !== null && latest?.volumeRatio !== undefined ? `${latest.volumeRatio.toFixed(2)}×` : '—' },
          ].map((item) => (
            <div
              key={item.label}
              className="rounded-lg bg-[#0b1222] border border-slate-800/80 p-3"
            >
              <p className="text-[11px] text-slate-500">{item.label}</p>
              <p className="mt-1 font-mono text-sm font-semibold text-slate-100">{item.val}</p>
            </div>
          ))}
        </div>
      </Panel>

      {/* Open AI Paper Positions */}
      <Panel className="overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100">
            Open AI Paper Positions ({aiState?.positions.length ?? 0})
          </h2>
          <span className="text-xs text-slate-500">All orders simulated · No real capital</span>
        </div>
        {!aiState || aiState.positions.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            No open AI paper positions. Place a paper order above or promote a strategy to{' '}
            <span className="text-slate-300 font-medium">PAPER TRADING</span> in Strategy Lab.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#0b1222] text-slate-400">
                <tr>
                  <th className="px-4 py-3 font-medium">Market</th>
                  <th className="px-4 py-3 font-medium">Side</th>
                  <th className="px-4 py-3 font-medium">Strategy</th>
                  <th className="px-4 py-3 font-medium text-right">Entry</th>
                  <th className="px-4 py-3 font-medium text-right">Current</th>
                  <th className="px-4 py-3 font-medium text-right">Notional</th>
                  <th className="px-4 py-3 font-medium text-right">SL / TP</th>
                  <th className="px-4 py-3 font-medium text-right">Unrealized P&L</th>
                  <th className="px-4 py-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {aiState.positions.map((pos) => (
                  <tr key={pos.id} className="hover:bg-[#141f35]/40">
                    <td className="px-4 py-3 font-medium text-slate-100">
                      {pos.symbol} <span className="text-slate-500">{pos.interval}</span>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge
                        label={pos.side}
                        tone={pos.side === 'LONG' ? 'positive' : 'negative'}
                      />
                    </td>
                    <td className="px-4 py-3 text-slate-300">{pos.strategyName}</td>
                    <td className="px-4 py-3 text-right font-mono text-slate-200">
                      {fmtUsdPlain(pos.entryPrice, 2)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-200">
                      {fmtUsdPlain(pos.currentPrice, 2)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-200">
                      {fmtUsdPlain(pos.notionalUsd, 0)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-400">
                      {pos.stopLossPrice ? fmtUsdPlain(pos.stopLossPrice, 2) : '—'} /{' '}
                      {pos.takeProfitPrice ? fmtUsdPlain(pos.takeProfitPrice, 2) : '—'}
                    </td>
                    <td
                      className={`px-4 py-3 text-right font-mono font-semibold ${
                        pos.unrealizedPnlUsd > 0
                          ? 'text-emerald-400'
                          : pos.unrealizedPnlUsd < 0
                            ? 'text-rose-400'
                            : 'text-slate-300'
                      }`}
                    >
                      {fmtUsdSigned(pos.unrealizedPnlUsd, 2)} ({pos.unrealizedPnlPct.toFixed(2)}%)
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => void handleClosePosition(pos.id)}
                        className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium"
                      >
                        Close
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
