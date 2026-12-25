import { GoogleGenAI } from '@google/genai';
import type {
  MarketInterval,
  OptimizationReport,
  StrategyConfig,
  StrategyExplanation,
} from '../../src/aiTypes.ts';
import { validateStrategyConfig } from './strategyEngine.ts';

const DEFAULT_MODEL = 'gemini-helium';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. AI generation requires a server-side Gemini API key.'
    );
  }
  return new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function isGeminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

const OPERAND_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['indicator', 'constant'] },
    indicator: {
      type: 'string',
      enum: [
        'price',
        'open',
        'high',
        'low',
        'volume',
        'sma',
        'ema',
        'rsi',
        'macd',
        'macd_signal',
        'macd_hist',
        'atr',
        'adx',
        'plus_di',
        'minus_di',
        'supertrend',
        'supertrend_dir',
        'bb_upper',
        'bb_middle',
        'bb_lower',
        'bb_pct_b',
        'volume_sma',
        'volume_ratio',
      ],
    },
    period: { type: 'integer' },
    fastPeriod: { type: 'integer' },
    slowPeriod: { type: 'integer' },
    signalPeriod: { type: 'integer' },
    multiplier: { type: 'number' },
    stdDev: { type: 'number' },
    value: { type: 'number' },
  },
  required: ['kind'],
};

const RULE_GROUP_SCHEMA = {
  type: 'object',
  properties: {
    logic: { type: 'string', enum: ['AND', 'OR'] },
    conditions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          left: OPERAND_SCHEMA,
          operator: {
            type: 'string',
            enum: ['gt', 'gte', 'lt', 'lte', 'crosses_above', 'crosses_below', 'eq'],
          },
          right: OPERAND_SCHEMA,
        },
        required: ['left', 'operator', 'right'],
      },
    },
  },
  required: ['logic', 'conditions'],
};

const STRATEGY_GENERATION_SCHEMA = {
  type: 'object',
  properties: {
    config: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        symbol: { type: 'string' },
        timeframe: { type: 'string', enum: ['1m', '5m', '15m', '1h', '4h', '1d'] },
        direction: { type: 'string', enum: ['LONG', 'SHORT', 'BOTH'] },
        marketType: { type: 'string', enum: ['spot', 'perp'] },
        trendFilter: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            timeframe: { type: 'string', enum: ['1h', '4h', '1d'] },
            emaPeriod: { type: 'integer' },
            requireAboveForLong: { type: 'boolean' },
            requireBelowForShort: { type: 'boolean' },
          },
          required: ['enabled', 'timeframe', 'emaPeriod', 'requireAboveForLong', 'requireBelowForShort'],
        },
        entryLong: RULE_GROUP_SCHEMA,
        exitLong: RULE_GROUP_SCHEMA,
        entryShort: RULE_GROUP_SCHEMA,
        exitShort: RULE_GROUP_SCHEMA,
        risk: {
          type: 'object',
          properties: {
            stopLossType: { type: 'string', enum: ['percent', 'atr'] },
            stopLossValue: { type: 'number' },
            takeProfitType: { type: 'string', enum: ['percent', 'atr'] },
            takeProfitValue: { type: 'number' },
            riskPerTradePct: { type: 'number' },
            maxPositionPct: { type: 'number' },
            trailingStopPct: { type: 'number' },
            maxHoldBars: { type: 'integer' },
          },
          required: [
            'stopLossType',
            'stopLossValue',
            'takeProfitType',
            'takeProfitValue',
            'riskPerTradePct',
            'maxPositionPct',
          ],
        },
        fees: {
          type: 'object',
          properties: {
            makerBps: { type: 'number' },
            takerBps: { type: 'number' },
            slippageBps: { type: 'number' },
            fundingRate8hBps: { type: 'number' },
          },
          required: ['makerBps', 'takerBps', 'slippageBps', 'fundingRate8hBps'],
        },
      },
      required: ['name', 'description', 'symbol', 'timeframe', 'direction', 'marketType', 'risk', 'fees'],
    },
    explanation: {
      type: 'object',
      properties: {
        entryRationale: { type: 'string' },
        exitRationale: { type: 'string' },
        marketRegime: { type: 'string' },
        majorRisks: { type: 'array', items: { type: 'string' } },
        weaknesses: { type: 'array', items: { type: 'string' } },
      },
      required: ['entryRationale', 'exitRationale', 'marketRegime', 'majorRisks', 'weaknesses'],
    },
  },
  required: ['config', 'explanation'],
};

export async function generateStrategyFromPrompt(
  prompt: string,
  defaults: { symbol: string; timeframe: MarketInterval; marketContext?: string }
): Promise<{ config: StrategyConfig; explanation: StrategyExplanation }> {
  const ai = getGeminiClient();

  const systemInstruction = `You are a quantitative cryptocurrency strategy architect for Arb Lab, a PAPER/SHADOW research platform.
Convert the user's natural-language trading idea into a STRICT, deterministic JSON rule configuration.
Safety & honesty rules:
- Never promise or imply guaranteed profits.
- Produce practical, testable rules using ONLY the allowed indicators and operators.
- Keep risk conservative (riskPerTradePct typically 0.5–2.0, realistic stop loss and take profit).
- Include honest taker/maker fees (e.g., 10 bps taker) and slippage (e.g., 5 bps).
- When using supertrend_dir, note 1 = bullish and -1 = bearish.
- Provide concise, plain-language explanations of entry logic, exit logic, best market regime, major risks, and weaknesses.
- Default symbol is ${defaults.symbol} and default timeframe is ${defaults.timeframe} unless the user explicitly asks for another.`;

  const userInput = defaults.marketContext
    ? `User Strategy Request:\n${prompt}\n\nCurrent Real Market Snapshot:\n${defaults.marketContext}`
    : `User Strategy Request:\n${prompt}`;

  const interaction = await ai.interactions.create({
    model: DEFAULT_MODEL,
    system_instruction: systemInstruction,
    input: userInput,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: STRATEGY_GENERATION_SCHEMA,
    },
    store: false,
  });

  const rawText = interaction.output_text;
  if (!rawText) {
    throw new Error('Gemini returned an empty response while generating the strategy.');
  }

  let parsed: { config: unknown; explanation: Partial<StrategyExplanation> };
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Gemini returned malformed JSON. Please try rephrasing the strategy request.');
  }

  const config = validateStrategyConfig(parsed.config);
  const exp = parsed.explanation ?? {};
  const explanation: StrategyExplanation = {
    entryRationale: String(exp.entryRationale || 'Structured rule-based entry derived from prompt.'),
    exitRationale: String(exp.exitRationale || 'Exits managed via stop-loss, take-profit, and rule exits.'),
    marketRegime: String(exp.marketRegime || 'Requires validation across trending and ranging markets.'),
    majorRisks: Array.isArray(exp.majorRisks)
      ? exp.majorRisks.map((x) => String(x)).slice(0, 6)
      : ['Market regime shifts and slippage can invalidate historical edges.'],
    weaknesses: Array.isArray(exp.weaknesses)
      ? exp.weaknesses.map((x) => String(x)).slice(0, 6)
      : ['Requires out-of-sample testing before paper deployment.'],
  };

  return { config, explanation };
}

export async function summarizeOptimizationWithGemini(report: OptimizationReport): Promise<string> {
  const ai = getGeminiClient();

  const compactReport = {
    strategyName: report.strategyName,
    symbol: report.symbol,
    interval: report.interval,
    status: report.status,
    splitInfo: report.splitInfo,
    baselineTest: {
      returnPct: report.baseline.test.returnPct,
      winRatePct: report.baseline.test.winRatePct,
      trades: report.baseline.test.totalTrades,
      drawdownPct: report.baseline.test.maxDrawdownPct,
      profitFactor: report.baseline.test.profitFactor,
    },
    losingTradeAnalysis: report.losingTradeAnalysis,
    candidatesTested: report.candidatesTested,
    candidatesPassed: report.candidatesPassed,
    bestCandidate: report.bestCandidate
      ? {
          label: report.bestCandidate.label,
          overfittingFlag: report.bestCandidate.overfittingFlag,
          overfittingScore: report.bestCandidate.overfittingScore,
          trainReturnPct: report.bestCandidate.trainMetrics.returnPct,
          valReturnPct: report.bestCandidate.validationMetrics.returnPct,
          testReturnPct: report.bestCandidate.testMetrics.returnPct,
          testTrades: report.bestCandidate.testMetrics.totalTrades,
          testDrawdownPct: report.bestCandidate.testMetrics.maxDrawdownPct,
        }
      : null,
    walkForwardFolds: report.walkForwardFolds,
    warnings: report.warnings,
  };

  const interaction = await ai.interactions.create({
    model: DEFAULT_MODEL,
    system_instruction:
      'You are a skeptical quantitative risk analyst reviewing an out-of-sample trading strategy optimization report. Speak plainly in 3–5 concise sentences. Never fabricate metrics or promise profits. Call out overfitting, small samples, and drawdown risks honestly.',
    input: `Analyze this REAL optimization report and recommend whether to paper-test, revise, or reject:\n${JSON.stringify(compactReport)}`,
    store: false,
  });

  return interaction.output_text?.trim() || 'Optimization completed. Review train vs. out-of-sample metrics carefully.';
}

export async function askResearchAssistant(
  question: string,
  appSnapshot: Record<string, unknown>
): Promise<{ answer: string; groundingNotes: string[] }> {
  const ai = getGeminiClient();

  const systemInstruction = `You are the Arb Lab AI Trading Research Assistant.
You analyze ONLY the real platform snapshot provided in the prompt (covering both Engine A: AI Algorithmic Trading and Engine B: Arbitrum One Arbitrage).
Strict rules:
- NEVER invent prices, trades, returns, routes, balances, or metrics that are not present in the snapshot.
- If requested data is missing or unavailable, explicitly state that it is unavailable.
- Never promise profits or recommend bypassing risk limits.
- Remind users when sample sizes are small (< 30 trades) or data is simulated/PAPER mode.
- Keep answers crisp, structured, and easy for a non-technical trader to understand (concise paragraphs or short bullets, no hype).`;

  const interaction = await ai.interactions.create({
    model: DEFAULT_MODEL,
    system_instruction: systemInstruction,
    input: `Real Platform Snapshot:\n${JSON.stringify(appSnapshot)}\n\nUser Question:\n${question}`,
    store: false,
  });

  const answer = interaction.output_text?.trim();
  if (!answer) {
    throw new Error('Gemini returned an empty response.');
  }

  const groundingNotes: string[] = [];
  if (appSnapshot.marketSnapshot) groundingNotes.push('Grounded in live exchange OHLCV & indicators');
  if (appSnapshot.aiPortfolio) groundingNotes.push('Grounded in AI paper portfolio & risk state');
  if (appSnapshot.arbitrageStatus) groundingNotes.push('Grounded in Arbitrum One scanner & Auto Shadow state');
  if (appSnapshot.recentBacktests) groundingNotes.push('Grounded in saved historical backtests');

  return { answer, groundingNotes };
}
