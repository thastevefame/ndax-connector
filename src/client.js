// NDAX LIVE REST client (MarketPulse / Fame Software).
// Built on Node's global fetch — no external dependencies.
//
// LIVE ONLY — this client refuses to run unless the double lock is open
// (LIVE_UNLOCK_IN_CODE in src/config.js AND NDAX_ALLOW_LIVE=true).
// Paper mode never constructs it: the paper ledger (src/paper.js) is used
// instead, and it makes zero network calls.
//
// API: NDAX v3.3 (AlphaPoint), https://apidoc.ndax.io/
//   REST gateway : POST https://api.ndax.io:8443/AP/<FunctionName>
//   Auth         : per-request headers Nonce / APIKey / Signature / UserId
//                  Signature = HMAC-SHA256(secret, nonce + userId + apiKey)
//   Rate limit   : 50 req/min (REST).
//   No sandbox   : every call here touches the REAL account. There is no
//                  test host. This client must never be constructed in
//                  paper mode, and tests must use a mocked fetch.
//
// Retry policy: read-only calls (GetAccountPositions, GetOpenOrders,
// GetInstruments, GetLevel1, AuthenticateUser) retry ONCE on 429/502/503/
// 504. Order calls (SendOrder, CancelOrder, CancelAllOrders) are NEVER
// retried — a duplicate order is worse than an error. Timeouts are never
// retried either (the first attempt may still be running upstream).

import { buildAuthHeaders, buildSignature } from './auth.js';
import { assertCredentials } from './config.js';

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_BACKOFF_MS = 300;

// Function names that only read state — safe to retry once.
const READ_ONLY_FUNCTIONS = new Set([
  'AuthenticateUser',
  'GetAccountPositions',
  'GetOpenOrders',
  'GetInstruments',
  'GetInstrument',
  'GetLevel1',
  'GetAccountInfo',
  'GetProducts',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Order mapping (MarketPulse -> NDAX SendOrder) ---
// NDAX enums (apidoc v3.3): Side 0=Buy, 1=Sell, 2=Short.
// OrderType 1=Market, 2=Limit. TimeInForce 1=GTC (default), 3=IOC, 4=FOK.
export const NDAX_SIDE = { buy: 0, sell: 1 };
export const NDAX_ORDER_TYPE = { market: 1, limit: 2 };
export const NDAX_TIME_IN_FORCE = { gtc: 1, ioc: 3, fok: 4 };

// MarketPulse symbols are bare assets ("BTC", "ETH") — NDAX trades pairs
// quoted in CAD for Steve's account ("BTCCAD", "ETHCAD"). A symbol that
// already contains a quote ("BTC/CAD", "BTCCAD") passes through.
export function toPairSymbol(symbol) {
  if (!symbol || typeof symbol !== 'string') throw new Error('symbol is required');
  const clean = symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length === 0) throw new Error('symbol is required');
  if (/CAD$/.test(clean) || /USDT$/.test(clean) || /USD$/.test(clean)) return clean;
  return `${clean}CAD`;
}

export function buildSendOrderBody({
  instrumentId,
  omsId,
  accountId,
  side,
  quantity,
  type = 'market',
  limitPrice = null,
  timeInForce = 'gtc',
  clientOrderId = 0,
}) {
  if (!Number.isInteger(instrumentId) || instrumentId <= 0) {
    throw new Error('instrumentId (positive integer) is required — resolve it via GetInstruments first');
  }
  if (!Number.isInteger(omsId) || omsId <= 0) throw new Error('omsId (positive integer) is required');
  if (!Number.isInteger(accountId) || accountId <= 0) throw new Error('accountId (positive integer) is required');
  if (side !== 'buy' && side !== 'sell') throw new Error('side must be "buy" or "sell"');
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('quantity must be a positive number');
  if (type !== 'market' && type !== 'limit') throw new Error('type must be "market" or "limit"');
  if (type === 'limit' && (!Number.isFinite(limitPrice) || limitPrice <= 0)) {
    throw new Error('limitPrice (positive number) is required for limit orders');
  }
  const tif = NDAX_TIME_IN_FORCE[String(timeInForce).toLowerCase()];
  if (tif === undefined) throw new Error('timeInForce must be "gtc", "ioc" or "fok"');
  return {
    InstrumentId: instrumentId,
    OMSId: omsId,
    AccountId: accountId,
    TimeInForce: tif,
    ClientOrderId: Number.isInteger(clientOrderId) ? clientOrderId : 0,
    OrderIdOCO: 0,
    UseDisplayQuantity: false,
    Side: NDAX_SIDE[side],
    quantity,
    OrderType: NDAX_ORDER_TYPE[type],
    PegPriceType: 3, // Ask — only used by stop/trailing orders; harmless otherwise.
    LimitPrice: type === 'limit' ? limitPrice : 0,
  };
}

export class NdaxLiveClient {
  constructor(config, fetchImpl = fetch) {
    // Defense in depth: even if server code reaches this constructor by
    // mistake, the client refuses to exist while the live lock is closed.
    if (!config || config.isLive !== true) {
      throw new Error('NDAX live client refused: live mode is not unlocked (paper mode has no network client)');
    }
    assertCredentials(config);
    this.restBaseUrl = config.restBaseUrl;
    this.apiKey = config.apiKey;
    this.apiSecret = config.apiSecret;
    this.userId = String(config.userId);
    this.omsId = config.omsId;
    this.accountId = config.accountId; // may be null — resolved by authenticate()
    this.fetchImpl = fetchImpl;
    const t = config.timeoutMs;
    this.timeoutMs = Number.isFinite(t) && t > 0 ? t : 15000;
    this._auth = null; // cached { accountId, omsId, user } from AuthenticateUser
    this._instruments = null; // cached GetInstruments array
  }

  headers() {
    // Fresh nonce + signature on EVERY request. The secret never leaves
    // this function except inside the HMAC computation.
    return buildAuthHeaders({ apiKey: this.apiKey, apiSecret: this.apiSecret, userId: this.userId });
  }

  async request(functionName, payload = {}, authHeaders) {
    const url = `${this.restBaseUrl}/${functionName}`;
    const retryable = READ_ONLY_FUNCTIONS.has(functionName);
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      const res = await this.fetchOnce(url, payload, authHeaders);
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text };
      }
      if (res.ok) return data;
      if (retryable && attempt === 0 && RETRYABLE_STATUSES.has(res.status)) {
        await sleep(RETRY_BACKOFF_MS);
        continue;
      }
      const msg =
        data && data.errormsg ? data.errormsg : data && data.message ? data.message : `HTTP ${res.status}`;
      const err = new Error(`NDAX API error (${functionName}): ${msg}`);
      err.status = res.status;
      err.functionName = functionName;
      throw err;
    }
    throw new Error(`NDAX API error (${functionName}): unexpected retry exit`);
  }

  // Single upstream attempt with a hard timeout. AbortSignal.timeout
  // aborts the real fetch; the Promise.race covers fetch implementations
  // that ignore the signal (e.g. a mock that never resolves).
  async fetchOnce(url, payload, headers) {
    const timeoutMs = this.timeoutMs;
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        const err = new Error('NDAX API timeout');
        err.name = 'TimeoutError';
        err.timeout = true;
        err.status = 504;
        reject(err);
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        this.fetchImpl(url, {
          method: 'POST',
          headers: headers || this.headers(),
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        }),
        timeoutPromise,
      ]);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // --- Auth ---
  // POST AuthenticateUser with the four API-key fields in the body (as the
  // reference shows) — the same four also travel in the headers via
  // buildAuthHeaders. Returns the user object; caches accountId + omsId.
  // If the account requires 2FA, the response carries requires2FA=true
  // and this method throws: 2FA needs a human code (Authenticate2FA) and
  // the connector never guesses one.
  async authenticate() {
    // Compute the headers ONCE: the headers and the body must share one nonce/signature.
        const headers = this.headers();
    const body = {
      APIKey: this.apiKey,
      Signature: headers.Signature,
      UserId: this.userId,
      Nonce: headers.Nonce,
    };
    const data = await this.request('AuthenticateUser', body, headers);
    if (data && (data.Requires2FA === true || data.requires2FA === true)) {
      const err = new Error('NDAX account requires 2FA — provide the code via Authenticate2FA (manual step, never automated)');
      err.requires2FA = true;
      throw err;
    }
    if (!data || (data.Authenticated !== true && data.authenticated !== true)) {
      // Surface NDAX's own rejection reason (e.g. Invalid_API_Key,
      // Invalid_Signature) — without it, a bad key and a bad formula look identical.
      const reason = data && (data.errormsg || data.message) ? String(data.errormsg || data.message) : '';
      const code = data && data.errorcode !== undefined ? ` (code ${data.errorcode})` : '';
      throw new Error(`NDAX AuthenticateUser failed: not authenticated${reason ? `: ${reason}` : ''}${code}`);
    }
    const user = data.User || data.user || {};
    this._auth = {
      user,
      accountId: Number.isInteger(user.AccountId ?? user.accountId) ? (user.AccountId ?? user.accountId) : this.accountId,
      omsId: Number.isInteger(user.OMSId ?? user.omsId) ? (user.OMSId ?? user.omsId) : this.omsId,
    };
    return this._auth;
  }

  // Resolve account/oms ids: env override wins, else the authenticated
  // values, else the config default (OMS 1). Throws if no account id is
  // known — orders and positions need one, and guessing is forbidden.
  async resolveIds() {
    if (!this._auth) await this.authenticate();
    const accountId = this.accountId || this._auth.accountId;
    const omsId = this._auth.omsId || this.omsId;
    if (!Number.isInteger(accountId) || accountId <= 0) {
      throw new Error('NDAX accountId unknown — AuthenticateUser did not return one and NDAX_ACCOUNT_ID is not set');
    }
    return { accountId, omsId };
  }

  // --- Balances (the harmless first live proof) ---
  // GetAccountPositions — read-only. Returns the raw positions array:
  // [{ productSymbol, productId, amount, hold, pendingDeposits, ... }].
  async getAccountPositions() {
    const { accountId, omsId } = await this.resolveIds();
    return this.request('GetAccountPositions', { AccountId: accountId, OMSId: omsId });
  }

  // --- Instruments ---
  async getInstruments() {
    if (this._instruments) return this._instruments;
    const { omsId } = await this.resolveIds();
    const list = await this.request('GetInstruments', { OMSId: omsId });
    if (!Array.isArray(list)) throw new Error('NDAX GetInstruments did not return an array');
    this._instruments = list;
    return list;
  }

  // Resolve "BTC" -> instrument id for the BTCCAD pair. Instrument ids
  // are assigned by NDAX and are NOT in the documentation — they must be
  // resolved live. Throws if the pair is not listed.
  async resolveInstrumentId(symbol) {
    const pair = toPairSymbol(symbol);
    const instruments = await this.getInstruments();
    const found = instruments.find((ins) => String(ins.symbol || '').toUpperCase() === pair);
    if (!found) throw new Error(`NDAX instrument not found for pair ${pair} — check GetInstruments`);
    return found.instrumentId;
  }

  // --- Market data ---
  async getLevel1(instrumentId) {
    const { omsId } = await this.resolveIds();
    return this.request('GetLevel1', { OMSId: omsId, InstrumentId: instrumentId });
  }

  // --- Orders ---
  async getOpenOrders() {
    const { accountId, omsId } = await this.resolveIds();
    return this.request('GetOpenOrders', { AccountId: accountId, OMSId: omsId });
  }

  // Places a REAL order on NDAX. Only reachable when the double live lock
  // is open. The response { status: "Accepted"|"Rejected", errormsg,
  // OrderId } is returned as-is; a rejection throws.
  async sendOrder({ symbol, side, quantity, type = 'market', limitPrice = null, timeInForce = 'gtc' }) {
    const { accountId, omsId } = await this.resolveIds();
    const instrumentId = await this.resolveInstrumentId(symbol);
    const body = buildSendOrderBody({
      instrumentId,
      omsId,
      accountId,
      side,
      quantity,
      type,
      limitPrice,
      timeInForce,
      clientOrderId: Date.now(),
    });
    const data = await this.request('SendOrder', body);
    if (!data || data.status !== 'Accepted') {
      const err = new Error(`NDAX SendOrder rejected: ${(data && data.errormsg) || 'unknown reason'}`);
      err.status = data && data.status;
      throw err;
    }
    return data;
  }

  async cancelOrder(orderId, clientOrderId = 0) {
    if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('orderId (positive integer) is required');
    const { accountId, omsId } = await this.resolveIds();
    return this.request('CancelOrder', { OMSId: omsId, AccountId: accountId, OrderId: orderId, ClientOrderId: clientOrderId });
  }

  async cancelAllOrders() {
    const { accountId, omsId } = await this.resolveIds();
    return this.request('CancelAllOrders', { AccountId: accountId, OMSId: omsId });
  }
}
