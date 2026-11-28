// Trader: manual + OMEGA AI auto modes (MarketPulse / Fame Software).
//
// Works over a normalized client interface — either the paper ledger
// (src/paper.js, simulation, no network) or the live NDAX client wrapped
// by adaptLiveClient() (src/client.js, real money, double-locked).
//
// Normalized client interface:
//   getAccount()            -> { currency, cash, buying_power, portfolio_value, ... }
//   listPositions()         -> [{ symbol, qty, market_value, ... }]
//   listOpenOrders()        -> [{ id, symbol, side, qty, type, status, ... }]
//   placeMarketOrder({ symbol, qty, side, priceHint, time_in_force })
//   placeLimitOrder({ symbol, qty, side, limit_price, time_in_force })
//   cancelOrder(orderId)
//   cancelAllOrders()
//
// Every order decision is logged to stdout as one JSON line:
//   { ts, mode, symbol, side, qty, orderType, confidence, allowed,
//     blockReason, detail, orderId, executionMode }
// Credentials are NEVER logged. Only the decision metadata above is logged.
//
// - Manual mode: place an order when called. Confidence check is skipped,
//   but the global KILL_SWITCH still blocks.
// - Auto mode: evaluateSignal(symbol, direction, confidence) applies all
//   guardrails first, then places the order — or returns the block reason
//   without placing anything.
// - execution_mode: every order carries one. "paper" is the only mode
//   accepted while the live lock is closed; a "live" request in paper mode
//   is refused before any guardrail or client call.

import { PaperLedger } from './paper.js';
import { evaluateAutoGuardrails, evaluateManualGuardrails } from './guardrails.js';

// Paper validation failures are client decisions, not server errors:
// they become a logged 403-style blocked decision instead of a 500.
const PAPER_BLOCK_CODES = new Set([
  'price_required',
  'insufficient_funds',
  'insufficient_holdings',
  'order_not_found',
  'order_not_cancellable',
]);

export function logDecision(decision) {
  const entry = {
    ts: new Date().toISOString(),
    mode: decision.mode,
    symbol: decision.symbol,
    side: decision.side,
    qty: decision.qty,
    orderType: decision.orderType || null,
    confidence: decision.confidence ?? null,
    allowed: decision.allowed,
    blockReason: decision.blockReason || null,
    detail: decision.detail || null,
    orderId: decision.orderId || null,
    executionMode: decision.executionMode || 'paper',
  };
  console.log(JSON.stringify(entry));
  return entry;
}

// Wrap an NdaxLiveClient so it speaks the normalized Trader interface.
// getAccount() values holdings via GetLevel1 (one call per held symbol,
// in parallel); a holding whose price cannot be fetched counts as 0 and
// sets pricesPartial=true — never guessed. Day P&L is not exposed by the
// NDAX positions feed, so dayPnlPct is reported as 0 with a note: the
// daily-loss guardrail cannot trigger from live P&L (kill switch,
// confidence and size guards still apply).
export function adaptLiveClient(live) {
  return {
    async getAccount() {
      const positions = await live.getAccountPositions();
      const cashPos = (positions || []).find((p) => String(p.productSymbol || '').toUpperCase() === 'CAD');
      const cash = cashPos ? (cashPos.amount || 0) - (cashPos.hold || 0) : 0;
      const held = (positions || []).filter(
        (p) => String(p.productSymbol || '').toUpperCase() !== 'CAD' && (p.amount || 0) > 0
      );
      let holdingsValue = 0;
      let pricesPartial = false;
      const valued = await Promise.all(
        held.map(async (p) => {
          try {
            const instrumentId = await live.resolveInstrumentId(String(p.productSymbol));
            const level1 = await live.getLevel1(instrumentId);
            const price = Number(level1 && level1.lastTradedPx);
            if (!Number.isFinite(price) || price <= 0) {
              pricesPartial = true;
              return 0;
            }
            return (p.amount || 0) * price;
          } catch {
            pricesPartial = true;
            return 0;
          }
        })
      );
      for (const v of valued) holdingsValue += v;
      return {
        currency: 'CAD',
        mode: 'live',
        cash,
        buying_power: cash,
        portfolio_value: cash + holdingsValue,
        holdings_value: holdingsValue,
        prices_partial: pricesPartial,
        day_pnl_pct: 0,
        day_pnl_note: 'NDAX positions feed has no day P&L — daily-loss guardrail uses 0',
        positions: positions || [],
      };
    },
    async listPositions() {
      const positions = await live.getAccountPositions();
      return (positions || [])
        .filter((p) => (p.amount || 0) > 0)
        .map((p) => ({
          symbol: String(p.productSymbol || '').toUpperCase(),
          qty: p.amount,
          hold: p.hold || 0,
          market_value: null, // priced by getAccount() via GetLevel1
        }));
    },
    async listOpenOrders() {
      const orders = await live.getOpenOrders();
      return (orders || []).map((o) => ({
        id: o.OrderId,
        client_order_id: o.ClientOrderId,
        symbol: o.Instrument,
        side: o.Side,
        qty: o.Quantity,
        price: o.Price,
        type: o.OrderType,
        state: o.OrderState,
        status: 'open',
      }));
    },
    async placeMarketOrder({ symbol, qty, side, time_in_force = 'day' }) {
      return live.sendOrder({ symbol, qty, side, type: 'market', timeInForce: time_in_force });
    },
    async placeLimitOrder({ symbol, qty, side, limit_price, time_in_force = 'day' }) {
      return live.sendOrder({ symbol, qty, side, type: 'limit', limitPrice: limit_price, timeInForce: time_in_force });
    },
    async cancelOrder(orderId) {
      return live.cancelOrder(orderId);
    },
    async cancelAllOrders() {
      return live.cancelAllOrders();
    },
  };
}

// `priceHint` is the last known price of the symbol (from MarketPulse /
// market data). It is used ONLY to estimate position size for the guardrail
// and, in paper mode, as the fill price; the live order itself executes at
// the broker's price.
// `autoMode` (optional) is the runtime switch from src/auto-mode.js.
// When provided, it is the authority on whether auto trading is ON:
// evaluateSignal() checks it at entry AND re-checks it (generation)
// right before the broker call, so a disable that lands mid-flight
// aborts the evaluation. When omitted, the Trader falls back to the
// static env flag (config.autoTradingEnabled).
export class Trader {
  constructor(config, client = null, autoMode = null) {
    this.config = config;
    // Default client is the paper ledger — never a live client, unless the
    // caller explicitly passes one (which itself refuses to exist while
    // the live lock is closed).
    this.client =
      client || new PaperLedger({ startingCad: config.paperStartingCad });
    this.autoMode =
      autoMode ||
      Object.freeze({
        isEnabled: () => config.autoTradingEnabled === true,
        generation: 0,
      });
  }

  // Execution-mode gate: "paper" is always allowed; "live" only when the
  // double lock is open. Anything else is refused.
  checkExecutionMode(requested) {
    const mode = requested === undefined || requested === null ? this.config.executionMode : requested;
    if (mode !== 'paper' && mode !== 'live') {
      return { allowed: false, reason: 'invalid_execution_mode', detail: `execution_mode must be "paper" or "live", got ${JSON.stringify(mode)}` };
    }
    if (mode === 'live' && this.config.isLive !== true) {
      return {
        allowed: false,
        reason: 'live_not_unlocked',
        detail: 'Live trading is NOT unlocked (paper mode) — a live order needs the code + env double lock and Steve\u2019s explicit go',
      };
    }
    return { allowed: true, reason: null, detail: null, mode };
  }

  // --- Read-only helpers (no guardrails needed) ---
  async getAccount() {
    return this.client.getAccount();
  }

  async listPositions() {
    return this.client.listPositions();
  }

  async listOpenOrders() {
    return this.client.listOpenOrders();
  }

  async cancelOrder(orderId) {
    return this.client.cancelOrder(orderId);
  }

  async cancelAllOrders() {
    return this.client.cancelAllOrders();
  }

  // --- Manual mode ---
  // Places a market or limit order after the kill-switch check only.
  async placeManualOrder({ symbol, qty, side, type = 'market', limit_price = null, time_in_force = 'day', priceHint = null, execution_mode = undefined }) {
    const modeCheck = this.checkExecutionMode(execution_mode);
    const base = { mode: 'manual', symbol, side, qty, orderType: type, confidence: null, executionMode: modeCheck.mode || 'paper' };
    if (!modeCheck.allowed) {
      return logDecision({ ...base, allowed: false, blockReason: modeCheck.reason, detail: modeCheck.detail });
    }
    const check = evaluateManualGuardrails(this.config);
    if (!check.allowed) {
      return logDecision({ ...base, allowed: false, blockReason: check.reason, detail: check.detail });
    }
    try {
      const order =
        type === 'limit'
          ? await this.client.placeLimitOrder({ symbol, qty, side, limit_price, time_in_force })
          : await this.client.placeMarketOrder({ symbol, qty, side, priceHint, time_in_force });
      const orderId = order.id !== undefined ? order.id : order.OrderId !== undefined ? String(order.OrderId) : null;
      return logDecision({ ...base, allowed: true, detail: 'order placed', orderId });
    } catch (err) {
      if (err && PAPER_BLOCK_CODES.has(err.code)) {
        return logDecision({ ...base, allowed: false, blockReason: err.code, detail: err.message });
      }
      throw err;
    }
  }

  // --- Auto mode (OMEGA AI) — SWITCHABLE, OFF by default ---
  // Steve's decision (27 nov. 2026): auto trading exists but is
  // enclenchable (toggleable). Manual stays the default; auto is OFF on
  // every server start and is switched on/off at runtime via the
  // /auto/enable and /auto/disable endpoints (src/auto-mode.js).
  // evaluateSignal() refuses every auto order unless the runtime switch
  // is ON, and aborts an in-flight evaluation if the switch is turned
  // OFF before the broker call (generation check below).
  // direction: "bullish" => buy, "bearish" => sell.
  // snapshot: { portfolioValue, dayPnlPct, currentPositionValue } — fetched
  // by the caller from the account before calling.
  async evaluateSignal({ symbol, direction, confidence, qty, priceHint, snapshot, time_in_force = 'day', execution_mode = undefined }) {
    const side = direction === 'bearish' ? 'sell' : 'buy';
    const base = { mode: 'auto', symbol, side, qty, orderType: 'market', confidence, executionMode: 'paper' };
    const orderValue = Number.isFinite(priceHint) && Number.isFinite(qty) ? priceHint * qty : NaN;
    const generation = this.autoMode.generation;

    // Execution-mode gate first: a live request in paper mode is refused
    // before any guardrail or client call.
    const modeCheck = this.checkExecutionMode(execution_mode);
    if (!modeCheck.allowed) {
      return logDecision({ ...base, allowed: false, blockReason: modeCheck.reason, detail: modeCheck.detail });
    }
    base.executionMode = modeCheck.mode;

    // Entry check: the runtime switch must be ON.
    if (this.autoMode.isEnabled() !== true) {
      return logDecision({
        ...base,
        allowed: false,
        blockReason: 'auto_trading_disabled',
        detail: 'Auto trading is DISABLED (runtime switch OFF) — manual mode only',
      });
    }

    // Guardrails, evaluated with the runtime switch value as the master
    // flag (the guardrail code itself is unchanged).
    const check = evaluateAutoGuardrails(
      { ...this.config, autoTradingEnabled: this.autoMode.isEnabled() },
      {
        confidence,
        orderValue,
        snapshot: snapshot || {},
      }
    );
    if (!check.allowed) {
      return logDecision({ ...base, allowed: false, blockReason: check.reason, detail: check.detail });
    }

    // Pre-flight re-check: yield to the event loop so a concurrent
    // disable can land, then verify the switch is still ON and the
    // generation unchanged. If auto was disabled mid-flight, abort
    // here — BEFORE any broker call, so no order is ever placed.
    await Promise.resolve();
    if (this.autoMode.isEnabled() !== true || this.autoMode.generation !== generation) {
      return logDecision({
        ...base,
        allowed: false,
        blockReason: 'auto_trading_disabled',
        detail: 'Auto trading was disabled during evaluation — order aborted before broker call',
      });
    }

    try {
      const order = await this.client.placeMarketOrder({ symbol, qty, side, priceHint, time_in_force });
      const orderId = order.id !== undefined ? order.id : order.OrderId !== undefined ? String(order.OrderId) : null;
      return logDecision({ ...base, allowed: true, detail: 'auto order placed', orderId });
    } catch (err) {
      if (err && PAPER_BLOCK_CODES.has(err.code)) {
        return logDecision({ ...base, allowed: false, blockReason: err.code, detail: err.message });
      }
      throw err;
    }
  }
}
