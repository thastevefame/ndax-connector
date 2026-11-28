// Small HTTP service exposing the NDAX connector (MarketPulse).
// Plain Node (node:http) — no framework, no dependencies.
//
// SIMULATION (PAPER) BY DEFAULT — the paper ledger (src/paper.js) runs
// locally and makes zero network calls. NDAX has no sandbox, so there is
// no remote paper host. Live mode (real money) requires the double lock:
// LIVE_UNLOCK_IN_CODE in src/config.js AND NDAX_ALLOW_LIVE=true, plus
// Steve's explicit go. It can never happen by default, by typo, or by a
// missing env var.
//
// Endpoints (all JSON):
//   GET  /health                  -> { ok, paperOnly, executionMode, autoTradingEnabled, killSwitch }
//   GET  /account                 -> balances (paper ledger, or live GetAccountPositions)
//   GET  /positions               -> open positions (paper holdings, or live positions)
//   GET  /orders                  -> open orders (paper, or live GetOpenOrders)
//   POST /orders                  -> manual order { symbol, qty, side, type?, limit_price?, time_in_force?, priceHint?, execution_mode? }
//                                    execution_mode must be "paper" unless live is unlocked — a "live"
//                                    request in paper mode is refused (403 live_not_unlocked).
//   DELETE /orders/:id            -> cancel one order
//   DELETE /orders                -> cancel all orders
//   GET  /auto/status             -> { autoTradingEnabled, since, toggledBy }
//   POST /auto/enable             -> turn auto trading ON  (body may include { toggledBy })
//   POST /auto/disable            -> turn auto trading OFF (body may include { toggledBy })
//   POST /signals/evaluate        -> OMEGA AI auto signal { symbol, direction, confidence, qty, priceHint, snapshot? }
//                                    Returns 503 { error: "auto_trading_disabled" } unless the
//                                    runtime switch is ON (see src/auto-mode.js).
//
// AUTO MODE IS SWITCHABLE (Steve, 27 nov. 2026): manual is the default,
// auto is OFF on every server start (unless BOTH the persisted state is
// ON and env AUTO_TRADING_ENABLED=true) and is toggled at runtime via
// /auto/enable and /auto/disable. Disabling takes effect immediately —
// an in-flight evaluation is aborted before any broker call.
//
// Hardening (same as the Alpaca connector): JSON bodies are capped at
// 1 MB (413 above that), every JSON response carries security headers,
// and each client IP is limited to 120 requests/min (429 + Retry-After).
//
// Run (paper — no credentials needed):
//   npm start
// Run (live — only after the double unlock + Steve's go):
//   NDAX_API_KEY=... NDAX_API_SECRET=... NDAX_USER_ID=... npm start
// The server does NOT start in live mode without credentials (it fails
// fast with a clear error). Credentials are never logged.

import http from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, assertCredentials } from './config.js';
import { NdaxLiveClient } from './client.js';
import { PaperLedger } from './paper.js';
import { Trader, adaptLiveClient } from './trader.js';
import { createAutoMode } from './auto-mode.js';

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MB

// --- Security headers (every JSON response) ---
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

// --- Per-IP rate limit: 120 requests / 60 s (fixed window) ---
const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

function createRateLimiter() {
  const buckets = new Map(); // ip -> { count, windowStart }
  return {
    /** Returns { limited: boolean, retryAfter: number } for this IP. */
    check(ip) {
      const now = Date.now();
      let bucket = buckets.get(ip);
      if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
        bucket = { count: 0, windowStart: now };
        buckets.set(ip, bucket);
      }
      bucket.count += 1;
      if (bucket.count > RATE_LIMIT_MAX) {
        const retryAfter = Math.max(
          1,
          Math.ceil((bucket.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000)
        );
        return { limited: true, retryAfter };
      }
      return { limited: false, retryAfter: 0 };
    },
  };
}

function clientIp(req) {
  if (req.socket && req.socket.remoteAddress) return String(req.socket.remoteAddress);
  const forwarded = req.headers && req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim();
  return 'unknown';
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...SECURITY_HEADERS,
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_JSON_BODY_BYTES) {
      const err = new Error('JSON body exceeds 1 MB');
      err.code = 'BODY_TOO_LARGE';
      throw err;
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  return JSON.parse(text);
}

function redactError(err) {
  // Never leak credentials in error responses: strip anything that looks
  // like a key/secret/passphrase value. Our errors never contain them, but
  // this is a second layer of defence.
  const msg = String(err && err.message ? err.message : err);
  return msg
    .replace(/NDAX_API_(KEY|SECRET|PASSPHRASE)[^\s,]*/gi, '[redacted]')
    .replace(/"Signature"\s*:\s*"[^"]*"/gi, '"Signature":"[redacted]"')
    .replace(/"apiSecret"\s*:\s*"[^"]*"/gi, '"apiSecret":"[redacted]"');
}

export function createHandler({ config, trader, autoMode }) {
  const rateLimiter = createRateLimiter();

  return async (req, res) => {
    try {
      // Per-IP rate limit (120 req/min) — applies to every route.
      const limit = rateLimiter.check(clientIp(req));
      if (limit.limited) {
        return sendJson(res, 429, { error: 'rate_limited' }, { 'Retry-After': String(limit.retryAfter) });
      }

      const url = new URL(req.url, `http://localhost:${config.port}`);
      const path = url.pathname;

      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, {
          ok: true,
          paperOnly: config.paperOnly,
          executionMode: config.executionMode,
          isLive: config.isLive,
          restBaseUrl: config.restBaseUrl,
          autoTradingEnabled: autoMode.isEnabled(),
          killSwitch: config.killSwitch,
          minConfidence: config.minConfidence,
          maxPositionPct: config.maxPositionPct,
          dailyLossKillPct: config.dailyLossKillPct,
          paperStartingCad: config.paperStartingCad,
        });
      }
      // --- Auto-mode switch (runtime toggle) ---
      // GET /auto/status never exposes any credential — only the switch state.
      if (req.method === 'GET' && path === '/auto/status') {
        return sendJson(res, 200, autoMode.status());
      }
      if (req.method === 'POST' && path === '/auto/enable') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, autoMode.enable(body.toggledBy));
      }
      if (req.method === 'POST' && path === '/auto/disable') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, autoMode.disable(body.toggledBy));
      }
      if (req.method === 'GET' && path === '/account') {
        return sendJson(res, 200, await trader.getAccount());
      }
      if (req.method === 'GET' && path === '/positions') {
        return sendJson(res, 200, await trader.listPositions());
      }
      if (req.method === 'GET' && path === '/orders') {
        return sendJson(res, 200, await trader.listOpenOrders());
      }
      if (req.method === 'POST' && path === '/orders') {
        const body = await readJsonBody(req);
        const decision = await trader.placeManualOrder(body);
        return sendJson(res, decision.allowed ? 201 : 403, decision);
      }
      if (req.method === 'DELETE' && path === '/orders') {
        return sendJson(res, 200, await trader.cancelAllOrders());
      }
      if (req.method === 'DELETE' && path.startsWith('/orders/')) {
        const id = decodeURIComponent(path.slice('/orders/'.length));
        return sendJson(res, 200, await trader.cancelOrder(id));
      }
      if (req.method === 'POST' && path === '/signals/evaluate') {
        // Auto mode is OFF by default (runtime switch). The endpoint refuses
        // outright unless the switch is ON — no order, no broker call.
        if (autoMode.isEnabled() !== true) {
          return sendJson(res, 503, {
            allowed: false,
            blockReason: 'auto_trading_disabled',
            detail: 'Auto trading is DISABLED (runtime switch OFF) — manual mode only',
          });
        }
        const generation = autoMode.generation;
        const body = await readJsonBody(req);
        // Snapshot (portfolio value, day P&L, current position) is fetched
        // live when not supplied, so guardrails always see real numbers.
        // Account + positions are fetched IN PARALLEL (Promise.all) — the
        // two calls are independent, no reason to wait for one then the other.
        let snapshot = body.snapshot;
        if (!snapshot) {
          const [account, positions] = await Promise.all([
            trader.getAccount(),
            trader.listPositions(),
          ]);
          const current = positions.find(
            (p) => String(p.symbol).toUpperCase() === String(body.symbol).toUpperCase()
          );
          const portfolioValue = parseFloat(account.portfolio_value);
          // Current position value: the position's market value when known,
          // else qty x priceHint (the signal's own price). Day P&L is 0 in
          // both modes — neither the paper ledger nor the NDAX positions
          // feed exposes it (see trader.js adaptLiveClient note).
          const currentPositionValue = current
            ? Number.isFinite(current.market_value) && current.market_value !== null
              ? current.market_value
              : Number.isFinite(body.priceHint)
                ? (current.qty || 0) * body.priceHint
                : 0
            : 0;
          snapshot = {
            portfolioValue,
            dayPnlPct: 0,
            currentPositionValue,
          };
        }
        // Re-check after the async snapshot fetch: if auto was disabled
        // while we were fetching, abort before any order is evaluated.
        if (autoMode.isEnabled() !== true || autoMode.generation !== generation) {
          return sendJson(res, 503, {
            allowed: false,
            blockReason: 'auto_trading_disabled',
            detail: 'Auto trading was disabled during evaluation — order aborted before broker call',
          });
        }
        const decision = await trader.evaluateSignal({ ...body, snapshot });
        return sendJson(res, decision.allowed ? 201 : 403, decision);
      }

      return sendJson(res, 404, { error: 'not_found', path });
    } catch (err) {
      if (err && err.code === 'BODY_TOO_LARGE') {
        return sendJson(res, 413, { error: 'body_too_large' });
      }
      return sendJson(res, 500, { error: redactError(err) });
    }
  };
}

export function createServer({ config, trader, autoMode }) {
  return http.createServer(createHandler({ config, trader, autoMode }));
}

// Build the Trader's client for the configured mode. Paper mode uses the
// local ledger (no credentials, no network). Live mode builds the real
// NDAX REST client — which itself refuses to exist while the live lock
// is closed — and adapts it to the Trader interface.
export function buildTrader(config, autoMode) {
  if (config.paperOnly) {
    return new Trader(config, new PaperLedger({ startingCad: config.paperStartingCad }), autoMode);
  }
  assertCredentials(config);
  const live = new NdaxLiveClient(config);
  return new Trader(config, adaptLiveClient(live), autoMode);
}

// The server only starts when this file is run directly
// (`node src/server.js` / `npm start`). Importing it from tests must
// never listen on a port or require credentials.
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const config = loadConfig();

  // Runtime auto switch (Steve, 27 nov. 2026 — auto is SWITCHABLE, manual
  // stays the default). State persists to state/auto-mode.json (created at
  // runtime; holds only the boolean + timestamps, never credentials).
  // Env AUTO_TRADING_ENABLED acts as consent for restoring a persisted ON
  // across restarts — the switch itself is the runtime authority.
  const autoMode = createAutoMode({
    stateFile: fileURLToPath(new URL('../state/auto-mode.json', import.meta.url)),
    envConsent: config.autoTradingEnabled,
  });

  let trader;
  try {
    trader = buildTrader(config, autoMode);
  } catch (err) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', error: err.message }));
    process.exit(1);
  }

  const server = createServer({ config, trader, autoMode });

  server.listen(config.port, () => {
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'info',
        msg: 'ndax-connector listening',
        port: config.port,
        paperOnly: config.paperOnly,
        executionMode: config.executionMode,
        autoTradingEnabled: autoMode.isEnabled(),
        killSwitch: config.killSwitch,
      })
    );
  });
}
