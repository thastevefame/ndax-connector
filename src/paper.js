// Paper (simulation) ledger for the NDAX connector (MarketPulse).
//
// NDAX has NO sandbox, so paper mode cannot talk to a remote paper host
// the way the Alpaca connector does. Instead, paper mode runs entirely
// on this LOCAL in-memory ledger: simulated CAD cash + simulated crypto
// holdings. It makes ZERO network calls. No real money, no real order,
// ever.
//
// Rules:
//   - Market orders fill immediately at the supplied priceHint (the last
//     known market price, provided by MarketPulse). No priceHint => the
//     order is refused (fail closed) — a fill price must never be guessed.
//   - Limit orders are RECORDED as open and are NEVER auto-filled: there
//     is no market-data feed in paper mode to trigger a fill. Cancel them
//     with cancelOrder / cancelAllOrders.
//   - Buys require enough simulated cash; sells require enough simulated
//     holdings. Anything short is refused (fail closed), never partially
//     filled, never negative.
//   - All amounts are in CAD for cash and in coin units for holdings.
//   - The ledger is in-memory only: restarting the server resets the
//     simulation to NDAX_PAPER_STARTING_CAD. That is deliberate — paper
//     history lives in the stdout decision logs, like the Alpaca connector.

export class PaperLedger {
  constructor({ startingCad = 10000 } = {}) {
    if (!Number.isFinite(startingCad) || startingCad < 0) {
      throw new Error('startingCad must be a non-negative number');
    }
    this.startingCad = startingCad;
    this.cashCad = startingCad;
    this.holdings = new Map(); // symbol (e.g. "BTC") -> qty
    this.lastPrices = new Map(); // symbol -> last known CAD price
    this.orders = []; // paper order records, newest last
    this._nextOrderId = 1;
  }

  notePrice(symbol, price) {
    if (typeof symbol === 'string' && Number.isFinite(price) && price > 0) {
      this.lastPrices.set(symbol.toUpperCase(), price);
    }
  }

  getLastPrice(symbol) {
    return this.lastPrices.get(String(symbol).toUpperCase());
  }

  getHolding(symbol) {
    return this.holdings.get(String(symbol).toUpperCase()) || 0;
  }

  // --- Account (simulated) ---
  // portfolio_value = cash + holdings valued at last known prices.
  // Holdings with no known price count as 0 (never guessed).
  getAccount() {
    let holdingsValue = 0;
    for (const [symbol, qty] of this.holdings) {
      const price = this.lastPrices.get(symbol);
      if (Number.isFinite(price)) holdingsValue += qty * price;
    }
    return {
      currency: 'CAD',
      mode: 'paper',
      cash: this.cashCad,
      buying_power: this.cashCad,
      portfolio_value: this.cashCad + holdingsValue,
      holdings_value: holdingsValue,
      starting_cad: this.startingCad,
    };
  }

  listPositions() {
    const out = [];
    for (const [symbol, qty] of this.holdings) {
      if (qty <= 0) continue;
      const price = this.lastPrices.get(symbol);
      out.push({
        symbol,
        qty,
        last_price: Number.isFinite(price) ? price : null,
        market_value: Number.isFinite(price) ? qty * price : 0,
      });
    }
    return out;
  }

  listOpenOrders() {
    return this.orders.filter((o) => o.status === 'open');
  }

  listOrders() {
    return [...this.orders];
  }

  _record(order) {
    const rec = { id: `paper-${this._nextOrderId}`, ts: new Date().toISOString(), ...order };
    this._nextOrderId += 1;
    this.orders.push(rec);
    return rec;
  }

  placeMarketOrder({ symbol, qty, side, priceHint = null, time_in_force = 'day' }) {
    if (!symbol || typeof symbol !== 'string') throw new Error('symbol is required');
    const sym = symbol.toUpperCase();
    if (!Number.isFinite(qty) || qty <= 0) throw new Error('qty must be a positive number');
    if (side !== 'buy' && side !== 'sell') throw new Error('side must be "buy" or "sell"');
    if (!Number.isFinite(priceHint) || priceHint <= 0) {
      const err = new Error('priceHint (positive number) is required for paper market orders — a fill price is never guessed');
      err.code = 'price_required';
      throw err;
    }
    const cost = qty * priceHint;
    if (side === 'buy') {
      if (cost > this.cashCad) {
        const err = new Error(`insufficient paper cash: need ${cost} CAD, have ${this.cashCad} CAD`);
        err.code = 'insufficient_funds';
        throw err;
      }
      this.cashCad -= cost;
      this.holdings.set(sym, this.getHolding(sym) + qty);
    } else {
      const held = this.getHolding(sym);
      if (qty > held) {
        const err = new Error(`insufficient paper holdings: need ${qty} ${sym}, have ${held} ${sym}`);
        err.code = 'insufficient_holdings';
        throw err;
      }
      this.cashCad += cost;
      this.holdings.set(sym, held - qty);
    }
    this.notePrice(sym, priceHint);
    return this._record({
      symbol: sym,
      side,
      qty,
      type: 'market',
      price: priceHint,
      limit_price: null,
      time_in_force,
      status: 'filled',
      execution_mode: 'paper',
    });
  }

  placeLimitOrder({ symbol, qty, side, limit_price, time_in_force = 'day' }) {
    if (!symbol || typeof symbol !== 'string') throw new Error('symbol is required');
    const sym = symbol.toUpperCase();
    if (!Number.isFinite(qty) || qty <= 0) throw new Error('qty must be a positive number');
    if (side !== 'buy' && side !== 'sell') throw new Error('side must be "buy" or "sell"');
    if (!Number.isFinite(limit_price) || limit_price <= 0) {
      throw new Error('limit_price (positive number) is required for limit orders');
    }
    // Recorded as open. Never filled: paper mode has no market-data feed
    // to trigger a fill, and a fill must never be simulated from nothing.
    return this._record({
      symbol: sym,
      side,
      qty,
      type: 'limit',
      price: null,
      limit_price,
      time_in_force,
      status: 'open',
      execution_mode: 'paper',
    });
  }

  cancelOrder(orderId) {
    if (!orderId) throw new Error('orderId is required');
    const order = this.orders.find((o) => o.id === orderId);
    if (!order) {
      const err = new Error(`paper order not found: ${orderId}`);
      err.code = 'order_not_found';
      throw err;
    }
    if (order.status !== 'open') {
      const err = new Error(`paper order ${orderId} is ${order.status} and cannot be cancelled`);
      err.code = 'order_not_cancellable';
      throw err;
    }
    order.status = 'cancelled';
    return order;
  }

  cancelAllOrders() {
    const cancelled = [];
    for (const order of this.orders) {
      if (order.status === 'open') {
        order.status = 'cancelled';
        cancelled.push(order);
      }
    }
    return cancelled;
  }
}
